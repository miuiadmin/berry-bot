//! How a bot's home chat is given its tools (G-05): the agent process of the
//! turn is started with the runner's own MCP bridge as a server. The bridge
//! is told of the hub and of the session's token through its environment,
//! which sits in a file only this user may read, gone when the turn is over.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use berry_protocol::BotLaunch;
use serde_json::{Map, Value, json};

/// The hub as its REST API is reached: the origin of the runner's WebSocket
/// URL. Set once when the runner starts.
static HUB_ORIGIN: OnceLock<String> = OnceLock::new();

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
    if !authority.is_empty() {
        let _ = HUB_ORIGIN.set(format!("{scheme}://{authority}"));
    }
}

/// The hub's origin, when the runner was told of it.
pub fn hub_url() -> Option<&'static str> {
    HUB_ORIGIN.get().map(String::as_str)
}

/// The server's name in Claude Code's MCP config, and so the first word of
/// its tools' ids.
pub const MCP_SERVER: &str = "berry";

/// The tools of a bot's home chat as the agent is allowed them without a
/// prompt: the agent runs unattended.
pub fn allowed_tools() -> Vec<String> {
    crate::bot_tools::tool_list()
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .map(|name| format!("mcp__{MCP_SERVER}__{name}"))
        .collect()
}

/// What the agent itself is told of itself, so a command it runs knows.
pub fn agent_env(bot: &BotLaunch, session_id: &str) -> [(String, String); 3] {
    [
        ("BERRY_SESSION_ID".to_string(), session_id.to_string()),
        ("BERRY_BOT_ID".to_string(), bot.id.clone()),
        ("BERRY_BOT_NAME".to_string(), bot.name.clone()),
    ]
}

/// The MCP config file of one turn: the bridge as a stdio server, with the
/// hub and the session's token in its environment. Gone when the turn is
/// over.
pub struct BotMcpConfig {
    path: PathBuf,
}

impl BotMcpConfig {
    /// Write it into `dir`, this user's own only. `None` (with nothing
    /// written) when the hub's address or this executable is unknown: the
    /// turn then runs without the bot's tools.
    pub fn write(
        dir: &Path,
        bot: &BotLaunch,
        session_id: &str,
        cwd: &Path,
        hub_url: &str,
    ) -> std::io::Result<Self> {
        let exe = std::env::current_exe()?;
        let mut env = Map::new();
        let agent_env = agent_env(bot, session_id);
        for (key, value) in &agent_env {
            env.insert(key.clone(), Value::String(value.clone()));
        }
        env.insert("BERRY_API_URL".to_string(), json!(hub_url));
        env.insert("BERRY_SESSION_TOKEN".to_string(), json!(bot.tool_token));
        let mut server = Map::new();
        server.insert("type".to_string(), json!("stdio"));
        server.insert("command".to_string(), json!(exe));
        server.insert(
            "args".to_string(),
            json!([
                "mcp-bridge",
                "--cwd",
                cwd,
                "--session",
                session_id,
                "--bot",
                bot.id
            ]),
        );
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
        let path = dir.join(format!("bot-mcp-{}-{nanos:x}.json", std::process::id()));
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

    /// The file's path, as `--mcp-config` names it.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for BotMcpConfig {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hub_is_the_origin_of_the_runner_s_url() {
        // Set once for the process: here only the first call counts.
        if hub_url().is_none() {
            set_hub_url("wss://hub.example/ws/v1/runner?token=x");
            assert_eq!(hub_url(), Some("https://hub.example"));
        }
    }

    #[test]
    fn a_config_names_the_bridge_with_the_hub_and_the_token_in_its_environment() {
        let dir = std::env::temp_dir().join(format!("berry-bot-mcp-test-{}", std::process::id()));
        let bot = BotLaunch {
            id: "bot-1".to_string(),
            name: "Robin".to_string(),
            tool_token: "t0k3n".to_string(),
        };
        let config = BotMcpConfig::write(
            &dir,
            &bot,
            "sess-home",
            Path::new("/srv/bots/robin"),
            "https://hub.example",
        )
        .unwrap();
        let text = std::fs::read_to_string(config.path()).unwrap();
        let value: Value = serde_json::from_str(&text).unwrap();
        let server = &value["mcpServers"]["berry"];
        assert_eq!(server["type"], "stdio");
        assert_eq!(server["args"][0], "mcp-bridge");
        assert_eq!(server["args"][2], "/srv/bots/robin");
        assert_eq!(server["env"]["BERRY_SESSION_TOKEN"], "t0k3n");
        assert_eq!(server["env"]["BERRY_API_URL"], "https://hub.example");
        assert_eq!(server["env"]["BERRY_BOT_NAME"], "Robin");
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
        assert_eq!(allowed_tools()[0], "mcp__berry__bot_item");
    }
}
