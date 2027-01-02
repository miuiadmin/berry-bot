//! The tools of an ordinary session (B-07), as `berry-runner mcp-bridge`
//! serves them to an agent that has no title of its own — Claude:
//! `change_title`, the words that point the agent to it, and the MCP config
//! the agent is started with.
//!
//! A call goes to the hub over its REST API with the session's own token
//! (`berry_protocol::SessionTools`, scopes `session-tools`), which there
//! renames this session and does nothing else. So whether a title is the
//! user's is the hub's word, not this process's; this process only carries
//! the hub's answer back to the agent in the words the old tool used.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use crate::bot_tools::{Refused, hub_request};

/// The server's name in Claude Code's MCP config, and so the first word of
/// its tools' ids.
pub const MCP_SERVER: &str = "berry";

/// Tool names come from the single `berry-tools` catalog.
pub const CHANGE_TITLE: &str = berry_tools::names::CHANGE_TITLE;
pub const LIST_PEERS: &str = berry_tools::names::LIST_PEERS;
pub const INSPECT_PEER: &str = berry_tools::names::INSPECT_PEER;
pub const PING_PEER: &str = berry_tools::names::PING_PEER;
pub const SESSION_JOB: &str = berry_tools::names::SESSION_JOB;
pub const NOTIFY: &str = berry_tools::names::NOTIFY;
pub const SPAWN_PEER: &str = berry_tools::names::SPAWN_PEER;
pub const SEND_FILE: &str = berry_tools::names::SEND_FILE;
pub const FILE_PUT: &str = berry_tools::names::FILE_PUT;
pub const FILE_GET: &str = berry_tools::names::FILE_GET;
pub const FILE_LS: &str = berry_tools::names::FILE_LS;

/// What the bridge is told of the hub's title rule: `1` when the agent is to
/// rename at the end of every turn.
pub const TITLE_PER_TURN_ENV: &str = "BERRY_TITLE_PER_TURN";

/// What the bridge is told of whether this agent renames through `change_title`
/// (Claude) or hands its own title up (the others): `0` suppresses the tool.
pub const TITLE_TOOL_ENV: &str = "BERRY_TITLE_TOOL";

/// The agent flavor the bridge serves, so `skill_lookup` searches that agent's
/// skill roots (Claude's `.claude/skills`, DSH's, ...) instead of one hardcoded
/// flavor. Absent falls back to `dsh` (the historical default).
pub const AGENT_ENV: &str = "BERRY_AGENT";

/// The longest title the hub keeps, as it says on every rename.
const MAX_TITLE_CHARS: usize = 200;

/// The `change_title` description, from the single `berry-tools` source.
pub const CHANGE_TITLE_DESCRIPTION: &str = berry_tools::descriptions::CHANGE_TITLE;

/// The same, when the agent renames at the end of every turn.
pub const CHANGE_TITLE_DESCRIPTION_PER_TURN: &str =
    berry_tools::descriptions::CHANGE_TITLE_PER_TURN;

/// What the agent is told when the title is the user's — the hub's words.
pub const LOCKED_MESSAGE: &str =
    "Session title is locked by the user. Only the user can unlock it.";

/// The tool's id as the agent sees it (`mcp__berry__change_title`).
pub fn change_title_tool() -> String {
    format!("mcp__{MCP_SERVER}__{CHANGE_TITLE}")
}

/// The session tools that run without a prompt (derived from the single
/// authoritative `berry-tools` catalog for `SessionKind::Ordinary`, P0 S-02 / A-02):
/// `inspect_peer`, `ping_peer`, and `spawn_peer` are Prompt / HubEnforcedPrompt
/// and never auto-allowed for ordinary sessions.
pub fn auto_allowed_tools(title_tool: bool) -> Vec<String> {
    berry_tools::specs_in_order(berry_tools::SESSION_TOOL_ORDER)
        .into_iter()
        .filter(|spec| title_tool || spec.name != CHANGE_TITLE)
        .filter(|spec| {
            spec.approval_for(berry_tools::SessionKind::Ordinary)
                == berry_tools::ApprovalPolicy::Auto
        })
        .map(|spec| format!("mcp__{MCP_SERVER}__{}", spec.name))
        .collect()
}

/// The `change_title` description for the rule the hub stated.
pub fn change_title_description(per_turn: bool) -> &'static str {
    if per_turn {
        CHANGE_TITLE_DESCRIPTION_PER_TURN
    } else {
        CHANGE_TITLE_DESCRIPTION
    }
}

/// The pointer in the agent's system prompt: always on, so an agent that
/// lists MCP tools by name only has a reason to call this one. In per-turn
/// mode it says to rewrite the title before finishing every turn.
pub fn title_steer(tool: &str, per_turn: bool) -> String {
    if per_turn {
        format!(
            "Per-turn title updates are enabled for this hub: before finishing each user turn, \
             call the tool \"{tool}\" with a concise task title (eight words or fewer, in the \
             conversation's language) that reflects the current focus of the conversation. \
             Rewrite the title every turn, even when the focus has shifted only slightly, and do \
             not skip turns. If a call fails, finish the turn normally without retrying more than \
             once."
        )
    } else {
        format!(
            "Set the chat title once with {tool} when the task is clear; rename only if the goal \
             changes substantially."
        )
    }
}

/// The tools, as MCP lists them — derived from the single `berry-tools` source.
pub fn tool_list(per_turn: bool) -> Vec<Value> {
    berry_tools::specs_in_order(berry_tools::SESSION_TOOL_ORDER)
        .into_iter()
        .map(|spec| {
            let mut tool = spec.to_bridge_wire();
            if spec.name == CHANGE_TITLE && per_turn {
                tool["description"] = json!(CHANGE_TITLE_DESCRIPTION_PER_TURN);
            }
            tool
        })
        .collect()
}

pub fn is_session_tool(name: &str) -> bool {
    berry_tools::is_session_tool_name(name)
}

/// The title rule the runner put in the bridge's environment.
pub fn per_turn_from_env() -> bool {
    per_turn_of(std::env::var(TITLE_PER_TURN_ENV).ok().as_deref())
}

/// `1` is per-turn, as the runner writes it; nothing, `0`, `false`, `off`
/// and `no` are not.
fn per_turn_of(value: Option<&str>) -> bool {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return false;
    };
    !matches!(
        value.to_ascii_lowercase().as_str(),
        "0" | "false" | "off" | "no"
    )
}

/// Whether this agent renames through `change_title`, as the runner wrote it.
/// Absent means yes (a hub that predates the field minted the token for Claude
/// alone); `0` / `false` / `off` / `no` suppress the tool.
pub fn title_tool_from_env() -> bool {
    let value = std::env::var(TITLE_TOOL_ENV).ok();
    let Some(value) = value.as_deref().map(str::trim).filter(|v| !v.is_empty()) else {
        return true;
    };
    !matches!(
        value.to_ascii_lowercase().as_str(),
        "0" | "false" | "off" | "no"
    )
}

/// What a tool call has: the hub and this session, with the token the hub
/// gave the session for its tools.
#[derive(Clone)]
pub struct SessionHub {
    hub: String,
    token: String,
    session_id: String,
}

impl SessionHub {
    /// From what the runner put in the bridge's environment: `None` when the
    /// session was given no tools.
    pub fn from_env() -> Option<Self> {
        let var = |name: &str| {
            std::env::var(name)
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        };
        Some(Self {
            hub: var("BERRY_API_URL")?.trim_end_matches('/').to_string(),
            token: var("BERRY_SESSION_TOKEN")?,
            session_id: var("BERRY_SESSION_ID")?,
        })
    }

    pub fn new(hub: &str, token: &str, session_id: &str) -> Self {
        Self {
            hub: hub.trim_end_matches('/').to_string(),
            token: token.to_string(),
            session_id: session_id.to_string(),
        }
    }

    /// Rename the session to `title` as the hub's route says to.
    async fn rename(&self, title: &str) -> Result<Value, Refused> {
        hub_request(
            &self.hub,
            &self.token,
            reqwest::Method::PUT,
            &berry_tools::routes::fill_path(
                berry_tools::routes::SESSION_TITLE,
                &[("id", &self.session_id)],
            ),
            Some(&json!({"title": title})),
        )
        .await
    }

    /// The owner's other sessions, as the hub's peer route lists them.
    async fn list_peers(&self, limit: i64) -> Result<Value, Refused> {
        hub_request(
            &self.hub,
            &self.token,
            reqwest::Method::GET,
            &format!("{}?limit={limit}", berry_tools::routes::PEER_SESSIONS),
            None,
        )
        .await
    }

    /// One peer's summary and recent snippets, as the hub's peer route gives
    /// them (a session of another owner is refused there, not here).
    async fn inspect_peer(&self, id: &str, message_limit: i64) -> Result<Value, Refused> {
        hub_request(
            &self.hub,
            &self.token,
            reqwest::Method::GET,
            &format!(
                "{}?messageLimit={message_limit}",
                berry_tools::routes::fill_path(berry_tools::routes::PEER_SESSION, &[("id", id)])
            ),
            None,
        )
        .await
    }

    /// Deliver a message (with optional attachments) to a peer session through
    /// the hub's peer route (the same prompt dispatch a client uses).
    async fn ping_peer(
        &self,
        id: &str,
        message: &str,
        attachments: &[Value],
    ) -> Result<Value, Refused> {
        let mut body = json!({ "message": message });
        if !attachments.is_empty() {
            body["attachments"] = json!(attachments);
        }
        hub_request(
            &self.hub,
            &self.token,
            reqwest::Method::POST,
            &berry_tools::routes::fill_path(
                berry_tools::routes::PEER_SESSION_MESSAGE,
                &[("id", id)],
            ),
            Some(&body),
        )
        .await
    }

    /// This session's own background jobs, as the hub's session-tools route
    /// lists them.
    async fn session_jobs(&self) -> Result<Value, Refused> {
        hub_request(
            &self.hub,
            &self.token,
            reqwest::Method::GET,
            berry_tools::routes::SESSION_TOOL_JOBS,
            None,
        )
        .await
    }

    /// Send the user a notification through the hub's channels.
    async fn notify(&self, message: &str, title: Option<&str>) -> Result<Value, Refused> {
        let mut body = json!({ "message": message });
        if let Some(title) = title {
            body["title"] = json!(title);
        }
        hub_request(
            &self.hub,
            &self.token,
            reqwest::Method::POST,
            berry_tools::routes::SESSION_TOOL_NOTIFY,
            Some(&body),
        )
        .await
    }

    /// Create a peer session with its first task (gated: the agent asks the
    /// user first; the hub creates in the owner's namespace).
    async fn spawn_peer(&self, arguments: &Value) -> Result<Value, Refused> {
        hub_request(
            &self.hub,
            &self.token,
            reqwest::Method::POST,
            berry_tools::routes::PEER_SESSIONS,
            Some(arguments),
        )
        .await
    }
}

fn ok(text: String) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": false})
}

fn fail(text: String) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": true})
}

/// Upload any `filePaths` and merge with `fileIds` into `[{"fileId": ...}]`
/// attachment refs for `ping_peer` / `spawn_peer`.
async fn collect_peer_attachments(
    hub: &SessionHub,
    cwd: &Path,
    arguments: &Value,
) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    if let Some(ids) = arguments.get("fileIds").and_then(Value::as_array) {
        for item in ids {
            if let Some(id) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                out.push(json!({ "fileId": id }));
            }
        }
    }
    if let Some(paths) = arguments.get("filePaths").and_then(Value::as_array) {
        for item in paths {
            if let Some(raw) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                let (canonical, size) = crate::file_transfer::validate_outbound_path(raw, cwd)?;
                let uploaded = crate::file_transfer::upload_local_file(
                    &hub.hub,
                    &hub.token,
                    &canonical,
                    size,
                    None,
                    "peer_relay",
                    None,
                    None,
                )
                .await?;
                out.push(json!({ "fileId": uploaded.file_id }));
            }
        }
    }
    Ok(out)
}

/// Call one of the session's tools (using current working directory when none is supplied).
pub async fn call(hub: &SessionHub, name: &str, arguments: &Value) -> Value {
    let fallback = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    call_with_cwd(hub, name, arguments, &fallback).await
}

/// Call one of the session's tools with an explicit session `cwd`.
pub async fn call_with_cwd(hub: &SessionHub, name: &str, arguments: &Value, cwd: &Path) -> Value {
    match name {
        SEND_FILE => {
            crate::file_transfer::tool_send_file(&hub.hub, &hub.token, cwd, arguments).await
        }
        FILE_PUT => crate::file_transfer::tool_file_put(&hub.hub, &hub.token, cwd, arguments).await,
        FILE_GET => crate::file_transfer::tool_file_get(&hub.hub, &hub.token, cwd, arguments).await,
        FILE_LS => crate::file_transfer::tool_file_ls(&hub.hub, &hub.token, arguments).await,
        CHANGE_TITLE => {
            let Some(title) = arguments
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|title| !title.is_empty())
            else {
                return fail("Title must not be empty".to_string());
            };
            if title.chars().count() > MAX_TITLE_CHARS {
                return fail(format!(
                    "Failed to change chat title: title must be at most {MAX_TITLE_CHARS} characters"
                ));
            }
            rename_answer(title, hub.rename(title).await)
        }
        LIST_PEERS => {
            let limit = int_arg(arguments, "limit", 30).clamp(1, 100);
            peer_answer(hub.list_peers(limit).await)
        }
        INSPECT_PEER => {
            let Some(id) = peer_target(arguments) else {
                return fail("sessionIdPrefix must not be empty".to_string());
            };
            let message_limit = int_arg(arguments, "messageLimit", 30).clamp(1, 100);
            peer_answer(hub.inspect_peer(id, message_limit).await)
        }
        PING_PEER => {
            let Some(id) = peer_target(arguments) else {
                return fail("sessionIdPrefix must not be empty".to_string());
            };
            let Some(message) = arguments
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|m| !m.is_empty())
            else {
                return fail("message must not be empty".to_string());
            };
            let attachments = match collect_peer_attachments(hub, cwd, arguments).await {
                Ok(v) => v,
                Err(msg) => return fail(format!("Failed to attach peer files: {msg}")),
            };
            peer_answer(hub.ping_peer(id, message, &attachments).await)
        }
        SESSION_JOB => peer_answer(hub.session_jobs().await),
        NOTIFY => {
            let Some(message) = arguments
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|m| !m.is_empty())
            else {
                return fail("message must not be empty".to_string());
            };
            let title = arguments
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|t| !t.is_empty());
            peer_answer(hub.notify(message, title).await)
        }
        SPAWN_PEER => {
            let Some(message) = arguments
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|m| !m.is_empty())
            else {
                return fail("message (the remit) must not be empty".to_string());
            };
            let mut body = json!({ "message": message });
            for key in ["name", "agent", "model", "cwd", "machine"] {
                if let Some(value) = arguments
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                {
                    body[key] = json!(value);
                }
            }
            let attachments = match collect_peer_attachments(hub, cwd, arguments).await {
                Ok(v) => v,
                Err(msg) => return fail(format!("Failed to attach peer files: {msg}")),
            };
            if !attachments.is_empty() {
                body["attachments"] = json!(attachments);
            }
            peer_answer(hub.spawn_peer(&body).await)
        }
        _ => fail(format!("Unknown tool: {name}")),
    }
}

/// An integer tool argument, falling back to `default` when absent or not a
/// number.
fn int_arg(arguments: &Value, key: &str, default: i64) -> i64 {
    arguments
        .get(key)
        .and_then(Value::as_i64)
        .unwrap_or(default)
}

/// The peer a tool targets: `sessionIdPrefix` (the unified name, id or unique
/// prefix), falling back to the older `sessionId`. The hub resolves either.
fn peer_target(arguments: &Value) -> Option<&str> {
    ["sessionIdPrefix", "sessionId"]
        .iter()
        .find_map(|key| arguments.get(key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

/// A peer tool's answer: the hub's JSON carried back as text the agent reads,
/// or the hub's refusal in words.
fn peer_answer(answer: Result<Value, Refused>) -> Value {
    match answer {
        Ok(value) => ok(value.to_string()),
        Err(refused) if !refused.message.is_empty() => fail(refused.message),
        Err(refused) => fail(format!("Peer tool failed: {refused}")),
    }
}

/// What the agent is told, from what the hub answered: the words of the old
/// tool — said when the title took, the hub's own word when the title is the
/// user's, the hub's reason otherwise.
pub(crate) fn rename_answer(title: &str, answer: Result<Value, Refused>) -> Value {
    match answer {
        Ok(_) => ok(format!("Successfully changed chat title to: \"{title}\"")),
        Err(refused) if refused.code == "title_locked" => fail(LOCKED_MESSAGE.to_string()),
        Err(refused) if !refused.message.is_empty() => {
            fail(format!("Failed to change chat title: {}", refused.message))
        }
        Err(refused) => fail(format!("Failed to change chat title: {refused}")),
    }
}

/// The MCP config file of one turn: the bridge as a stdio server, with what
/// it needs in its environment (the hub, the session, its token). The file
/// is this user's own only and goes when the turn is over.
pub struct McpConfig {
    path: PathBuf,
}

impl McpConfig {
    /// Write a config for the bridge started with `args` and `env`.
    pub(crate) fn write(
        dir: &Path,
        args: &[String],
        env: Map<String, Value>,
    ) -> std::io::Result<Self> {
        let exe = std::env::current_exe()?;
        let mut server = Map::new();
        server.insert("type".to_string(), json!("stdio"));
        server.insert("command".to_string(), json!(exe));
        server.insert("args".to_string(), json!(args));
        server.insert("env".to_string(), Value::Object(env));
        let mut servers = Map::new();
        servers.insert(MCP_SERVER.to_string(), Value::Object(server));
        let mut config = Map::new();
        config.insert("mcpServers".to_string(), Value::Object(servers));

        std::fs::create_dir_all(dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        let path = dir.join(format!(
            "mcp-{args0}-{nanos:x}.json",
            args0 = std::process::id()
        ));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path)?;
        serde_json::to_writer(&mut file, &Value::Object(config))?;
        Ok(Self { path })
    }

    /// The config of an ordinary session's turn: the bridge with the
    /// session's tools and the token they call the hub with.
    pub fn for_session(
        dir: &Path,
        session_id: &str,
        cwd: &Path,
        hub_url: &str,
        tools: &berry_protocol::SessionTools,
        agent: &str,
    ) -> std::io::Result<Self> {
        let mut env = Map::new();
        env.insert("BERRY_API_URL".to_string(), json!(hub_url));
        env.insert("BERRY_SESSION_ID".to_string(), json!(session_id));
        env.insert("BERRY_SESSION_TOKEN".to_string(), json!(tools.tool_token));
        env.insert(AGENT_ENV.to_string(), json!(agent));
        env.insert(
            TITLE_PER_TURN_ENV.to_string(),
            json!(if tools.title_per_turn { "1" } else { "0" }),
        );
        env.insert(
            TITLE_TOOL_ENV.to_string(),
            json!(if tools.title_tool { "1" } else { "0" }),
        );
        let args = [
            "mcp-bridge".to_string(),
            "--cwd".to_string(),
            cwd.as_os_str().to_string_lossy().to_string(),
            "--session".to_string(),
            session_id.to_string(),
        ];
        Self::write(dir, &args, env)
    }

    /// The file's path, as `--mcp-config` names it.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for McpConfig {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_words_are_the_old_ones_and_say_which_rule_is_on() {
        assert_eq!(
            title_steer("mcp__berry__change_title", false),
            "Set the chat title once with mcp__berry__change_title when the task is clear; rename \
             only if the goal changes substantially."
        );
        let per_turn = title_steer("mcp__berry__change_title", true);
        assert!(per_turn.starts_with("Per-turn title updates are enabled for this hub:"));
        assert!(per_turn.contains("\"mcp__berry__change_title\""));
        assert!(per_turn.ends_with("without retrying more than once."));
        assert!(
            CHANGE_TITLE_DESCRIPTION
                .starts_with("Change the title of the current Berry Bot chat session. Call once")
        );
        assert!(CHANGE_TITLE_DESCRIPTION_PER_TURN.contains("at the end of every user turn"));
        assert_eq!(change_title_tool(), "mcp__berry__change_title");
    }

    #[test]
    fn the_tool_is_listed_with_the_rule_the_hub_stated() {
        let tools = tool_list(true);
        assert_eq!(tools.len(), 11);
        assert_eq!(tools[0]["name"], "change_title");
        assert_eq!(tools[0]["inputSchema"]["required"], json!(["title"]));
        assert_eq!(tools[0]["description"], CHANGE_TITLE_DESCRIPTION_PER_TURN);
        assert_eq!(tool_list(false)[0]["description"], CHANGE_TITLE_DESCRIPTION);
        // The peer & file relay tools (P2 / P10) ride the same session token.
        assert_eq!(tools[1]["name"], "list_peers");
        assert_eq!(tools[2]["name"], "inspect_peer");
        assert_eq!(
            tools[2]["inputSchema"]["required"],
            json!(["sessionIdPrefix"])
        );
        assert_eq!(tools[3]["name"], "ping_peer");
        assert_eq!(
            tools[3]["inputSchema"]["required"],
            json!(["sessionIdPrefix", "message"])
        );
        assert_eq!(tools[4]["name"], "session_job");
        assert_eq!(tools[5]["name"], "notify");
        assert_eq!(tools[5]["inputSchema"]["required"], json!(["message"]));
        assert_eq!(tools[6]["name"], "spawn_peer");
        assert_eq!(tools[7]["name"], "send_file");
        assert_eq!(tools[8]["name"], "file_put");
        assert_eq!(tools[9]["name"], "file_get");
        assert_eq!(tools[10]["name"], "file_ls");
        assert!(is_session_tool("change_title"));
        assert!(is_session_tool("list_peers"));
        assert!(is_session_tool("inspect_peer"));
        assert!(is_session_tool("ping_peer"));
        assert!(is_session_tool("session_job"));
        assert!(is_session_tool("notify"));
        assert!(is_session_tool("spawn_peer"));
        assert!(is_session_tool("send_file"));
        assert!(is_session_tool("file_put"));
        assert!(is_session_tool("file_get"));
        assert!(is_session_tool("file_ls"));
        assert!(!is_session_tool("bot_item"));
    }

    #[test]
    fn the_auto_allow_list_gates_spawn() {
        // Derived from `berry-mcp` for Ordinary sessions (P0 S-02 / A-02):
        // change_title (Claude), list_peers, session_job, notify are Auto;
        // inspect_peer, ping_peer, and spawn_peer are Prompt/HubEnforcedPrompt.
        let claude = auto_allowed_tools(true);
        assert!(claude.contains(&change_title_tool()));
        assert!(claude.contains(&format!("mcp__{MCP_SERVER}__{LIST_PEERS}")));
        assert!(claude.contains(&format!("mcp__{MCP_SERVER}__{SESSION_JOB}")));
        assert!(claude.contains(&format!("mcp__{MCP_SERVER}__{NOTIFY}")));
        assert!(!claude.iter().any(|t| t.ends_with(INSPECT_PEER)));
        assert!(!claude.iter().any(|t| t.ends_with(PING_PEER)));
        assert!(!claude.iter().any(|t| t.ends_with(SPAWN_PEER)));
        // An agent that renames itself gets no change_title, but still the rest.
        let other = auto_allowed_tools(false);
        assert!(!other.iter().any(|t| t.ends_with(CHANGE_TITLE)));
        assert!(other.contains(&format!("mcp__{MCP_SERVER}__{LIST_PEERS}")));
        assert!(!other.iter().any(|t| t.ends_with(SPAWN_PEER)));
    }

    #[test]
    fn peer_answers_carry_the_hub_json_or_its_refusal() {
        let listed = peer_answer(Ok(json!({"sessions": [{"id": "s2", "name": "Other"}]})));
        assert_eq!(listed["isError"], false);
        assert!(
            listed["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("s2")
        );
        let refused = peer_answer(Err(Refused {
            status: 404,
            message: "session s9 not found".to_string(),
            code: "session_not_found".to_string(),
        }));
        assert_eq!(refused["isError"], true);
        assert!(
            refused["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("not found")
        );
        assert_eq!(int_arg(&json!({"limit": 50}), "limit", 30), 50);
        assert_eq!(int_arg(&json!({}), "limit", 30), 30);
    }

    #[test]
    fn the_agent_is_told_what_the_hub_said() {
        let title = "Fix the login loop";
        assert_eq!(
            rename_answer(title, Ok(json!({"changed": true}))),
            ok(format!("Successfully changed chat title to: \"{title}\""))
        );
        // The same title on record is still a title that took.
        assert_eq!(
            rename_answer(title, Ok(json!({"changed": false})))["isError"],
            false
        );
        let locked = rename_answer(
            title,
            Err(Refused {
                status: 409,
                message: "Session title is locked by the user. Only the user can unlock it."
                    .to_string(),
                code: "title_locked".to_string(),
            }),
        );
        assert_eq!(locked["isError"], true);
        assert_eq!(locked["content"][0]["text"], LOCKED_MESSAGE);
        let refused = rename_answer(
            title,
            Err(Refused {
                status: 401,
                message: "invalid or missing bearer token".to_string(),
                code: "unauthorized".to_string(),
            }),
        );
        assert_eq!(
            refused["content"][0]["text"],
            "Failed to change chat title: invalid or missing bearer token"
        );
        let unreachable = rename_answer(
            title,
            Err(Refused {
                status: 0,
                message: String::new(),
                code: String::new(),
            }),
        );
        assert_eq!(
            unreachable["content"][0]["text"],
            "Failed to change chat title: the hub answered HTTP 0"
        );
    }

    #[test]
    fn the_title_rule_is_off_unless_the_runner_says_otherwise() {
        assert!(per_turn_of(Some("1")));
        assert!(per_turn_of(Some(" on ")));
        for value in [
            None,
            Some(""),
            Some("0"),
            Some("false"),
            Some("OFF"),
            Some(" no "),
        ] {
            assert!(!per_turn_of(value), "{value:?}");
        }
    }

    #[test]
    fn a_config_names_the_bridge_with_the_session_and_its_token() {
        let dir =
            std::env::temp_dir().join(format!("berry-session-mcp-test-{}", std::process::id()));
        let tools = berry_protocol::SessionTools {
            tool_token: "t0k3n".to_string(),
            title_per_turn: true,
            title_tool: true,
        };
        let config = McpConfig::for_session(
            &dir,
            "sess-plain",
            Path::new("/work/here"),
            "https://hub.example",
            &tools,
            "claude",
        )
        .unwrap();
        let text = std::fs::read_to_string(config.path()).unwrap();
        let value: Value = serde_json::from_str(&text).unwrap();
        let server = &value["mcpServers"]["berry"];
        assert_eq!(server["type"], "stdio");
        assert_eq!(server["args"][0], "mcp-bridge");
        assert_eq!(server["args"][1], "--cwd");
        assert_eq!(server["args"][2], "/work/here");
        assert_eq!(server["args"][3], "--session");
        assert_eq!(server["args"][4], "sess-plain");
        assert_eq!(server["env"]["BERRY_API_URL"], "https://hub.example");
        assert_eq!(server["env"]["BERRY_SESSION_ID"], "sess-plain");
        assert_eq!(server["env"]["BERRY_SESSION_TOKEN"], "t0k3n");
        assert_eq!(server["env"][TITLE_PER_TURN_ENV], "1");
        assert!(server["env"].get("BERRY_BOT_ID").is_none());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(config.path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        let path = config.path().to_path_buf();
        drop(config);
        assert!(!path.exists(), "the file goes with the turn");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
