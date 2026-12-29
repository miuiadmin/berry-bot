//! Stateless ACP tool-name, content, location, and image normalization
//! helpers (extracted from `acp.rs` under Berry 2.0 Wave 3).

use berry_protocol::ToolKind;
use serde_json::{Value, json};

pub(crate) fn content_text(content: Option<&Value>) -> Option<String> {
    match content? {
        Value::String(s) => Some(s.clone()),
        Value::Object(o) => o.get("text").and_then(|v| v.as_str()).map(String::from),
        _ => None,
    }
}

/// Normalize the inline image blocks of an ACP content value into the
/// standard shape the hub keeps as session files:
/// `{type:'image', source:{type:'base64', data, media_type}}`. DSH embeds
/// them as `{type:'content', content:{type:'image', data}}` (or a bare
/// `{type:'image', data}`) inside tool-result content arrays. Other blocks
/// are left as they are. Returns whether any image block was found.
/// Unwrap ACP/DSH `{type:"content", content:{...}}` blocks into standard
/// `{type:"text"|"image"|...}` blocks, then normalize images. This keeps
/// every downstream text/JSON extractor (goal, workflow, subagent) working on
/// one block shape.
pub(crate) fn parse_acp_locations(
    value: Option<&Value>,
) -> Option<Vec<berry_protocol::ToolLocation>> {
    let items = value?.as_array()?;
    let locations: Vec<berry_protocol::ToolLocation> = items
        .iter()
        .filter_map(|item| {
            let path = item
                .get("path")
                .or_else(|| item.get("file"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|path| !path.is_empty())?;
            Some(berry_protocol::ToolLocation {
                path: path.to_string(),
                line: item.get("line").and_then(Value::as_i64),
                column: item.get("column").and_then(Value::as_i64),
            })
        })
        .collect();
    (!locations.is_empty()).then_some(locations)
}

pub(crate) fn normalize_acp_content(content: &mut Value) -> bool {
    let mut changed = false;
    fn unwrap_blocks(value: &mut Value, changed: &mut bool) {
        if let Value::Array(blocks) = value {
            for block in blocks.iter_mut() {
                let unwrap = block.as_object().and_then(|obj| {
                    (obj.get("type").and_then(Value::as_str) == Some("content"))
                        .then(|| obj.get("content").cloned())
                        .flatten()
                });
                if let Some(inner) = unwrap {
                    *block = inner;
                    *changed = true;
                }
                if let Some(nested) = block.get_mut("content") {
                    unwrap_blocks(nested, changed);
                }
            }
        }
    }
    unwrap_blocks(content, &mut changed);
    if normalize_content_images(content) {
        changed = true;
    }
    changed
}

/// Map a canonical/native tool name to a `ToolKind` when the ACP `kind` field
/// does not carry useful information (DSH sends `kind: "other"` for every
/// tool).
pub(crate) fn map_tool_name_kind(name: &str) -> ToolKind {
    let lower = name.to_ascii_lowercase();
    let bare = lower.strip_prefix("functions.").unwrap_or(&lower);
    if bare.starts_with("mcp__") || rare_prefix_mcp(bare) {
        return ToolKind::Mcp;
    }
    match bare {
        "read" | "read_file" | "view_file" | "view_image" | "read_image" | "notebookread" => {
            ToolKind::Read
        }
        "write" | "write_file" | "create_file" | "new_file" => ToolKind::Write,
        "edit" | "edit_file" | "apply_patch" | "patch" | "str_replace" | "str_replace_editor"
        | "multi_edit" | "multiedit" | "notebookedit" | "delete_file" | "remove_file" => {
            ToolKind::Edit
        }
        "delete" | "remove" | "rm" => ToolKind::Delete,
        "move" | "rename" | "move_file" => ToolKind::Move,
        "bash" | "shell" | "sh" | "zsh" | "powershell" | "pwsh" | "bashoutput" | "killbash"
        | "killshell" | "kill_shell" | "kill_command" | "run_command" | "command" | "exec"
        | "exec_command" | "pty_send" | "pty_send_keys" | "background_shell" => ToolKind::Execute,
        "grep" | "glob" | "ls" | "list_dir" | "list_files" | "find" | "find_files" | "search"
        | "search_files" | "ripgrep" | "fd" => ToolKind::Search,
        "webfetch" | "web_fetch" | "websearch" | "web_search" | "fetch" | "fetch_url" | "http" => {
            ToolKind::Fetch
        }
        "task" | "agent" | "subagent" | "subagent_fork" | "invoke_subagent" | "run_subagent"
        | "spawn_agent" | "cursor/task" => ToolKind::Subagent,
        "exitplanmode" | "exit_plan_mode" | "enter_plan_mode" | "plan_mode" | "set_mode" => {
            ToolKind::SwitchMode
        }
        "ask_user_question" | "ask_question" | "user_question" | "askuserquestion" => {
            ToolKind::Question
        }
        "create_goal" | "get_goal" | "update_goal" | "todo_write" | "todowrite" | "todoread"
        | "job_output" | "job_list" | "job_kill" | "workflow" => ToolKind::Other,
        other if other.starts_with("mcp.") || other.starts_with("mcp_") => ToolKind::Mcp,
        _ => ToolKind::Other,
    }
}

pub(crate) fn rare_prefix_mcp(bare: &str) -> bool {
    bare.contains("__")
}

pub(crate) fn normalize_content_images(content: &mut Value) -> bool {
    let mut found = false;
    if let Value::Array(blocks) = content {
        for block in blocks.iter_mut() {
            let inner = if block.get("type").and_then(Value::as_str) == Some("content")
                && block
                    .get("content")
                    .is_some_and(|c| c.get("type").and_then(Value::as_str) == Some("image"))
            {
                block.get("content").cloned()
            } else if block.get("type").and_then(Value::as_str) == Some("image") {
                Some(block.clone())
            } else {
                None
            };
            let Some(inner) = inner else { continue };
            let Some(data) = inner
                .get("data")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|data| !data.is_empty())
            else {
                continue;
            };
            // Keep the runner.event payload within the hub's inline-image
            // limit (8 MiB): a larger base64 image becomes a text note.
            if data.len() > 6 * 1024 * 1024 {
                *block = json!({"type": "text", "text": "[image omitted: too large]"});
                found = true;
                continue;
            }
            if inner.get("source").is_some() {
                // Already in the standard shape.
                if let Some(content_obj) = block.get("content") {
                    *block = content_obj.clone();
                }
                found = true;
                continue;
            }
            let mut source = serde_json::Map::new();
            source.insert("type".into(), json!("base64"));
            source.insert("data".into(), json!(data));
            if let Some(mime) = inner
                .get("mimeType")
                .or_else(|| inner.get("mime_type"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|mime| mime.starts_with("image/"))
            {
                source.insert("media_type".into(), json!(mime));
            }
            *block = json!({
                "type": "image",
                "source": Value::Object(source),
            });
            found = true;
        }
    }
    found
}

pub(crate) fn is_bare_tool_identifier(text: &str) -> bool {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() || first == '_' => {}
        _ => return false,
    }
    text.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Derive the semantic tool name the way the legacy ACP handler does:
/// explicit `name`, rawInput `name` / `tool`, else the title (stripping a
/// `": <preview>"` suffix from a bare tool identifier).
pub(crate) fn acp_semantic_tool_name(update: &Value, title: Option<&str>) -> String {
    if let Some(name) = update
        .get("name")
        .or_else(|| update.get("nativeName"))
        .or_else(|| update.get("native_name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return name.to_string();
    }
    if let Some(input) = update.get("rawInput").and_then(Value::as_object)
        && let Some(name) = input
            .get("name")
            .or_else(|| input.get("tool"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        return name.to_string();
    }
    let title = title.unwrap_or_default().trim();
    if let Some((prefix, _)) = title.split_once(": ")
        && is_bare_tool_identifier(prefix)
    {
        return prefix.to_string();
    }
    title.to_string()
}

/// Find a known tool identifier inside a free-text ACP title (agy titles look
/// like `"Run invoke_subagent"` / `"Run workflow"`).
pub(crate) fn acp_title_tool_candidate(title: &str) -> Option<&'static str> {
    let lower = title.to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| {
            !(c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '/' || c == '-')
        })
        .filter(|token| !token.is_empty())
        .collect();
    for token in tokens {
        let bare = token.strip_prefix("functions.").unwrap_or(token);
        if crate::goal::is_goal_tool_name(bare) {
            return match bare {
                "create_goal" => Some("create_goal"),
                "get_goal" => Some("get_goal"),
                "update_goal" => Some("update_goal"),
                _ => None,
            };
        }
        match bare {
            "workflow" => return Some("workflow"),
            "task" | "agent" | "subagent" | "invoke_subagent" | "spawn_agent" | "run_subagent"
            | "cursor/task" => return Some("invoke_subagent"),
            _ => {}
        }
    }
    None
}

pub(crate) fn acp_canonical_tool(semantic: &str, title: Option<&str>) -> String {
    if crate::goal::is_goal_tool_name(semantic)
        || crate::workflow::is_workflow_tool_name(semantic)
        || crate::subagent::is_subagent_tool_name(semantic)
    {
        return semantic.to_string();
    }
    if let Some(title) = title
        && let Some(found) = acp_title_tool_candidate(title)
    {
        return found.to_string();
    }
    semantic.to_string()
}

pub(crate) fn acp_output_text(output: &Value) -> Option<String> {
    match output {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Array(blocks) => {
            let parts: Vec<&str> = blocks
                .iter()
                .filter_map(Value::as_object)
                .filter_map(|block| {
                    let kind = block.get("type").and_then(Value::as_str);
                    if kind == Some("text") {
                        block.get("text").and_then(Value::as_str)
                    } else if kind == Some("content") {
                        block
                            .get("content")
                            .and_then(|c| c.get("text"))
                            .and_then(Value::as_str)
                    } else {
                        None
                    }
                })
                .collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join("\n"))
            }
        }
        Value::Null => None,
        other => other.get("text").and_then(Value::as_str).map(String::from),
    }
}
