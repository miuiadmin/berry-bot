//! Berry 2.1/2.2 `ToolTransport` — local `0600` short-path Unix socket proxy
//! (`2.1-W2-01` Pure CLI-First control plane), plus the Windows named-pipe
//! transport (`2.2-W2-06`).
//!
//! Why a short-path local Unix socket (`/tmp/br/<8hex>.sock`)?
//! 1. **Zero bearer token in child env/argv**: the child agent process only
//!    receives `BERRY_TOOL_SOCK=/tmp/br/<8hex>.sock`; the runner attaches its
//!    scoped session token strictly inside the runner process before forwarding
//!    `hub/*` calls to Hub `POST /api/v1/tools/call` or `GET /api/v1/tools/catalog`.
//! 2. **macOS `sun_path` 104-byte safety**: `< 25` bytes guaranteed on every OS.
//! 3. **Explicit `local/*` vs `hub/*` routing**: Runner-local tools (`local/ping`,
//!    `local/skill_list`) execute locally with zero Hub round-trip.
//! 4. **RAII cleanup**: dropping [`ToolTransportHandle`] aborts the listener
//!    task and unlinks the socket file cleanly.
//!
//! On Windows the same JSON-line protocol runs over a named pipe
//! `\\.\pipe\berry-tool-gen-<N>-<tag>` exposed as `BERRY_TOOL_SOCK`; the
//! stream handler is generic over `AsyncRead + AsyncWrite`, so both
//! platforms share the dispatcher and response framing.

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::task::JoinHandle;

#[derive(Clone)]
pub struct ToolTransportConfig {
    pub session_id: String,
    pub hub_origin: String,
    pub session_token: String,
    pub cwd: Option<PathBuf>,
    /// The agent flavor this turn runs on (`claude`, `codex`, `pi`, `dsh`, …),
    /// used by `local/skill_list` and `local/skill_lookup` to pick the flavor's
    /// skill roots (the MCP bridge used to get this from `BERRY_AGENT`).
    pub agent: String,
    /// Shared with the adapter's warm-process state: the turn id is updated
    /// at the start of every warm turn so `berry ask` events stay attributed
    /// to the turn that asked (`2.2-W2-01`).
    pub turn_id: Arc<Mutex<String>>,
    pub questions: Option<Arc<crate::question::QuestionBroker>>,
    pub events: Option<crate::adapter::EventSink>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SocketRequest {
    method: String,
    #[serde(default)]
    tool: Option<String>,
    #[serde(default)]
    args: Value,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    idempotency_key: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SocketResponse {
    http_status: u16,
    body: Value,
}

/// The hub's HTTP origin, remembered from the WebSocket URL the runner
/// connects to. Read by the turn-scoped ToolTransport when it forwards
/// `hub/*` tool calls (`ws.rs` sets it for every connection attempt, so a
/// hub-failover reconnect updates the origin too).
static HUB_ORIGIN: RwLock<Option<String>> = RwLock::new(None);

/// Remember where the hub is, from the URL the runner connects to.
pub fn set_hub_url(ws_url: &str) {
    let (scheme, rest) = match ws_url.trim() {
        url if url.starts_with("wss://") => ("https", &url["wss://".len()..]),
        url if url.starts_with("ws://") => ("http", &url["ws://".len()..]),
        url if url.starts_with("https://") => ("https", &url["https://".len()..]),
        url if url.starts_with("http://") => ("http", &url["http://".len()..]),
        _ => return,
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    if !authority.is_empty()
        && let Ok(mut origin) = HUB_ORIGIN.write()
    {
        *origin = Some(format!("{scheme}://{authority}"));
    }
}

/// The hub's origin, when the runner was told of it.
pub fn hub_url() -> Option<String> {
    HUB_ORIGIN.read().ok().and_then(|origin| origin.clone())
}

/// Active local `ToolTransport` listener. Dropping stops the listener and
/// unlinks the `0600` socket file.
pub struct ToolTransportHandle {
    socket_path: PathBuf,
    session_id: String,
    /// Turn-scoped directory holding `berry -> <current berry-bot executable>`
    /// so the agent's PATH resolves the CLI to the exact running build/slot.
    cli_dir: Option<PathBuf>,
    task: JoinHandle<()>,
}

impl ToolTransportHandle {
    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    pub fn cli_bin(&self) -> Option<PathBuf> {
        self.cli_dir
            .as_ref()
            .map(|dir| dir.join(if cfg!(windows) { "berry.exe" } else { "berry" }))
    }
}

/// Spawn a turn-scoped `0600` short-path Unix `ToolTransport` when the turn
/// carries a Hub session/bot token and the runner knows its hub origin.
/// Dropping the returned handle cleans up the listener and socket file.
pub fn maybe_spawn_for_turn_with_events(
    ctx: &crate::adapter::TurnContext,
    events: Option<crate::adapter::EventSink>,
    agent: &str,
) -> Option<ToolTransportHandle> {
    maybe_spawn_for_turn_with_events_and_turn_id(
        ctx,
        events,
        Arc::new(Mutex::new(ctx.turn_id.clone())),
        agent,
    )
}

/// Same as [`maybe_spawn_for_turn_with_events`] while sharing the adapter's
/// per-turn id cell (warm ACP/DSH processes update it before each turn).
pub fn maybe_spawn_for_turn_with_events_and_turn_id(
    ctx: &crate::adapter::TurnContext,
    events: Option<crate::adapter::EventSink>,
    turn_id: Arc<Mutex<String>>,
    agent: &str,
) -> Option<ToolTransportHandle> {
    #[cfg(any(unix, windows))]
    {
        let hub_origin = hub_url().filter(|h| !h.is_empty())?;
        let session_token = ctx
            .bot
            .as_ref()
            .map(|b| b.tool_token.as_str())
            .or_else(|| ctx.tools.as_ref().map(|t| t.tool_token.as_str()))
            .filter(|t| !t.is_empty())?
            .to_string();
        let cfg = ToolTransportConfig {
            session_id: ctx.session_id.clone(),
            hub_origin: hub_origin.to_string(),
            session_token,
            cwd: ctx.cwd.clone(),
            agent: agent.to_string(),
            turn_id,
            questions: ctx.questions.clone(),
            events,
        };
        #[cfg(unix)]
        let spawned = spawn_unix_tool_transport(cfg);
        #[cfg(windows)]
        let spawned = spawn_windows_tool_transport(cfg);
        match spawned {
            Ok(handle) => Some(handle),
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    session_id = %ctx.session_id,
                    "failed to start BERRY_TOOL_SOCK transport; continuing without tool transport"
                );
                None
            }
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (ctx, events, turn_id, agent);
        None
    }
}

/// Runner/Hub host credentials that must never leak into spawned agent
/// subprocesses (`2.1-W0-01` / `W2-1` / `RC-P5`).
const AGENT_STRIPPED_SECRET_ENVS: &[&str] = &[
    "BERRY_RUNTIME_TOKEN",
    "BERRY_RUNNER_TOKEN",
    "BERRY_CLIENT_TOKEN",
    "BERRY_HUB_TOKEN",
    "BERRY_HUB_MYSQL_URL",
    "BERRY_TOKEN",
    "BERRY_ADMIN_TOKEN",
    "BERRY_AUTH_TOKEN",
    "DATABASE_URL",
    "BERRY_RUNTIME_SHIM_SOCK",
    "BERRY_RUNNER_SHIM_SOCK",
];

/// Strip sensitive Runner/Hub host credentials from a child agent command and
/// inject `BERRY_TOOL_SOCK` (plus sibling `BERRY_CLI_BIN` when present).
pub fn attach_env(cmd: &mut tokio::process::Command, handle: &Option<ToolTransportHandle>) {
    for secret in AGENT_STRIPPED_SECRET_ENVS {
        cmd.env_remove(secret);
    }
    if let Some(h) = handle {
        cmd.env("BERRY_TOOL_SOCK", h.socket_path());
        // Berry 2.1 (`RC-P6`): safe non-secret session identity subset for all
        // ordinary & bot sessions (never exposes BERRY_*TOKEN*).
        if !h.session_id.is_empty() {
            cmd.env("BERRY_SESSION_ID", &h.session_id);
        }
    }
    let mut path_dirs: Vec<PathBuf> = Vec::new();
    let mut cli_bin: Option<PathBuf> = None;
    if let Some(handle) = handle
        && let Some(bin) = handle.cli_bin()
        && let Some(dir) = bin.parent()
    {
        // P12 + 2.2-W0-12: every turn gets a `berry` entry resolving to the
        // running `berry-bot` executable (single binary, CLI by argv0), so a
        // draining slot never calls the new active slot's CLI and an install
        // needs no extra binary.
        path_dirs.push(dir.to_path_buf());
        cli_bin = Some(bin);
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        if cli_bin.is_none() {
            let unified = dir.join(if cfg!(windows) {
                "berry-bot.exe"
            } else {
                "berry-bot"
            });
            let legacy = dir.join(if cfg!(windows) { "berry.exe" } else { "berry" });
            if unified.is_file() {
                cli_bin = Some(unified);
            } else if legacy.is_file() {
                cli_bin = Some(legacy);
            }
        }
        path_dirs.push(dir.to_path_buf());
    }
    if let Some(bin) = cli_bin {
        cmd.env("BERRY_CLI_BIN", bin);
    }
    if !path_dirs.is_empty() {
        match std::env::var("PATH") {
            Ok(current_path) => {
                path_dirs.extend(std::env::split_paths(&current_path));
                if let Ok(joined) = std::env::join_paths(path_dirs) {
                    cmd.env("PATH", joined);
                }
            }
            Err(_) => {
                if let Ok(joined) = std::env::join_paths(path_dirs) {
                    cmd.env("PATH", joined);
                }
            }
        }
    }
    if let Some((slot, generation)) = crate::ab::child_identity() {
        cmd.env(crate::ab::CHILD_SLOT_ENV, slot);
        cmd.env(crate::ab::CHILD_GEN_ENV, generation.to_string());
        // Each generation's agent subprocesses are pinned to that generation's
        // own dynamic loopback gateway (`P10 × P12`), never the sibling slot's.
        cmd.env(
            crate::ab::GATEWAY_URL_ENV,
            crate::model_launch::local_gateway_base(),
        );
    }
}

impl Drop for ToolTransportHandle {
    fn drop(&mut self) {
        self.task.abort();
        #[cfg(unix)]
        let _ = std::fs::remove_file(&self.socket_path);
        #[cfg(not(unix))]
        let _ = &self.socket_path;
        if let Some(dir) = self.cli_dir.take() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

#[cfg(unix)]
pub fn spawn_unix_tool_transport(cfg: ToolTransportConfig) -> std::io::Result<ToolTransportHandle> {
    let run_dir = std::env::var(crate::ab::RUN_DIR_ENV)
        .ok()
        .map(|raw| raw.trim().to_string())
        .filter(|raw| !raw.is_empty())
        .map(PathBuf::from);

    let tag = short_transport_tag(&cfg.session_id);
    let socket_path =
        crate::platform::tool_transport_endpoint_for(run_dir.as_deref(), &tag, None, false);
    if let Some(dir) = socket_path.parent() {
        std::fs::create_dir_all(dir)?;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    let _ = std::fs::remove_file(&socket_path);

    let listener = tokio::net::UnixListener::bind(&socket_path)?;
    std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600))?;

    // Expose `berry` on the agent PATH as this exact executable when running
    // from the unified `berry-bot` binary (argv0 routing dispatches
    // `berry <cmd>` to CLI subcommands). Development thin wrappers keep the
    // legacy sibling `berry` lookup in `attach_env`.
    let unified = std::env::var("BERRY_BOT_UNIFIED")
        .map(|value| matches!(value.trim(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false);
    let cli_dir = if unified {
        prepare_cli_dir(
            std::env::current_exe().ok(),
            &socket_path.with_extension("cli"),
            false,
        )
    } else {
        None
    };

    let session_id = cfg.session_id.clone();
    let cfg = Arc::new(cfg);
    let http = reqwest::Client::new();
    let task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let cfg = Arc::clone(&cfg);
            let http = http.clone();
            tokio::spawn(async move {
                handle_unix_client(stream, cfg, http).await;
            });
        }
    });

    Ok(ToolTransportHandle {
        socket_path,
        session_id,
        cli_dir,
        task,
    })
}

/// Windows named-pipe transport: same JSON-line protocol over
/// `\\.\pipe\berry-tool-gen-<N>-<tag>` (or `...-<tag>` outside A/B mode).
#[cfg(windows)]
pub fn spawn_windows_tool_transport(
    cfg: ToolTransportConfig,
) -> std::io::Result<ToolTransportHandle> {
    let tag = short_transport_tag(&cfg.session_id);
    let generation = crate::ab::current_generation();
    let pipe_path = crate::platform::tool_transport_endpoint_for(None, &tag, generation, true);
    let pipe_name = pipe_path.to_string_lossy().to_string();

    let unified = std::env::var("BERRY_BOT_UNIFIED")
        .map(|value| matches!(value.trim(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false);
    let cli_dir = if unified {
        prepare_cli_dir(
            std::env::current_exe().ok(),
            &std::env::temp_dir().join(format!("berry-tool-{tag}.cli")),
            true,
        )
    } else {
        None
    };

    let session_id = cfg.session_id.clone();
    let cfg = Arc::new(cfg);
    let http = reqwest::Client::new();
    let task = tokio::spawn(async move {
        let handler_cfg = Arc::clone(&cfg);
        let handler_http = http.clone();
        if let Err(err) = crate::win_pipe::serve(&pipe_name, move |stream| {
            let cfg = Arc::clone(&handler_cfg);
            let http = handler_http.clone();
            async move {
                handle_tool_client_stream(stream, cfg, http).await;
            }
        })
        .await
        {
            tracing::warn!(error = %err, pipe = %pipe_name, "Windows tool transport pipe stopped");
        }
    });

    Ok(ToolTransportHandle {
        socket_path: pipe_path,
        session_id,
        cli_dir,
        task,
    })
}

fn prepare_cli_dir(exe: Option<PathBuf>, cli_dir: &Path, windows: bool) -> Option<PathBuf> {
    let _ = std::fs::remove_dir_all(cli_dir);
    let exe = exe?;
    match crate::platform::link_exe_as_cli(&exe, cli_dir, windows) {
        Ok(bin) => bin.parent().map(Path::to_path_buf),
        Err(_) => {
            let _ = std::fs::remove_dir_all(cli_dir);
            None
        }
    }
}

fn short_transport_tag(session_id: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(session_id.as_bytes());
    hasher.update(b":");
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos().to_le_bytes())
            .unwrap_or([0; 16]),
    );
    let hex = hex::encode(hasher.finalize());
    hex[..10].to_string()
}

/// One JSON-line request/response exchange over any byte stream (Unix socket
/// or Windows named pipe). This is the shared wire contract.
async fn handle_tool_client_stream<S>(
    stream: S,
    cfg: Arc<ToolTransportConfig>,
    http: reqwest::Client,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);
    let mut line = String::new();
    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
        return;
    }
    let resp = match serde_json::from_str::<SocketRequest>(line.trim()) {
        Ok(req) => dispatch_request(req, &cfg, &http).await,
        Err(err) => SocketResponse {
            http_status: 400,
            body: json!({
                "status": "error",
                "code": "invalid_request",
                "message": err.to_string(),
            }),
        },
    };
    if let Ok(mut encoded) = serde_json::to_string(&resp) {
        encoded.push('\n');
        let _ = write_half.write_all(encoded.as_bytes()).await;
        let _ = write_half.shutdown().await;
    }
}

#[cfg(unix)]
async fn handle_unix_client(
    stream: tokio::net::UnixStream,
    cfg: Arc<ToolTransportConfig>,
    http: reqwest::Client,
) {
    handle_tool_client_stream(stream, cfg, http).await;
}

fn runner_local_catalog_tools() -> Vec<Value> {
    berry_tools::specs_in_order(berry_tools::LOCAL_TRANSPORT_TOOL_ORDER)
        .into_iter()
        .filter(|spec| spec.site == berry_tools::ExecutionSite::Local)
        .map(|spec| {
            let mut entry = json!({
                "name": spec.transport_name(),
                "site": "local",
                "description": spec.description,
                "inputSchema": spec.input_schema(),
                "annotations": spec.annotations,
            });
            if let Some(schema) = entry.get_mut("inputSchema") {
                schema["additionalProperties"] = json!(false);
            }
            entry
        })
        .collect()
}

async fn dispatch_request(
    req: SocketRequest,
    cfg: &ToolTransportConfig,
    http: &reqwest::Client,
) -> SocketResponse {
    let hub = cfg.hub_origin.trim_end_matches('/');
    match req.method.as_str() {
        "catalog" => {
            let local_tools = runner_local_catalog_tools();
            match http
                .get(format!("{hub}{}", berry_tools::routes::TOOLS_CATALOG))
                .bearer_auth(&cfg.session_token)
                .send()
                .await
            {
                Ok(r) => {
                    let status = r.status().as_u16();
                    let mut body = r
                        .json::<Value>()
                        .await
                        .unwrap_or_else(|_| json!({"status": "error"}));
                    if let Some(arr) = body.get_mut("tools").and_then(Value::as_array_mut) {
                        for local in local_tools {
                            let alias = local.get("name").and_then(Value::as_str).unwrap_or("");
                            let canonical = alias.strip_prefix("local/").unwrap_or(alias);
                            if !arr.iter().any(|t| {
                                t.get("name").and_then(Value::as_str) == Some(canonical)
                                    || t.get("localAlias").and_then(Value::as_str) == Some(alias)
                            }) {
                                arr.push(local);
                            }
                        }
                    }
                    SocketResponse {
                        http_status: status,
                        body,
                    }
                }
                Err(err) => SocketResponse {
                    http_status: 200,
                    body: json!({
                        "status": "ok",
                        "degraded": true,
                        "hubError": err.to_string(),
                        "tools": local_tools,
                    }),
                },
            }
        }
        "call" => {
            let tool = req.tool.unwrap_or_default();
            let canonical = berry_tools::lookup_transport_tool(&tool);
            let local_name = canonical
                .filter(|spec| spec.site == berry_tools::ExecutionSite::Local)
                .map(|spec| spec.name)
                .or_else(|| {
                    tool.strip_prefix("local/").and_then(|short| {
                        berry_tools::local_lookup_tool(short).map(|spec| spec.name)
                    })
                });
            if let Some(local_name) = local_name {
                match local_name {
                    berry_tools::names::LOCAL_PING => {
                        return SocketResponse {
                            http_status: 200,
                            body: json!({
                                "status": "ok",
                                "site": "local",
                                "sessionId": cfg.session_id,
                            }),
                        };
                    }
                    berry_tools::names::SKILL_LIST => {
                        let Some(cwd_path) = cfg.cwd.as_deref() else {
                            return SocketResponse {
                                http_status: 200,
                                body: json!({
                                    "status": "ok",
                                    "site": "local",
                                    "cwd": "",
                                    "skills": [],
                                }),
                            };
                        };
                        let agent = req
                            .args
                            .get("agent")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|agent| !agent.is_empty())
                            .unwrap_or(&cfg.agent);
                        let skills = crate::local::skills(cwd_path, agent);
                        return SocketResponse {
                            http_status: 200,
                            body: json!({
                                "status": "ok",
                                "site": "local",
                                "cwd": cwd_path.display().to_string(),
                                "skills": skills,
                            }),
                        };
                    }
                    berry_tools::names::SKILL_LOOKUP => {
                        let name = req
                            .args
                            .get("name")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .unwrap_or("");
                        let Some(cwd_path) = cfg.cwd.as_deref() else {
                            return SocketResponse {
                                http_status: 404,
                                body: json!({"status": "error", "error": {"code": "no_cwd", "message": "session has no cwd"}}),
                            };
                        };
                        let agent = req
                            .args
                            .get("agent")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|agent| !agent.is_empty())
                            .unwrap_or(&cfg.agent);
                        let skills = crate::local::skills(cwd_path, agent);
                        let Some(found) = skills.into_iter().find(|s| s.name == name) else {
                            return SocketResponse {
                                http_status: 404,
                                body: json!({"status": "error", "error": {"code": "skill_not_found", "message": format!("skill not found: {name}")}}),
                            };
                        };
                        match crate::local::read_file(
                            std::path::Path::new(&found.path),
                            cwd_path,
                            agent,
                        ) {
                            Ok(file) => {
                                return SocketResponse {
                                    http_status: 200,
                                    body: json!({
                                        "status": "ok",
                                        "site": "local",
                                        "name": found.name,
                                        "path": found.path,
                                        "content": file.content,
                                        "truncated": file.truncated,
                                    }),
                                };
                            }
                            Err(err) => {
                                return SocketResponse {
                                    http_status: 404,
                                    body: json!({"status": "error", "error": {"code": err.code, "message": err.message}}),
                                };
                            }
                        }
                    }
                    berry_tools::names::SEARCH_CONTENT => {
                        let query = req.args.get("query").and_then(Value::as_str).unwrap_or("");
                        let limit =
                            req.args.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
                        let (matches, truncated) = match cfg.cwd.as_deref() {
                            Some(cwd_path) => bounded_search_content(cwd_path, query, limit),
                            None => (Vec::new(), false),
                        };
                        return SocketResponse {
                            http_status: 200,
                            body: json!({
                                "status": "ok",
                                "site": "local",
                                "query": query,
                                "matches": matches,
                                "truncated": truncated,
                            }),
                        };
                    }
                    berry_tools::names::SEARCH_FILES => {
                        let query = req.args.get("query").and_then(Value::as_str).unwrap_or("");
                        let limit = req
                            .args
                            .get("limit")
                            .and_then(Value::as_u64)
                            .unwrap_or(50)
                            .clamp(1, 200) as usize;
                        let paths = match cfg.cwd.as_deref() {
                            Some(cwd_path) => crate::local::search_files(cwd_path, query, limit),
                            None => Vec::new(),
                        };
                        return SocketResponse {
                            http_status: 200,
                            body: json!({
                                "status": "ok",
                                "site": "local",
                                "paths": paths,
                            }),
                        };
                    }
                    berry_tools::names::DISPLAY_IMAGE => {
                        return handle_local_display_image(&req.args, cfg).await;
                    }
                    berry_tools::names::SEND_FILE
                    | berry_tools::names::FILE_PUT
                    | berry_tools::names::FILE_GET
                    | berry_tools::names::FILE_LS => {
                        let cwd = cfg
                            .cwd
                            .as_deref()
                            .unwrap_or_else(|| std::path::Path::new("."));
                        let result = match local_name {
                            berry_tools::names::SEND_FILE => {
                                crate::file_transfer::tool_send_file(
                                    hub,
                                    &cfg.session_token,
                                    cwd,
                                    &req.args,
                                )
                                .await
                            }
                            berry_tools::names::FILE_PUT => {
                                crate::file_transfer::tool_file_put(
                                    hub,
                                    &cfg.session_token,
                                    cwd,
                                    &req.args,
                                )
                                .await
                            }
                            berry_tools::names::FILE_GET => {
                                crate::file_transfer::tool_file_get(
                                    hub,
                                    &cfg.session_token,
                                    cwd,
                                    &req.args,
                                )
                                .await
                            }
                            _ => {
                                crate::file_transfer::tool_file_ls(
                                    hub,
                                    &cfg.session_token,
                                    &req.args,
                                )
                                .await
                            }
                        };
                        let ok_flag = !result
                            .get("isError")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        return SocketResponse {
                            http_status: if ok_flag { 200 } else { 400 },
                            body: json!({
                                "status": if ok_flag { "ok" } else { "error" },
                                "site": "local",
                                "result": result,
                            }),
                        };
                    }
                    berry_tools::names::ASK_USER_QUESTION => {
                        return handle_local_ask_user_question(&req.args, cfg).await;
                    }
                    _ => {}
                }
            }
            let target_tool = canonical
                .map(|spec| spec.name.to_string())
                .unwrap_or_else(|| tool.strip_prefix("hub/").unwrap_or(&tool).to_string());
            let session_id = req.session_id.or_else(|| Some(cfg.session_id.clone()));
            match http
                .post(format!("{hub}{}", berry_tools::routes::TOOLS_CALL))
                .bearer_auth(&cfg.session_token)
                .json(&json!({
                    "tool": target_tool,
                    "args": req.args,
                    "sessionId": session_id,
                    "idempotencyKey": req.idempotency_key,
                }))
                .send()
                .await
            {
                Ok(r) => {
                    let status = r.status().as_u16();
                    let body = r
                        .json::<Value>()
                        .await
                        .unwrap_or_else(|_| json!({"status": "error"}));
                    SocketResponse {
                        http_status: status,
                        body,
                    }
                }
                Err(err) => SocketResponse {
                    http_status: 502,
                    body: json!({"status": "error", "code": "hub_unreachable", "message": err.to_string()}),
                },
            }
        }
        other => SocketResponse {
            http_status: 400,
            body: json!({"status": "error", "code": "unknown_method", "message": format!("unsupported method: {other}")}),
        },
    }
}

/// Largest image `display_image` will send back inline (the hub keeps tool
/// images as session files; its inline payload cap is 8 MiB, base64 inflates
/// by a third).
const MAX_DISPLAY_IMAGE_BYTES: u64 = 4 * 1024 * 1024;

fn sniff_display_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"BM") {
        return Some("image/bmp");
    }
    if bytes.len() >= 12
        && &bytes[4..8] == b"ftyp"
        && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis")
    {
        return Some("image/avif");
    }
    None
}

fn display_image_fail(message: impl Into<String>) -> Value {
    json!({
        "content": [{"type": "text", "text": message.into()}],
        "isError": true
    })
}

/// Validate and read a local image for `local/display_image`.
pub(crate) fn display_image(arguments: &Value, cwd: &Path) -> Value {
    let raw_path = arguments
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|path| !path.is_empty() && path.chars().count() <= 4096);
    let Some(raw_path) = raw_path else {
        return display_image_fail("An image path is required.");
    };
    let candidate = if Path::new(raw_path).is_absolute() {
        PathBuf::from(raw_path)
    } else {
        cwd.join(raw_path)
    };
    let Ok(path) = std::fs::canonicalize(&candidate) else {
        return display_image_fail(format!(
            "Failed to display image: file not found: {raw_path}"
        ));
    };
    // P0 S-02 (A-02): prevent prompt-injected arbitrary file reads via
    // display_image. Reject sensitive paths (e.g. ~/.ssh, ~/.aws, /etc) and
    // require the canonical file to live inside the session cwd or system temp.
    if crate::sensitive_paths::is_credential_sensitive_resolved(&path) {
        return display_image_fail(
            "Failed to display image: path is in a protected/sensitive location",
        );
    }
    let Ok(metadata) = std::fs::metadata(&path) else {
        return display_image_fail(format!("Failed to display image: cannot read {raw_path}"));
    };
    if !metadata.is_file() {
        return display_image_fail("Failed to display image: not a regular file");
    }
    if metadata.len() == 0 || metadata.len() > MAX_DISPLAY_IMAGE_BYTES {
        return display_image_fail(format!(
            "Failed to display image: file must be between 1 byte and {} bytes",
            MAX_DISPLAY_IMAGE_BYTES
        ));
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return display_image_fail(format!("Failed to display image: cannot read {raw_path}"));
    };
    let Some(mime) = sniff_display_image_mime(&bytes) else {
        return display_image_fail("Failed to display image: unsupported image content");
    };
    let title = arguments
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(String::from);
    let file_name = title.unwrap_or_else(|| {
        path.file_name()
            .and_then(|name| name.to_str())
            .map(String::from)
            .unwrap_or_else(|| "image".to_string())
    });
    use base64::Engine as _;
    let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
    json!({
        "content": [
            {"type": "text", "text": format!("Displayed image: {file_name}")},
            {"type": "image", "data": data, "mimeType": mime}
        ],
        "isError": false
    })
}

/// `local/display_image` (`2.2-W2-01`): validate/read the image, upload it to
/// Hub files (`inline_media`) so the image is durably addressed by file id,
/// and emit an `artifact.image` event through the turn's sink (Hub keeps
/// inline fallbacks as a content-addressed file).
async fn handle_local_display_image(args: &Value, cfg: &ToolTransportConfig) -> SocketResponse {
    let cwd = cfg
        .cwd
        .as_deref()
        .unwrap_or_else(|| std::path::Path::new("."));
    let mut result = display_image(args, cwd);
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !is_error {
        let hub = cfg.hub_origin.trim_end_matches('/');
        let raw_path = args.get("path").and_then(Value::as_str).unwrap_or("");
        let title = args
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty());
        let candidate = if std::path::Path::new(raw_path).is_absolute() {
            PathBuf::from(raw_path)
        } else {
            cwd.join(raw_path)
        };
        let mut uploaded_id: Option<String> = None;
        if let Ok(path) = std::fs::canonicalize(&candidate)
            && let Ok(meta) = std::fs::metadata(&path)
            && meta.is_file()
        {
            match crate::file_transfer::upload_local_file(
                hub,
                &cfg.session_token,
                &path,
                meta.len(),
                None,
                "inline_media",
                title,
                Some(0),
            )
            .await
            {
                Ok(dto) => {
                    if let Some(events) = cfg.events.as_ref() {
                        let _ = events.send(
                            crate::adapter::AdapterEvent::new(
                                berry_protocol::BerryEventPayload::ArtifactImage {
                                    image_id: dto.file_id.clone(),
                                    file_name: Some(dto.filename.clone()),
                                    mime_type: Some(dto.mime.clone()),
                                    source: Some(json!({
                                        "type": "file",
                                        "file_id": dto.file_id.clone(),
                                        "media_type": dto.mime.clone(),
                                    })),
                                    path: Some(path.to_string_lossy().to_string()),
                                    status: Some("file".to_string()),
                                },
                            )
                            .with_native_type("berry.local.display_image"),
                        );
                    }
                    uploaded_id = Some(dto.file_id.clone());
                    result["fileId"] = json!(dto.file_id);
                    result["file"] = serde_json::to_value(&dto).unwrap_or(Value::Null);
                }
                Err(err) => {
                    tracing::warn!(
                        session_id = %cfg.session_id,
                        error = %err,
                        "local/display_image upload failed; emitting inline image event"
                    );
                }
            }
        }
        // Hub unreachable / upload refused: still carry the inline image so
        // the Hub's tool_images path can keep it when the event arrives.
        if uploaded_id.is_none()
            && let Some(events) = cfg.events.as_ref()
            && let Some(blocks) = result.get("content").and_then(Value::as_array)
            && let Some(block) = blocks
                .iter()
                .find(|b| b.get("type").and_then(Value::as_str) == Some("image"))
            && let Some(data) = block.get("data").and_then(Value::as_str)
        {
            let mime = block
                .get("mimeType")
                .and_then(Value::as_str)
                .map(str::to_string);
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let mut source = json!({ "type": "base64", "data": data });
            if let Some(mime) = mime.as_deref() {
                source["media_type"] = json!(mime);
            }
            let _ = events.send(
                crate::adapter::AdapterEvent::new(
                    berry_protocol::BerryEventPayload::ArtifactImage {
                        image_id: format!("img_display_{nanos:x}"),
                        file_name: args
                            .get("title")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        mime_type: mime,
                        source: Some(source),
                        path: None,
                        status: Some("inline".to_string()),
                    },
                )
                .with_native_type("berry.local.display_image"),
            );
        }
    }
    SocketResponse {
        http_status: if is_error { 400 } else { 200 },
        body: json!({
            "status": if is_error { "error" } else { "ok" },
            "site": "local",
            "result": result,
        }),
    }
}

async fn handle_local_ask_user_question(args: &Value, cfg: &ToolTransportConfig) -> SocketResponse {
    let Some(broker) = cfg.questions.as_ref() else {
        return SocketResponse {
            http_status: 503,
            body: json!({
                "status": "error",
                "code": "question_broker_unavailable",
                "message": "interactive question broker is not attached to this turn",
            }),
        };
    };
    let Some(events) = cfg.events.as_ref() else {
        return SocketResponse {
            http_status: 503,
            body: json!({
                "status": "error",
                "code": "event_sink_unavailable",
                "message": "turn event sink is not attached to this transport",
            }),
        };
    };
    let prompt = args
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Please confirm")
        .to_string();
    let title = args
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let multi_select = args
        .get("multiSelect")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let options: Vec<String> = args
        .get("options")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let request_id = format!("cli-ask-{nanos:x}");
    let fields = Some(json!({
        "title": title,
        "options": options,
        "multiSelect": multi_select,
    }));
    let turn_id = {
        let current = crate::util::lock_or_recover(&cfg.turn_id);
        let trimmed = current.trim().to_string();
        (!trimmed.is_empty()).then_some(trimmed)
    };
    let record = berry_protocol::QuestionRecord {
        request_id: request_id.clone(),
        session_id: Some(cfg.session_id.clone()),
        turn_id,
        prompt: Some(prompt),
        fields,
        ..Default::default()
    };
    let reg = broker
        .register(cfg.session_id.clone(), request_id.clone())
        .await;
    let _ = events.send(
        crate::adapter::AdapterEvent::new(berry_protocol::BerryEventPayload::QuestionRequested {
            question: record,
        })
        .with_item(request_id.clone())
        .with_channel(berry_protocol::Channel::Control),
    );
    match tokio::time::timeout(std::time::Duration::from_secs(300), reg.receiver).await {
        Ok(Ok(decision)) => {
            let _ = events.send(
                crate::adapter::AdapterEvent::new(
                    berry_protocol::BerryEventPayload::QuestionResolved {
                        request_id: request_id.clone(),
                        answers: decision.answers.clone(),
                    },
                )
                .with_channel(berry_protocol::Channel::Control),
            );
            SocketResponse {
                http_status: 200,
                body: json!({
                    "status": "ok",
                    "site": "local",
                    "requestId": request_id,
                    "answers": decision.answers,
                }),
            }
        }
        _ => {
            broker
                .cancel_registration(&cfg.session_id, &request_id, reg.generation)
                .await;
            let _ = events.send(
                crate::adapter::AdapterEvent::new(
                    berry_protocol::BerryEventPayload::QuestionCancelled {
                        request_id: request_id.clone(),
                        reason: Some("timeout_or_cancelled".into()),
                    },
                )
                .with_channel(berry_protocol::Channel::Control),
            );
            SocketResponse {
                http_status: 408,
                body: json!({
                    "status": "error",
                    "code": "question_timeout",
                    "requestId": request_id,
                    "message": "timed out waiting for user answer",
                }),
            }
        }
    }
}

/// Bounded workspace content search (`RC-L1` / `local/search_content`):
/// walks `cwd` skipping VCS/build directories, caps file size at 1 MiB,
/// files scanned at 200, and total matches at `max_matches` (clamped 1..=50).
fn bounded_search_content(
    cwd: &std::path::Path,
    query: &str,
    max_matches: usize,
) -> (Vec<Value>, bool) {
    const MAX_FILES: usize = 200;
    const MAX_FILE_BYTES: u64 = 1024 * 1024;
    const MAX_LINE_CHARS: usize = 240;
    let needle = query.trim().to_ascii_lowercase();
    if needle.is_empty() || !cwd.is_dir() {
        return (Vec::new(), false);
    }
    let cap = max_matches.clamp(1, 50);
    let mut matches = Vec::new();
    let mut truncated = false;
    let mut scanned = 0usize;
    let mut stack = vec![cwd.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if path.is_dir() {
                if matches!(
                    name_str.as_ref(),
                    ".git" | "node_modules" | "target" | "dist" | ".next" | ".turbo" | "build"
                ) {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if !path.is_file() {
                continue;
            }
            if scanned >= MAX_FILES {
                truncated = true;
                break;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.len() > MAX_FILE_BYTES {
                continue;
            }
            scanned += 1;
            let Ok(text) = std::fs::read_to_string(&path) else {
                continue;
            };
            let rel = path
                .strip_prefix(cwd)
                .unwrap_or(&path)
                .to_string_lossy()
                .to_string();
            for (idx, line) in text.lines().enumerate() {
                if line.to_ascii_lowercase().contains(&needle) {
                    let snippet: String = line.chars().take(MAX_LINE_CHARS).collect();
                    matches.push(json!({
                        "path": rel,
                        "line": idx + 1,
                        "text": snippet,
                    }));
                    if matches.len() >= cap {
                        truncated = true;
                        return (matches, truncated);
                    }
                }
            }
        }
        if truncated {
            break;
        }
    }
    (matches, truncated)
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unix_tool_transport_creates_0600_short_socket_handles_local_ping_and_cleans_up() {
        let handle = spawn_unix_tool_transport(ToolTransportConfig {
            session_id: "sess_transport_test_1".into(),
            hub_origin: "http://127.0.0.1:9".into(),
            session_token: "secret-stays-inside-runner".into(),
            cwd: Some(PathBuf::from("/tmp")),
            agent: "claude".into(),
            turn_id: Arc::new(Mutex::new(String::new())),
            questions: None,
            events: None,
        })
        .unwrap();

        let path = handle.socket_path().to_path_buf();
        assert!(
            path.to_string_lossy().len() < 100,
            "socket path must stay under macOS 104B sun_path limit: {path:?}"
        );
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "ToolTransport socket must be 0600");

        let mut stream = tokio::net::UnixStream::connect(&path).await.unwrap();
        stream
            .write_all(b"{\"method\":\"call\",\"tool\":\"local/ping\",\"args\":{}}\n")
            .await
            .unwrap();
        let mut reader = BufReader::new(stream);
        let mut resp_line = String::new();
        reader.read_line(&mut resp_line).await.unwrap();
        let parsed: Value = serde_json::from_str(resp_line.trim()).unwrap();
        assert_eq!(parsed["httpStatus"], 200);
        assert_eq!(parsed["body"]["status"], "ok");
        assert_eq!(parsed["body"]["site"], "local");
        assert_eq!(parsed["body"]["sessionId"], "sess_transport_test_1");

        drop(handle);
        assert!(!path.exists(), "socket must be unlinked on Drop");
    }

    #[tokio::test]
    async fn local_ask_user_question_bridges_question_broker_over_unix_socket() {
        let broker = Arc::new(crate::question::QuestionBroker::new());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let handle = spawn_unix_tool_transport(ToolTransportConfig {
            session_id: "sess_ask".into(),
            hub_origin: "http://127.0.0.1:1".into(),
            session_token: "tok".into(),
            cwd: None,
            agent: "claude".into(),
            turn_id: Arc::new(Mutex::new("turn_1".into())),
            questions: Some(broker.clone()),
            events: Some(crate::adapter::EventSink::new(tx)),
        })
        .expect("spawn transport");
        let sock = handle.socket_path().to_path_buf();
        let client_task = tokio::spawn(async move {
            let mut stream = tokio::net::UnixStream::connect(&sock).await.unwrap();
            stream
                .write_all(
                    b"{\"method\":\"call\",\"tool\":\"ask_user_question\",\"args\":{\"prompt\":\"Ship now?\",\"options\":[\"Yes\",\"No\"]}}\n",
                )
                .await
                .unwrap();
            let mut line = String::new();
            BufReader::new(stream).read_line(&mut line).await.unwrap();
            serde_json::from_str::<Value>(&line).unwrap()
        });
        let ev = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let req_id = match ev.payload {
            berry_protocol::BerryEventPayload::QuestionRequested { question } => {
                question.request_id
            }
            other => panic!("expected QuestionRequested, got {other:?}"),
        };
        assert!(
            broker
                .resolve("sess_ask", &req_id, Some(json!({"answer": "Yes"})))
                .await
        );
        let resp = client_task.await.unwrap();
        assert_eq!(resp["httpStatus"], 200);
        assert_eq!(resp["body"]["site"], "local");
        assert_eq!(resp["body"]["answers"]["answer"], "Yes");
    }

    #[tokio::test]
    async fn local_ask_user_question_reads_the_live_shared_turn_id_on_every_warm_turn() {
        let broker = Arc::new(crate::question::QuestionBroker::new());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let turn_id = Arc::new(Mutex::new("turn_1".to_string()));
        let handle = spawn_unix_tool_transport(ToolTransportConfig {
            session_id: "sess_warm_ask".into(),
            hub_origin: "http://127.0.0.1:1".into(),
            session_token: "tok".into(),
            cwd: None,
            agent: "claude".into(),
            turn_id: turn_id.clone(),
            questions: Some(broker.clone()),
            events: Some(crate::adapter::EventSink::new(tx)),
        })
        .expect("spawn transport");
        let sock = handle.socket_path().to_path_buf();

        for (turn, prompt) in [("turn_1", "First?"), ("turn_2", "Second?")] {
            *turn_id.lock().unwrap() = turn.to_string();
            let sock = sock.clone();
            let prompt = prompt.to_string();
            let client_task = tokio::spawn(async move {
                let mut stream = tokio::net::UnixStream::connect(&sock).await.unwrap();
                let request = json!({
                    "method": "call",
                    "tool": "ask_user_question",
                    "args": {"prompt": prompt},
                });
                stream
                    .write_all(format!("{request}\n").as_bytes())
                    .await
                    .unwrap();
                let mut line = String::new();
                BufReader::new(stream).read_line(&mut line).await.unwrap();
                serde_json::from_str::<Value>(&line).unwrap()
            });
            let (req_id, event_turn_id) = loop {
                let ev = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
                    .await
                    .unwrap()
                    .unwrap();
                if let berry_protocol::BerryEventPayload::QuestionRequested { question } =
                    ev.payload
                {
                    break (question.request_id, question.turn_id);
                }
            };
            assert_eq!(
                event_turn_id.as_deref(),
                Some(turn),
                "warm turn {turn} ask must be attributed to its own turn"
            );
            assert!(
                broker
                    .resolve("sess_warm_ask", &req_id, Some(json!({"answer": turn})))
                    .await
            );
            let resp = client_task.await.unwrap();
            assert_eq!(resp["httpStatus"], 200);
            assert_eq!(resp["body"]["answers"]["answer"], turn);
        }
    }

    #[tokio::test]
    async fn catalog_returns_all_runner_local_tools_even_when_hub_is_offline() {
        let handle = spawn_unix_tool_transport(ToolTransportConfig {
            session_id: "sess_cat".into(),
            hub_origin: "http://127.0.0.1:9".into(),
            session_token: "tok".into(),
            cwd: None,
            agent: "claude".into(),
            turn_id: Arc::new(Mutex::new(String::new())),
            questions: None,
            events: None,
        })
        .expect("spawn transport");
        let mut stream = tokio::net::UnixStream::connect(handle.socket_path())
            .await
            .unwrap();
        stream
            .write_all(b"{\"method\":\"catalog\"}\n")
            .await
            .unwrap();
        let mut line = String::new();
        BufReader::new(stream).read_line(&mut line).await.unwrap();
        let resp: Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(resp["httpStatus"], 200);
        assert_eq!(resp["body"]["degraded"], true);
        let names: Vec<&str> = resp["body"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t.get("name").and_then(Value::as_str))
            .collect();
        for expected in [
            "local/ping",
            "local/skill_list",
            "local/skill_lookup",
            "local/search_files",
            "local/search_content",
            "local/display_image",
            "local/ask_user_question",
        ] {
            assert!(names.contains(&expected), "missing {expected} in {names:?}");
        }
    }

    #[tokio::test]
    async fn local_display_image_uploads_to_hub_files_and_emits_an_image_artifact() {
        use axum::Router;
        use axum::extract::{Query, State};
        use axum::http::StatusCode;
        use axum::routing::post;
        use base64::Engine as _;
        use std::collections::HashMap;

        async fn upload_handler(
            State(seen): State<Arc<Mutex<Vec<String>>>>,
            Query(query): Query<HashMap<String, String>>,
        ) -> (StatusCode, axum::Json<Value>) {
            let purpose = query.get("purpose").cloned().unwrap_or_default();
            seen.lock().unwrap().push(purpose.clone());
            (
                StatusCode::CREATED,
                axum::Json(json!({
                    "fileId": "file_img_test",
                    "namespace": "default",
                    "filename": query.get("filename").cloned().unwrap_or_default(),
                    "mime": "image/png",
                    "size": 68,
                    "sha256": "aa".repeat(32),
                    "status": "complete",
                    "url": "/api/v1/files/file_img_test/content",
                    "purpose": purpose,
                    "createdAt": 1,
                })),
            )
        }
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let tracker = seen.clone();
        let app = Router::new()
            .route(berry_tools::routes::FILES, post(upload_handler))
            .with_state(tracker);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = std::env::temp_dir().join(format!(
            "berry-display-upload-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let png = dir.join("tiny.png");
        std::fs::write(
            &png,
            base64::engine::general_purpose::STANDARD
                .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
                .unwrap(),
        )
        .unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let handle = spawn_unix_tool_transport(ToolTransportConfig {
            session_id: "sess_display".into(),
            hub_origin: format!("http://{addr}"),
            session_token: "tok".into(),
            cwd: Some(dir.clone()),
            agent: "claude".into(),
            turn_id: Arc::new(Mutex::new("turn_img".into())),
            questions: None,
            events: Some(crate::adapter::EventSink::new(tx)),
        })
        .expect("spawn transport");
        let sock = handle.socket_path().to_path_buf();
        let mut stream = tokio::net::UnixStream::connect(&sock).await.unwrap();
        let request = json!({
            "method": "call",
            "tool": "local/display_image",
            "args": {"path": "tiny.png", "title": "Chart"}
        });
        stream
            .write_all(format!("{request}\n").as_bytes())
            .await
            .unwrap();
        let mut line = String::new();
        BufReader::new(stream).read_line(&mut line).await.unwrap();
        let resp: Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(resp["httpStatus"], 200, "{resp}");
        assert_eq!(resp["body"]["site"], "local");
        assert_eq!(resp["body"]["result"]["fileId"], "file_img_test");
        let event = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        match event.payload {
            berry_protocol::BerryEventPayload::ArtifactImage {
                image_id,
                source,
                mime_type,
                ..
            } => {
                assert_eq!(image_id, "file_img_test");
                assert_eq!(mime_type.as_deref(), Some("image/png"));
                let source = source.expect("file source");
                assert_eq!(source["type"], "file");
                assert_eq!(source["file_id"], "file_img_test");
            }
            other => panic!("expected ArtifactImage, got {other:?}"),
        }
        assert_eq!(seen.lock().unwrap().as_slice(), ["inline_media"]);
        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unix_tool_transport_forwards_hub_calls_with_the_session_token_and_merges_catalog() {
        use axum::Router;
        use axum::extract::State;
        use axum::http::{HeaderMap, StatusCode};
        use axum::routing::{get, post};

        #[derive(Clone)]
        struct Seen {
            calls: Arc<Mutex<Vec<(String, Value)>>>,
        }

        async fn catalog() -> axum::Json<Value> {
            axum::Json(json!({
                "status": "ok",
                "tools": [
                    {"name": "change_title", "executionSite": "Hub"},
                    {"name": "skill_lookup", "executionSite": "Local", "localAlias": "local/skill_lookup"},
                ],
            }))
        }

        async fn call(
            State(seen): State<Seen>,
            headers: HeaderMap,
            axum::Json(body): axum::Json<Value>,
        ) -> (StatusCode, axum::Json<Value>) {
            let auth = headers
                .get("authorization")
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_string();
            seen.calls.lock().unwrap().push((auth, body.clone()));
            (
                StatusCode::OK,
                axum::Json(
                    json!({"status": "ok", "tool": body["tool"], "result": {"content": []}}),
                ),
            )
        }

        let seen = Seen {
            calls: Arc::new(Mutex::new(Vec::new())),
        };
        let app = Router::new()
            .route(berry_tools::routes::TOOLS_CATALOG, get(catalog))
            .route(berry_tools::routes::TOOLS_CALL, post(call))
            .with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let handle = spawn_unix_tool_transport(ToolTransportConfig {
            session_id: "sess_hub_call".into(),
            hub_origin: format!("http://{addr}"),
            session_token: "tok-inside-runner".into(),
            cwd: None,
            agent: "claude".into(),
            turn_id: Arc::new(Mutex::new(String::new())),
            questions: None,
            events: None,
        })
        .expect("spawn transport");

        let mut stream = tokio::net::UnixStream::connect(handle.socket_path())
            .await
            .unwrap();
        stream
            .write_all(b"{\"method\":\"catalog\"}\n")
            .await
            .unwrap();
        let mut line = String::new();
        BufReader::new(stream).read_line(&mut line).await.unwrap();
        let resp: Value = serde_json::from_str(line.trim()).unwrap();
        let names: Vec<&str> = resp["body"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert!(names.contains(&"change_title"), "{names:?}");
        assert!(
            !names.contains(&"local/skill_lookup"),
            "a hub catalog local entry is not duplicated by alias: {names:?}"
        );

        let mut stream = tokio::net::UnixStream::connect(handle.socket_path())
            .await
            .unwrap();
        let request = json!({
            "method": "call",
            "tool": "change_title",
            "args": {"title": "New title"},
        });
        stream
            .write_all(format!("{request}\n").as_bytes())
            .await
            .unwrap();
        let mut line = String::new();
        BufReader::new(stream).read_line(&mut line).await.unwrap();
        let resp: Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(resp["httpStatus"], 200, "{resp}");
        assert_eq!(resp["body"]["status"], "ok", "{resp}");
        {
            let calls = seen.calls.lock().unwrap();
            assert_eq!(calls.len(), 1, "{calls:?}");
            assert_eq!(calls[0].0, "Bearer tok-inside-runner");
            assert_eq!(calls[0].1["tool"], "change_title");
            assert_eq!(calls[0].1["args"]["title"], "New title");
            assert_eq!(calls[0].1["sessionId"], "sess_hub_call");
        }
        server.abort();
    }

    #[tokio::test]
    async fn attach_env_strips_runner_host_secrets_and_exposes_tool_sock() {
        let handle = spawn_unix_tool_transport(ToolTransportConfig {
            session_id: "sess_env_strip".into(),
            hub_origin: "http://127.0.0.1:9".into(),
            session_token: "tok".into(),
            cwd: None,
            agent: "claude".into(),
            turn_id: Arc::new(Mutex::new(String::new())),
            questions: None,
            events: None,
        })
        .expect("spawn transport");
        let expected_sock = handle.socket_path().to_string_lossy().to_string();
        let mut cmd = tokio::process::Command::new("/usr/bin/env");
        cmd.env("BERRY_RUNNER_TOKEN", "runner-secret-must-strip")
            .env("BERRY_HUB_TOKEN", "hub-secret-must-strip")
            .env("BERRY_ADMIN_TOKEN", "admin-secret-must-strip");
        attach_env(&mut cmd, &Some(handle));
        let output = cmd.output().await.expect("run /usr/bin/env");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            !stdout.contains("BERRY_RUNNER_TOKEN="),
            "runner token leaked"
        );
        assert!(!stdout.contains("BERRY_HUB_TOKEN="), "hub token leaked");
        assert!(!stdout.contains("BERRY_ADMIN_TOKEN="), "admin token leaked");
        assert!(
            stdout.contains(&format!("BERRY_TOOL_SOCK={expected_sock}")),
            "expected BERRY_TOOL_SOCK in child env"
        );
        assert!(
            stdout.contains("BERRY_SESSION_ID=sess_env_strip"),
            "expected safe non-secret BERRY_SESSION_ID in child env"
        );
    }

    #[tokio::test]
    async fn local_skill_lookup_uses_the_configured_agent_flavor() {
        let dir = std::env::temp_dir().join(format!(
            "berry-transport-skill-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let skill_dir = dir.join(".claude").join("skills").join("flavor-probe");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), "probe body").unwrap();

        let lookup = |agent: &'static str, session: &'static str| {
            let dir = dir.clone();
            async move {
                let handle = spawn_unix_tool_transport(ToolTransportConfig {
                    session_id: session.into(),
                    hub_origin: "http://127.0.0.1:9".into(),
                    session_token: "tok".into(),
                    cwd: Some(dir),
                    agent: agent.into(),
                    turn_id: Arc::new(Mutex::new(String::new())),
                    questions: None,
                    events: None,
                })
                .expect("spawn transport");
                let mut stream = tokio::net::UnixStream::connect(handle.socket_path())
                    .await
                    .unwrap();
                let request = json!({
                    "method": "call",
                    "tool": "local/skill_lookup",
                    "args": {"name": "flavor-probe"},
                });
                stream
                    .write_all(format!("{request}\n").as_bytes())
                    .await
                    .unwrap();
                let mut line = String::new();
                BufReader::new(stream).read_line(&mut line).await.unwrap();
                serde_json::from_str::<Value>(line.trim()).unwrap()
            }
        };

        let found = lookup("claude", "sess_skill_claude").await;
        assert_eq!(found["httpStatus"], 200, "{found}");
        assert_eq!(found["body"]["status"], "ok", "{found}");
        assert!(
            found["body"]["content"]
                .as_str()
                .unwrap_or_default()
                .contains("probe body"),
            "{found}"
        );
        let missed = lookup("dsh", "sess_skill_dsh").await;
        assert_eq!(missed["httpStatus"], 404, "{missed}");
        assert_eq!(missed["body"]["error"]["code"], "skill_not_found");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn display_image_blocks_credentials_and_allows_other_paths() {
        let dir = std::env::temp_dir().join(format!("berry-disp-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".ssh")).unwrap();
        let key = dir.join(".ssh").join("id_ed25519");
        std::fs::write(&key, "PRIVATE KEY").unwrap();
        let res = display_image(&json!({"path": key}), &dir);
        assert_eq!(res["isError"], true, "must reject credential file: {res}");
        let msg = res["content"][0]["text"].as_str().unwrap_or_default();
        assert!(msg.contains("protected/sensitive"), "{msg}");
        // A non-credential path outside cwd is no longer rejected by a
        // directory whitelist; it fails only on unsupported image content.
        let other =
            std::env::temp_dir().join(format!("berry-disp-other-{}.txt", std::process::id()));
        std::fs::write(&other, "not an image").unwrap();
        let res = display_image(&json!({"path": other}), &dir);
        let msg = res["content"][0]["text"].as_str().unwrap_or_default();
        assert!(!msg.contains("protected/sensitive"), "{msg}");
        assert!(!msg.contains("working directory"), "{msg}");
        let _ = std::fs::remove_file(&other);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bounded_search_content_finds_matches_and_skips_git() {
        let root = std::env::temp_dir().join(format!(
            "berry-search-content-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/secret.txt"), "needle_token").unwrap();
        std::fs::write(root.join("hello.rs"), "fn main() { /* needle_token */ }\n").unwrap();
        let (hits, truncated) = super::bounded_search_content(&root, "needle_token", 10);
        assert!(!truncated);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["path"], "hello.rs");
        assert_eq!(hits[0]["line"], 1);
        let _ = std::fs::remove_dir_all(&root);
    }
}

/// Cross-platform contract tests for the transport stream handler and
/// Windows endpoint naming (`2.2-W2-06`). They run on every host using an
/// in-memory duplex stream as a stand-in for the Windows named pipe; the
/// `cfg(windows)` pipe server/client paths compile to the same handler.
#[cfg(test)]
mod transport_contract_tests {
    use super::*;

    fn contract_cfg() -> Arc<ToolTransportConfig> {
        Arc::new(ToolTransportConfig {
            session_id: "sess_contract".into(),
            hub_origin: "http://127.0.0.1:9".into(),
            session_token: "tok-secret".into(),
            cwd: Some(PathBuf::from(".")),
            agent: "claude".into(),
            turn_id: Arc::new(Mutex::new(String::new())),
            questions: None,
            events: None,
        })
    }

    #[tokio::test]
    async fn generic_stream_handler_serves_local_ping_over_a_simulated_named_pipe() {
        let (client, server) = tokio::io::duplex(64 * 1024);
        let cfg = contract_cfg();
        let http = reqwest::Client::new();
        let task = tokio::spawn(async move {
            handle_tool_client_stream(server, cfg, http).await;
        });
        let (mut read_half, mut write_half) = tokio::io::split(client);
        write_half
            .write_all(b"{\"method\":\"call\",\"tool\":\"local/ping\",\"args\":{}}\n")
            .await
            .unwrap();
        let mut line = String::new();
        BufReader::new(&mut read_half)
            .read_line(&mut line)
            .await
            .unwrap();
        let parsed: Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(parsed["httpStatus"], 200, "{parsed}");
        assert_eq!(parsed["body"]["status"], "ok", "{parsed}");
        assert_eq!(parsed["body"]["site"], "local", "{parsed}");
        assert_eq!(parsed["body"]["sessionId"], "sess_contract", "{parsed}");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn generic_stream_handler_reports_invalid_json_as_400() {
        let (client, server) = tokio::io::duplex(16 * 1024);
        let cfg = contract_cfg();
        let http = reqwest::Client::new();
        let task = tokio::spawn(async move {
            handle_tool_client_stream(server, cfg, http).await;
        });
        let (mut read_half, mut write_half) = tokio::io::split(client);
        write_half.write_all(b"not-json\n").await.unwrap();
        let mut line = String::new();
        BufReader::new(&mut read_half)
            .read_line(&mut line)
            .await
            .unwrap();
        let parsed: Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(parsed["httpStatus"], 400, "{parsed}");
        assert_eq!(parsed["body"]["code"], "invalid_request", "{parsed}");
        task.await.unwrap();
    }

    #[test]
    fn windows_tool_pipe_names_are_generation_scoped() {
        let gen7 = crate::platform::tool_transport_endpoint_for(
            Some(Path::new("/tmp/run/gen-7")),
            "0123456789",
            Some(7),
            true,
        );
        assert_eq!(
            gen7.to_string_lossy(),
            r"\\.\pipe\berry-tool-gen-7-0123456789"
        );
        let plain = crate::platform::tool_transport_endpoint_for(None, "0123456789", None, true);
        assert_eq!(plain.to_string_lossy(), r"\\.\pipe\berry-tool-0123456789");
    }
}
