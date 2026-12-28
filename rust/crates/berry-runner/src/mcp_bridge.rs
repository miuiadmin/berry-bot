//! `berry-runner mcp-bridge`: a minimal stdio MCP server for ACP agents that
//! keep Berry Bot's extra tools off their own protocol (DSH).
//!
//! Serves `skill_lookup` (the main DSH-visible tool old launchers got from a
//! Berry MCP bridge) and `display_image` (show a local image to the user; the
//! image travels back as an MCP image block → ACP content → hub file → old Web).
//! Started with `--bot <id>` — as a bot's home chat's agent is started
//! (`bot_launch.rs`) — it also serves that bot's tools (`bot_tools.rs`), which
//! call the hub with the session's token. The process speaks newline-delimited
//! JSON-RPC (MCP stdio transport), exits when stdin closes, and never logs to
//! stdout.

use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::bot_tools::{self, BotBridge};
use crate::local;

/// What the bridge was started with: its working directory, and whether it
/// serves a bot's home chat.
struct Launch {
    cwd: PathBuf,
    bot: Option<BotBridge>,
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
    Launch {
        bot: if bot {
            BotBridge::from_env(cwd.clone())
        } else {
            None
        },
        cwd,
    }
}

fn tool_list(bot: bool) -> Value {
    let mut list = json!({
        "tools": [
            {
                "name": "skill_lookup",
                "title": "Look Up Skill",
                "description": "Load a Berry Bot skill by exact name. When a user message starts with $name, call this tool with that name before acting.",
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
            },
            {
                "name": "display_image",
                "title": "Display Image",
                "description": "Display a local image file to the human user in Berry Bot. The file is shown to the user, not returned to the model for inspection. Use an absolute path (or a path relative to the session working directory).",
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
            }
        ]
    });
    if bot && let Some(tools) = list["tools"].as_array_mut() {
        tools.extend(bot_tools::tool_list());
    }
    list
}

fn call_tool(name: &str, arguments: &Value, cwd: &Path) -> Value {
    if name == "display_image" {
        return display_image(arguments, cwd);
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
    match local::lookup_skill(cwd, "dsh", wanted) {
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

fn display_image(arguments: &Value, cwd: &Path) -> Value {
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

async fn handle(message: &Value, launch: &Launch) -> Option<Value> {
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
        "tools/list" => Some(tool_list(launch.bot.is_some())),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let arguments = params.get("arguments").cloned().unwrap_or(json!({}));
            Some(match (&launch.bot, bot_tools::is_bot_tool(name)) {
                // The bot's tools reach the hub; they take as long as a call.
                (Some(bridge), true) => bot_tools::call(bridge, name, &arguments).await,
                (None, true) => fail(format!(
                    "Unknown tool: {name} (the bot's tools are served only to a bot's home chat)"
                )),
                _ => call_tool(name, &arguments, &launch.cwd),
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
        }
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
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 2);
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
}
