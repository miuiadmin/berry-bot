//! `berry-runner mcp-bridge`: a minimal stdio MCP server for the agents that
//! keep Berry Bot's extra tools off their own protocol.
//!
//! Serves `skill_lookup` (the main DSH-visible tool old launchers got from a
//! Berry MCP bridge), `display_image` (show a local image to the user; the
//! image travels back as an MCP image block → ACP content → hub file → old Web)
//! and — for an ordinary session of an agent without a title of its own
//! (Claude), started with the session's token in its environment —
//! `change_title` (`session_tools.rs`). Started with `--bot <id>` — as a
//! bot's home chat's agent is started (`bot_launch.rs`) — it also serves that
//! bot's tools (`bot_tools.rs`), which call the hub with the session's token.
//! The process speaks newline-delimited JSON-RPC (MCP stdio transport), exits
//! when stdin closes, and never logs to stdout.

use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::bot_tools::{self, BotBridge};
use crate::local;
use crate::session_tools::{self, SessionHub};

/// What the bridge was started with: its working directory, the bot's home
/// chat it serves, and — for an ordinary session — the hub and that session's
/// token.
pub(crate) struct Launch {
    cwd: PathBuf,
    bot: Option<BotBridge>,
    tools: Option<SessionHub>,
    title_per_turn: bool,
    title_tool: bool,
    agent: String,
}

impl Launch {
    /// The bridge's launch for a transport that builds it in process (the
    /// HTTP server Pi's extension registers), rather than from argv.
    pub(crate) fn new(
        cwd: PathBuf,
        bot: Option<BotBridge>,
        tools: Option<SessionHub>,
        title_per_turn: bool,
        title_tool: bool,
        agent: String,
    ) -> Self {
        Self {
            cwd,
            bot,
            tools,
            title_per_turn,
            title_tool,
            agent,
        }
    }
}

/// Parse `mcp-bridge [--cwd <path>] [--session <id>] [--bot <id>]` from argv.
fn launch(args: &[String]) -> Launch {
    let mut cwd = None;
    let mut bot = false;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "--cwd" {
            cwd = iter.next().map(PathBuf::from);
            continue;
        }
        if let Some(rest) = arg.strip_prefix("--cwd=") {
            cwd = Some(PathBuf::from(rest));
            continue;
        }
        if arg == "--bot" {
            bot = iter.next().is_some_and(|id| !id.trim().is_empty());
            continue;
        }
        if arg.starts_with("--bot=") {
            bot = arg.len() > "--bot=".len();
        }
    }
    let cwd = cwd
        .filter(|path| !path.as_os_str().is_empty())
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let bot = if bot {
        BotBridge::from_env(cwd.clone())
    } else {
        None
    };
    // A bot's home chat's title is the bot's name, the owner's to change;
    // the session's own tools are an ordinary session's.
    let tools = if bot.is_some() {
        None
    } else {
        SessionHub::from_env()
    };
    Launch {
        bot,
        tools,
        title_per_turn: session_tools::per_turn_from_env(),
        title_tool: session_tools::title_tool_from_env(),
        agent: std::env::var(session_tools::AGENT_ENV)
            .ok()
            .map(|a| a.trim().to_string())
            .filter(|a| !a.is_empty())
            .unwrap_or_else(|| "dsh".to_string()),
        cwd,
    }
}

fn tool_list(launch: &Launch) -> Value {
    let mut tools = vec![
        json!({
            "name": "skill_lookup",
            "title": "Look Up Skill",
            "description": "Load a Berry Bot skill by exact name. When a user message starts with $name, call this tool with that name before acting.",
            "annotations": berry_mcp::lookup_tool("skill_lookup").map(|s| s.annotations),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "Exact skill name shown by Berry Bot skill autocomplete"
                    }
                },
                "required": ["name"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "skill_list",
            "title": "List Skills",
            "description": "List available Berry Bot skills for the active agent flavor and working directory.",
            "annotations": berry_mcp::lookup_tool("skill_list").map(|s| s.annotations),
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        }),
        json!({
            "name": "display_image",
            "title": "Display Image",
            "description": "Display a local image file to the human user in Berry Bot. The file is shown to the user, not returned to the model for inspection. Use an absolute path (or a path relative to the session working directory).",
            "annotations": berry_mcp::lookup_tool("display_image").map(|s| s.annotations),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Filesystem path of the local image to display to the human user"
                    },
                    "title": {
                        "type": "string",
                        "description": "Optional display title or filename shown to the human user"
                    }
                },
                "required": ["path"],
                "additionalProperties": false
            }
        }),
    ];
    if launch.bot.is_some() {
        tools.extend(bot_tools::tool_list());
    }
    if launch.tools.is_some() {
        // change_title is Claude's (the agent that renames through a tool);
        // the others hand their own title up. The peer / self tools are served
        // to every session the hub gave its token.
        tools.extend(
            session_tools::tool_list(launch.title_per_turn)
                .into_iter()
                .filter(|tool| launch.title_tool || tool["name"] != session_tools::CHANGE_TITLE),
        );
    }
    json!({ "tools": tools })
}

fn call_tool(name: &str, arguments: &Value, cwd: &Path, agent: &str) -> Value {
    if name == "display_image" {
        return display_image(arguments, cwd);
    }
    if name == "skill_list" {
        let skills = local::skills(cwd, agent);
        if skills.is_empty() {
            return json!({
                "content": [{"type": "text", "text": "No Berry skills found for this flavor/directory."}]
            });
        }
        let mut lines = Vec::with_capacity(skills.len());
        for s in skills {
            match s.description.as_deref().filter(|d| !d.trim().is_empty()) {
                Some(desc) => lines.push(format!("- {}: {}", s.name, desc)),
                None => lines.push(format!("- {}", s.name)),
            }
        }
        return json!({
            "content": [{"type": "text", "text": lines.join("\n")}]
        });
    }
    if name != "skill_lookup" {
        return json!({
            "content": [{"type": "text", "text": format!("Unknown tool: {name}")}],
            "isError": true
        });
    }
    let wanted = arguments
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty() && name.chars().count() <= 128);
    let Some(wanted) = wanted else {
        return json!({
            "content": [{"type": "text", "text": "A skill name is required."}],
            "isError": true
        });
    };
    match local::lookup_skill(cwd, agent, wanted) {
        Some(skill) => {
            let mut text = format!("Skill: {}", skill.name);
            if let Some(description) = skill.description.as_deref().filter(|d| !d.is_empty()) {
                text.push_str(&format!("\nDescription: {description}"));
            }
            text.push_str("\n\n");
            text.push_str(skill.content.as_deref().unwrap_or(""));
            json!({
                "content": [{"type": "text", "text": text}],
                "isError": false
            })
        }
        None => json!({
            "content": [{"type": "text", "text": format!("Skill not found: {wanted}")}],
            "isError": true
        }),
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

fn fail(message: impl Into<String>) -> Value {
    json!({
        "content": [{"type": "text", "text": message.into()}],
        "isError": true
    })
}

pub(crate) fn display_image(arguments: &Value, cwd: &Path) -> Value {
    let raw_path = arguments
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|path| !path.is_empty() && path.chars().count() <= 4096);
    let Some(raw_path) = raw_path else {
        return fail("An image path is required.");
    };
    let candidate = if Path::new(raw_path).is_absolute() {
        PathBuf::from(raw_path)
    } else {
        cwd.join(raw_path)
    };
    let Ok(path) = std::fs::canonicalize(&candidate) else {
        return fail(format!(
            "Failed to display image: file not found: {raw_path}"
        ));
    };
    // P0 S-02 (A-02): prevent prompt-injected arbitrary file reads via
    // display_image. Reject sensitive paths (e.g. ~/.ssh, ~/.aws, /etc) and
    // require the canonical file to live inside the session cwd or system temp.
    if crate::sensitive_paths::is_credential_sensitive_resolved(&path) {
        return fail("Failed to display image: path is in a protected/sensitive location");
    }
    let Ok(metadata) = std::fs::metadata(&path) else {
        return fail(format!("Failed to display image: cannot read {raw_path}"));
    };
    if !metadata.is_file() {
        return fail("Failed to display image: not a regular file");
    }
    if metadata.len() == 0 || metadata.len() > MAX_DISPLAY_IMAGE_BYTES {
        return fail(format!(
            "Failed to display image: file must be between 1 byte and {} bytes",
            MAX_DISPLAY_IMAGE_BYTES
        ));
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return fail(format!("Failed to display image: cannot read {raw_path}"));
    };
    let Some(mime) = sniff_display_image_mime(&bytes) else {
        return fail("Failed to display image: unsupported image content");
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

fn answer(id: Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

pub(crate) async fn handle(message: &Value, launch: &Launch) -> Option<Value> {
    let method = message.get("method")?.as_str()?;
    // Notifications have no id and get no answer.
    let id = message.get("id").cloned();
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => {
            let version = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .filter(|version| !version.is_empty())
                .unwrap_or("2024-11-05");
            Some(json!({
                "protocolVersion": version,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "berry-bot", "version": env!("CARGO_PKG_VERSION")}
            }))
        }
        "ping" => Some(json!({})),
        "tools/list" => Some(tool_list(launch)),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let arguments = params.get("arguments").cloned().unwrap_or(json!({}));
            Some(match (&launch.bot, &launch.tools, name) {
                // A bot's home chat: the bot's tools reach the hub with the
                // bot's token (its peer tools included).
                (Some(bridge), _, name) if bot_tools::is_bot_tool(name) => {
                    bot_tools::call(bridge, name, &arguments).await
                }
                // An ordinary session the hub gave its token: its own tools.
                // Checked before the bot-only refusal below — the peer tool
                // names (list_peers, ping_peer, ...) are shared with the bot's,
                // and here they are the session's, served with its token.
                (None, Some(hub), name) if session_tools::is_session_tool(name) => {
                    session_tools::call_with_cwd(hub, name, &arguments, &launch.cwd).await
                }
                (None, _, name) if bot_tools::is_bot_tool(name) => fail(format!(
                    "Unknown tool: {name} (the bot's tools are served only to a bot's home chat)"
                )),
                (_, _, name) if session_tools::is_session_tool(name) => fail(format!(
                    "Unknown tool: {name} (served only to a session the hub gave its tools)"
                )),
                _ => call_tool(name, &arguments, &launch.cwd, &launch.agent),
            })
        }
        "resources/list" => Some(json!({"resources": []})),
        "prompts/list" => Some(json!({"prompts": []})),
        _ => None,
    };
    let id = id?;
    Some(match result {
        Some(result) => answer(id, result),
        None => error(id, -32601, &format!("method not supported: {method}")),
    })
}

/// Serve MCP over stdin/stdout until the client closes stdin.
pub async fn run(args: &[String]) -> io::Result<()> {
    let launch = launch(args);
    let mut reader = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();
    while let Some(line) = reader.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(reply) = handle(&message, &launch).await else {
            continue;
        };
        let mut text = serde_json::to_string(&reply).unwrap_or_else(|_| "{}".to_string());
        text.push('\n');
        stdout.write_all(text.as_bytes()).await?;
        stdout.flush().await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain() -> Launch {
        Launch {
            cwd: PathBuf::from("."),
            bot: None,
            tools: None,
            title_per_turn: false,
            title_tool: true,
            agent: "claude".to_string(),
        }
    }

    fn with_tools(per_turn: bool) -> Launch {
        Launch {
            tools: Some(SessionHub::new("https://hub.example", "t0k3n", "sess-1")),
            title_per_turn: per_turn,
            ..plain()
        }
    }

    #[test]
    fn skill_lookup_searches_the_launch_agent_s_roots_not_a_hardcoded_flavor() {
        // A Claude project skill: the bridge must search the launch agent's
        // roots (.claude/skills), not one hardcoded flavor (.dsh/skills).
        let dir = std::env::temp_dir().join(format!("berry-skill-flavor-{}", std::process::id()));
        let skill_dir = dir.join(".claude").join("skills").join("flavor-probe");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), "probe body").unwrap();
        let found = call_tool(
            "skill_lookup",
            &json!({"name": "flavor-probe"}),
            &dir,
            "claude",
        );
        assert_eq!(found["isError"], false, "{found}");
        assert!(
            found["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("probe body")
        );
        let miss = call_tool(
            "skill_lookup",
            &json!({"name": "flavor-probe"}),
            &dir,
            "dsh",
        );
        assert_eq!(
            miss["isError"], true,
            "dsh roots must not see a Claude-only skill: {miss}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn initialize_echoes_the_client_protocol_and_lists_skill_lookup() {
        let init = handle(
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}),
            &plain(),
        )
        .await
        .unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
        assert!(init["result"]["capabilities"]["tools"].is_object());
        let list = handle(
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}),
            &plain(),
        )
        .await
        .unwrap();
        assert_eq!(list["result"]["tools"][0]["name"], "skill_lookup");
        assert_eq!(list["result"]["tools"][1]["name"], "skill_list");
        assert_eq!(list["result"]["tools"][2]["name"], "display_image");
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 3);
        assert!(
            handle(
                &json!({"jsonrpc":"2.0","method":"notifications/initialized","params":{}}),
                &plain(),
            )
            .await
            .is_none()
        );
    }

    #[tokio::test]
    async fn a_session_the_hub_gave_its_tools_is_listed_change_title_under_the_hub_s_rule() {
        let list = handle(
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}),
            &with_tools(true),
        )
        .await
        .unwrap();
        let tools = list["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 14);
        assert_eq!(tools[3]["name"], "change_title");
        assert_eq!(
            tools[3]["description"],
            session_tools::CHANGE_TITLE_DESCRIPTION_PER_TURN
        );
        // The peer & file relay tools (P2 / P10) ride the same session token.
        assert_eq!(tools[4]["name"], "list_peers");
        assert_eq!(tools[5]["name"], "inspect_peer");
        assert_eq!(tools[6]["name"], "ping_peer");
        assert_eq!(tools[7]["name"], "session_job");
        assert_eq!(tools[8]["name"], "notify");
        assert_eq!(tools[9]["name"], "spawn_peer");
        assert_eq!(tools[10]["name"], "send_file");
        assert_eq!(tools[11]["name"], "file_put");
        assert_eq!(tools[12]["name"], "file_get");
        assert_eq!(tools[13]["name"], "file_ls");
        let stock = handle(
            &json!({"jsonrpc":"2.0","id":3,"method":"tools/list","params":{}}),
            &with_tools(false),
        )
        .await
        .unwrap();
        assert_eq!(
            stock["result"]["tools"][3]["description"],
            session_tools::CHANGE_TITLE_DESCRIPTION
        );
    }

    #[tokio::test]
    async fn the_bot_tools_are_served_only_to_a_bot_s_home_chat() {
        let call = handle(
            &json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"bot_item","arguments":{"action":"list"}}}),
            &plain(),
        )
        .await
        .unwrap();
        assert_eq!(call["result"]["isError"], true);
        assert!(
            call["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("only to a bot's home chat")
        );
    }

    #[tokio::test]
    async fn a_session_s_peer_tools_are_the_session_s_not_the_bot_s() {
        // list_peers / ping_peer / ... are names the bot's tools also use. An
        // ordinary session the hub gave its token must reach the SESSION peer
        // routes, not be refused as "a bot's home chat". The hub here is a
        // stand-in origin, so the call fails on the network — but it must fail
        // as a session tool, not the bot refusal.
        for name in ["list_peers", "inspect_peer", "ping_peer", "spawn_peer"] {
            let call = handle(
                &json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":name,"arguments":{"sessionId":"s2","message":"hi"}}}),
                &with_tools(true),
            )
            .await
            .unwrap();
            let text = call["result"]["content"][0]["text"].as_str().unwrap();
            assert!(
                !text.contains("bot's home chat"),
                "{name} was refused as a bot tool: {text}"
            );
        }
    }

    #[tokio::test]
    async fn change_title_is_served_only_to_a_session_the_hub_gave_its_tools() {
        let call = handle(
            &json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"change_title","arguments":{"title":"A title"}}}),
            &plain(),
        )
        .await
        .unwrap();
        assert_eq!(call["result"]["isError"], true);
        assert!(
            call["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("served only to a session the hub gave its tools")
        );
        // With the tools and no title, nothing reaches the hub.
        let blank = handle(
            &json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"change_title","arguments":{"title":"  "}}}),
            &with_tools(true),
        )
        .await
        .unwrap();
        assert_eq!(blank["result"]["isError"], true);
        assert_eq!(
            blank["result"]["content"][0]["text"],
            "Title must not be empty"
        );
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
}
