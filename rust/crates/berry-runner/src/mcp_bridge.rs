//! `berry-runner mcp-bridge`: a minimal stdio MCP server for ACP agents that
//! keep Berry Bot's extra tools off their own protocol (DSH).
//!
//! Only `skill_lookup` is served for now: old DSH launchers passed a Berry MCP
//! bridge whose main DSH-visible tool was loading a `$skill` by exact name.
//! The process speaks newline-delimited JSON-RPC (MCP stdio transport), exits
//! when stdin closes, and never logs to stdout.

use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::local;

/// Parse `mcp-bridge [--cwd <path>]` from argv.
fn bridge_cwd(args: &[String]) -> PathBuf {
    let mut cwd = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "--cwd" {
            cwd = iter.next().map(PathBuf::from);
            break;
        }
        if let Some(rest) = arg.strip_prefix("--cwd=") {
            cwd = Some(PathBuf::from(rest));
            break;
        }
    }
    cwd.filter(|path| !path.as_os_str().is_empty())
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."))
}

fn tool_list() -> Value {
    json!({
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
            }
        ]
    })
}

fn call_tool(name: &str, arguments: &Value, cwd: &Path) -> Value {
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

fn answer(id: Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

fn handle(message: &Value, cwd: &Path) -> Option<Value> {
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
        "tools/list" => Some(tool_list()),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let arguments = params.get("arguments").cloned().unwrap_or(json!({}));
            Some(call_tool(name, &arguments, cwd))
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
    let cwd = bridge_cwd(args);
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
        let Some(reply) = handle(&message, &cwd) else {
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

    #[test]
    fn initialize_echoes_the_client_protocol_and_lists_skill_lookup() {
        let init = handle(
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}),
            Path::new("."),
        )
        .unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
        assert!(init["result"]["capabilities"]["tools"].is_object());
        let list = handle(
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}),
            Path::new("."),
        )
        .unwrap();
        assert_eq!(list["result"]["tools"][0]["name"], "skill_lookup");
        assert!(handle(
            &json!({"jsonrpc":"2.0","method":"notifications/initialized","params":{}}),
            Path::new("."),
        )
        .is_none());
    }
}
