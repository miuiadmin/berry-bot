//! Berry 2.1 `ToolTransport` — local `0600` short-path Unix socket proxy
//! (`2.1-W2-01` Pure CLI-First control plane).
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

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::task::JoinHandle;

#[derive(Clone)]
pub struct ToolTransportConfig {
    pub session_id: String,
    pub hub_origin: String,
    pub session_token: String,
    pub cwd: Option<PathBuf>,
    pub turn_id: Option<String>,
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

/// Active local `ToolTransport` listener. Dropping stops the listener and
/// unlinks the `0600` socket file.
pub struct ToolTransportHandle {
    socket_path: PathBuf,
    session_id: String,
    task: JoinHandle<()>,
}

impl ToolTransportHandle {
    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }
}

/// Spawn a turn-scoped `0600` short-path Unix `ToolTransport` when the turn
/// carries a Hub session/bot token and `BERRY_HUB_URL` is configured.
/// Dropping the returned handle cleans up the listener and socket file.
pub fn maybe_spawn_for_turn(ctx: &crate::adapter::TurnContext) -> Option<ToolTransportHandle> {
    maybe_spawn_for_turn_with_events(ctx, None)
}

/// Same as [`maybe_spawn_for_turn`] while also attaching the turn's live
/// [`EventSink`] so `berry ask` (`ask_user_question`) over `BERRY_TOOL_SOCK`
/// can emit `question.requested` and await the human user's real answer (`RC-L1`).
pub fn maybe_spawn_for_turn_with_events(
    ctx: &crate::adapter::TurnContext,
    events: Option<crate::adapter::EventSink>,
) -> Option<ToolTransportHandle> {
    #[cfg(unix)]
    {
        let hub_origin = crate::bot_launch::hub_url().filter(|h| !h.is_empty())?;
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
            turn_id: Some(ctx.turn_id.clone()),
            questions: ctx.questions.clone(),
            events,
        };
        match spawn_unix_tool_transport(cfg) {
            Ok(handle) => Some(handle),
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    session_id = %ctx.session_id,
                    "failed to start BERRY_TOOL_SOCK proxy; continuing without socket transport"
                );
                None
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (ctx, events);
        None
    }
}

/// Runner/Hub host credentials that must never leak into spawned agent
/// subprocesses (`2.1-W0-01` / `W2-1` / `RC-P5`).
const AGENT_STRIPPED_SECRET_ENVS: &[&str] = &[
    "BERRY_RUNNER_TOKEN",
    "BERRY_CLIENT_TOKEN",
    "BERRY_HUB_TOKEN",
    "BERRY_HUB_MYSQL_URL",
    "BERRY_TOKEN",
    "BERRY_ADMIN_TOKEN",
    "BERRY_AUTH_TOKEN",
    "DATABASE_URL",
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
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        // P12: a turn running on a draining slot keeps invoking the `berry`
        // CLI beside that slot's `berry-runner`, never the new active slot's.
        if let Ok(current_path) = std::env::var("PATH") {
            let mut parts = vec![dir.to_path_buf()];
            parts.extend(std::env::split_paths(&current_path));
            if let Ok(joined) = std::env::join_paths(parts) {
                cmd.env("PATH", joined);
            }
        } else {
            cmd.env("PATH", dir);
        }
        let sibling = dir.join(if cfg!(windows) { "berry.exe" } else { "berry" });
        if sibling.is_file() {
            cmd.env("BERRY_CLI_BIN", sibling);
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
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

#[cfg(unix)]
pub fn spawn_unix_tool_transport(cfg: ToolTransportConfig) -> std::io::Result<ToolTransportHandle> {
    let dir = std::env::var(crate::ab::RUN_DIR_ENV)
        .ok()
        .map(|raw| raw.trim().to_string())
        .filter(|raw| !raw.is_empty())
        .map(|raw| PathBuf::from(raw).join("tool-sock"))
        .unwrap_or_else(|| PathBuf::from("/tmp/br"));
    std::fs::create_dir_all(&dir)?;
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));

    let tag = short_socket_tag(&cfg.session_id);
    let socket_path = dir.join(format!("{tag}.sock"));
    let _ = std::fs::remove_file(&socket_path);

    let listener = tokio::net::UnixListener::bind(&socket_path)?;
    std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600))?;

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
        task,
    })
}

#[cfg(unix)]
fn short_socket_tag(session_id: &str) -> String {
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

#[cfg(unix)]
async fn handle_unix_client(
    stream: tokio::net::UnixStream,
    cfg: Arc<ToolTransportConfig>,
    http: reqwest::Client,
) {
    let (read_half, mut write_half) = stream.into_split();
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
fn runner_local_catalog_tools() -> Vec<Value> {
    vec![
        json!({"name": "local/ping", "site": "local", "description": "Health-check the local Unix ToolTransport socket"}),
        json!({"name": "local/skill_list", "site": "local", "description": "List workspace and user Berry skills locally with zero Hub round-trip"}),
        json!({"name": "local/skill_lookup", "site": "local", "description": "Read a Berry skill body locally with zero Hub round-trip"}),
        json!({"name": "local/search_files", "site": "local", "description": "Search workspace file paths locally"}),
        json!({"name": "local/search_content", "site": "local", "description": "Bounded workspace content search locally"}),
        json!({"name": "local/display_image", "site": "local", "description": "Validate and display a local image file to the user"}),
        json!({"name": "local/ask_user_question", "site": "local", "description": "Ask the human user a structured question via QuestionBroker"}),
    ]
}

#[cfg(unix)]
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
                .get(format!("{hub}/api/v1/tools/catalog"))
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
                            let name = local.get("name").and_then(Value::as_str).unwrap_or("");
                            if !arr
                                .iter()
                                .any(|t| t.get("name").and_then(Value::as_str) == Some(name))
                            {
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
            // Explicit Runner-local execution site (`local/*`): handled locally
            // with zero Hub round-trip.
            if tool == "local/ping" {
                return SocketResponse {
                    http_status: 200,
                    body: json!({
                        "status": "ok",
                        "site": "local",
                        "sessionId": cfg.session_id,
                    }),
                };
            }
            if tool == "local/skill_list" || tool == "skill_list" {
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
                    .unwrap_or("claude");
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
            if tool == "local/skill_lookup" || tool == "skill_lookup" {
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
                    .unwrap_or("claude");
                let skills = crate::local::skills(cwd_path, agent);
                let Some(found) = skills.into_iter().find(|s| s.name == name) else {
                    return SocketResponse {
                        http_status: 404,
                        body: json!({"status": "error", "error": {"code": "skill_not_found", "message": format!("skill not found: {name}")}}),
                    };
                };
                match crate::local::read_file(std::path::Path::new(&found.path), cwd_path, agent) {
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
            if tool == "local/search_content" || tool == "search_content" {
                let query = req.args.get("query").and_then(Value::as_str).unwrap_or("");
                let limit = req.args.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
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
            if tool == "local/display_image" || tool == "display_image" {
                let cwd = cfg
                    .cwd
                    .as_deref()
                    .unwrap_or_else(|| std::path::Path::new("."));
                let result = crate::mcp_bridge::display_image(&req.args, cwd);
                return SocketResponse {
                    http_status: 200,
                    body: json!({
                        "status": "ok",
                        "site": "local",
                        "result": result,
                    }),
                };
            }
            if matches!(
                tool.as_str(),
                "local/send_file"
                    | "send_file"
                    | "local/file_put"
                    | "file_put"
                    | "local/file_get"
                    | "file_get"
                    | "local/file_ls"
                    | "file_ls"
            ) {
                let cwd = cfg
                    .cwd
                    .as_deref()
                    .unwrap_or_else(|| std::path::Path::new("."));
                let short = tool.strip_prefix("local/").unwrap_or(&tool);
                let result = match short {
                    "send_file" => {
                        crate::file_transfer::tool_send_file(
                            hub,
                            &cfg.session_token,
                            cwd,
                            &req.args,
                        )
                        .await
                    }
                    "file_put" => {
                        crate::file_transfer::tool_file_put(hub, &cfg.session_token, cwd, &req.args)
                            .await
                    }
                    "file_get" => {
                        crate::file_transfer::tool_file_get(hub, &cfg.session_token, cwd, &req.args)
                            .await
                    }
                    _ => {
                        crate::file_transfer::tool_file_ls(hub, &cfg.session_token, &req.args).await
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
            if tool == "local/ask_user_question" || tool == "ask_user_question" {
                return handle_local_ask_user_question(&req.args, cfg).await;
            }
            if tool == "local/search_files" || tool == "search_files" {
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
            let target_tool = tool.strip_prefix("hub/").unwrap_or(&tool);
            let session_id = req.session_id.or_else(|| Some(cfg.session_id.clone()));
            match http
                .post(format!("{hub}/api/v1/tools/call"))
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

#[cfg(unix)]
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
    let record = berry_protocol::QuestionRecord {
        request_id: request_id.clone(),
        session_id: Some(cfg.session_id.clone()),
        turn_id: cfg.turn_id.clone(),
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unix_tool_transport_creates_0600_short_socket_handles_local_ping_and_cleans_up() {
        let handle = spawn_unix_tool_transport(ToolTransportConfig {
            session_id: "sess_transport_test_1".into(),
            hub_origin: "http://127.0.0.1:9".into(),
            session_token: "secret-stays-inside-runner".into(),
            cwd: Some(PathBuf::from("/tmp")),
            turn_id: None,
            questions: None,
            events: None,
        })
        .unwrap();

        let path = handle.socket_path().to_path_buf();
        assert!(
            path.to_string_lossy().len() < 40,
            "socket path must stay well under macOS 104B sun_path limit: {path:?}"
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
            turn_id: Some("turn_1".into()),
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
    async fn catalog_returns_all_runner_local_tools_even_when_hub_is_offline() {
        let handle = spawn_unix_tool_transport(ToolTransportConfig {
            session_id: "sess_cat".into(),
            hub_origin: "http://127.0.0.1:9".into(),
            session_token: "tok".into(),
            cwd: None,
            turn_id: None,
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
    async fn attach_env_strips_runner_host_secrets_and_exposes_tool_sock() {
        let handle = spawn_unix_tool_transport(ToolTransportConfig {
            session_id: "sess_env_strip".into(),
            hub_origin: "http://127.0.0.1:9".into(),
            session_token: "tok".into(),
            cwd: None,
            turn_id: None,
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
