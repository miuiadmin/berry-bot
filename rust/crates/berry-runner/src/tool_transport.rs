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

#[derive(Debug, Clone)]
pub struct ToolTransportConfig {
    pub session_id: String,
    pub hub_origin: String,
    pub session_token: String,
    pub cwd: Option<PathBuf>,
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
        let _ = ctx;
        None
    }
}

/// Inject `BERRY_TOOL_SOCK` into a child command when a transport handle is active.
pub fn attach_env(cmd: &mut tokio::process::Command, handle: &Option<ToolTransportHandle>) {
    if let Some(h) = handle {
        cmd.env("BERRY_TOOL_SOCK", h.socket_path());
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
    let dir = PathBuf::from("/tmp/br");
    std::fs::create_dir_all(&dir)?;
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));

    let tag = short_socket_tag(&cfg.session_id);
    let socket_path = dir.join(format!("{tag}.sock"));
    let _ = std::fs::remove_file(&socket_path);

    let listener = tokio::net::UnixListener::bind(&socket_path)?;
    std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600))?;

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

    Ok(ToolTransportHandle { socket_path, task })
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
async fn dispatch_request(
    req: SocketRequest,
    cfg: &ToolTransportConfig,
    http: &reqwest::Client,
) -> SocketResponse {
    let hub = cfg.hub_origin.trim_end_matches('/');
    match req.method.as_str() {
        "catalog" => {
            match http
                .get(format!("{hub}/api/v1/tools/catalog"))
                .bearer_auth(&cfg.session_token)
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
            if tool == "local/search_files" {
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
