//! Local session discovery and transcript readers for OpenCode and Cursor
//! (`HB-P3` / `RC-M9`, Berry 2.1 `2.1-W1-05`).
//!
//! - **OpenCode**: reads file-backed storage under
//!   `<root>/storage/session/<project>/<id>.json`,
//!   `<root>/storage/message/<session_id>/*.json`, and
//!   `<root>/storage/part/<message_id>/*.json`.
//! - **Cursor**: discovers chat stores under
//!   `<root>/acp-sessions/<uuid>/{store.db,meta.json}` (preferred) and
//!   `<root>/chats/<workspaceHash>/<uuid>/{store.db,meta.json}` so non-active
//!   Cursor sessions report accurate on-disk metadata and can be reopened.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use berry_protocol::{LocalAgentMessage, LocalAgentSession, RpcError};
use serde_json::Value;

const MAX_SESSIONS: usize = 400;
const TRANSCRIPT_MAX_MESSAGES: usize = 2_000;

fn mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn read_json(path: &Path) -> Option<Value> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn str_field<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(s) = value
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s);
        }
    }
    None
}

fn normalize_ts_ms(raw: i64) -> i64 {
    if raw > 0 && raw < 10_000_000_000 {
        raw * 1000
    } else {
        raw
    }
}

fn same_directory(wanted: &str, had: &str) -> bool {
    let a = Path::new(wanted);
    let b = Path::new(had);
    a == b || a.to_string_lossy().trim_end_matches('/') == b.to_string_lossy().trim_end_matches('/')
}

// ---------------------------------------------------------------------------
// OpenCode file-backed storage (`<root>/storage/{session,message,part}`)
// ---------------------------------------------------------------------------

fn opencode_session_files(root: &Path) -> Vec<PathBuf> {
    let sessions_dir = root.join("storage").join("session");
    let Ok(projects) = fs::read_dir(&sessions_dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for project in projects.flatten() {
        let path = project.path();
        if path.is_file() && path.extension().and_then(|e| e.to_str()) == Some("json") {
            out.push(path);
            continue;
        }
        if path.is_dir()
            && let Ok(entries) = fs::read_dir(&path)
        {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("json") {
                    out.push(p);
                }
            }
        }
    }
    out
}

fn describe_opencode_file(path: &Path) -> Option<LocalAgentSession> {
    let json = read_json(path)?;
    let id = str_field(&json, &["id", "sessionID"])
        .map(str::to_string)
        .or_else(|| {
            path.file_stem()
                .and_then(|s| s.to_str())
                .map(str::to_string)
        })?;
    let title = str_field(&json, &["title", "name"])
        .unwrap_or(&id)
        .to_string();
    let cwd = str_field(&json, &["directory", "cwd", "path"]).map(str::to_string);
    let modified_at = json
        .get("time")
        .and_then(|t| t.get("updated").or_else(|| t.get("created")))
        .and_then(Value::as_i64)
        .map(normalize_ts_ms)
        .filter(|ts| *ts > 0)
        .unwrap_or_else(|| mtime_ms(path));
    Some(LocalAgentSession {
        native_session_id: id,
        title,
        last_user_message: None,
        cwd,
        file: path.to_string_lossy().to_string(),
        modified_at,
        message_count: None,
    })
}

pub fn list_opencode(config: &Path, cwd: Option<&str>) -> Vec<LocalAgentSession> {
    let wanted = cwd.map(str::trim).filter(|c| !c.is_empty());
    let mut sessions: Vec<LocalAgentSession> = opencode_session_files(config)
        .iter()
        .filter_map(|p| describe_opencode_file(p))
        .filter(|s| match (wanted, s.cwd.as_deref()) {
            (Some(w), Some(h)) => same_directory(w, h),
            _ => true,
        })
        .collect();
    sessions.sort_by_key(|s| std::cmp::Reverse(s.modified_at));
    sessions.truncate(MAX_SESSIONS);
    sessions
}

fn read_opencode_parts_text(parts_root: &Path, message_id: &str) -> String {
    let dir = parts_root.join(message_id);
    let Ok(entries) = fs::read_dir(&dir) else {
        return String::new();
    };
    let mut parts: Vec<(i64, String, String)> = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() || p.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Some(v) = read_json(&p) {
            let ty = v.get("type").and_then(Value::as_str).unwrap_or("");
            if ty == "text"
                && let Some(text) = str_field(&v, &["text", "content"])
            {
                let at = v
                    .get("time")
                    .and_then(|t| t.get("start").or_else(|| t.get("created")))
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                let name = p
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_string();
                parts.push((at, name, text.to_string()));
            }
        }
    }
    parts.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    parts
        .into_iter()
        .map(|(_, _, t)| t)
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn read_opencode(
    config: &Path,
    id: &str,
) -> Result<(Option<LocalAgentSession>, Vec<LocalAgentMessage>), RpcError> {
    let session = opencode_session_files(config)
        .into_iter()
        .filter_map(|p| describe_opencode_file(&p))
        .find(|s| s.native_session_id == id)
        .ok_or_else(|| {
            RpcError::new(
                "local_not_found",
                format!("opencode has no session {id} on this machine"),
            )
        })?;

    let msg_dir = config.join("storage").join("message").join(id);
    let parts_root = config.join("storage").join("part");
    let mut rows: Vec<(i64, String, LocalAgentMessage)> = Vec::new();
    if let Ok(entries) = fs::read_dir(&msg_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() || p.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Some(v) = read_json(&p) else { continue };
            let role = match v.get("role").and_then(Value::as_str) {
                Some("user") => "user",
                Some("assistant") => "assistant",
                _ => continue,
            };
            let msg_id = str_field(&v, &["id"])
                .map(str::to_string)
                .or_else(|| p.file_stem().and_then(|s| s.to_str()).map(str::to_string))
                .unwrap_or_default();
            let at = v
                .get("time")
                .and_then(|t| t.get("created"))
                .and_then(Value::as_i64)
                .map(normalize_ts_ms)
                .unwrap_or_else(|| mtime_ms(&p));
            let text = read_opencode_parts_text(&parts_root, &msg_id);
            let text = if text.is_empty() {
                str_field(&v, &["text", "content"])
                    .unwrap_or("")
                    .to_string()
            } else {
                text
            };
            if text.is_empty() {
                continue;
            }
            rows.push((
                at,
                msg_id,
                LocalAgentMessage {
                    role: role.to_string(),
                    text,
                    at,
                },
            ));
        }
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let messages: Vec<LocalAgentMessage> = rows
        .into_iter()
        .rev()
        .take(TRANSCRIPT_MAX_MESSAGES)
        .map(|(_, _, m)| m)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    Ok((Some(session), messages))
}

// ---------------------------------------------------------------------------
// Cursor chat stores (`<root>/acp-sessions/<id>` and `<root>/chats/<wsh>/<id>`)
// ---------------------------------------------------------------------------

fn describe_cursor_dir(session_id: &str, dir: &Path) -> Option<LocalAgentSession> {
    let store_db = dir.join("store.db");
    let meta_path = dir.join("meta.json");
    if !store_db.is_file() && !meta_path.is_file() {
        return None;
    }
    let meta = read_json(&meta_path);
    let title = meta
        .as_ref()
        .and_then(|m| str_field(m, &["name", "title"]))
        .unwrap_or(session_id)
        .to_string();
    let cwd = meta
        .as_ref()
        .and_then(|m| str_field(m, &["workspacePath", "cwd", "path"]))
        .map(str::to_string);
    let file_ref = if store_db.is_file() {
        store_db
    } else {
        meta_path
    };
    let modified_at = meta
        .as_ref()
        .and_then(|m| {
            m.get("updatedAt")
                .or_else(|| m.get("createdAt"))
                .and_then(Value::as_i64)
        })
        .map(normalize_ts_ms)
        .filter(|ts| *ts > 0)
        .unwrap_or_else(|| mtime_ms(&file_ref));
    Some(LocalAgentSession {
        native_session_id: session_id.to_string(),
        title,
        last_user_message: None,
        cwd,
        file: file_ref.to_string_lossy().to_string(),
        modified_at,
        message_count: None,
    })
}

pub fn list_cursor(config: &Path, cwd: Option<&str>) -> Vec<LocalAgentSession> {
    let wanted = cwd.map(str::trim).filter(|c| !c.is_empty());
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    // 1. Prefer ACP chat stores (`<root>/acp-sessions/<uuid>/`).
    if let Ok(entries) = fs::read_dir(config.join("acp-sessions")) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let Some(id) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if let Some(session) = describe_cursor_dir(&id, &dir)
                && seen.insert(id)
            {
                out.push(session);
            }
        }
    }

    // 2. Legacy workspace-hashed chat stores (`<root>/chats/<wsh>/<uuid>/`).
    if let Ok(drawers) = fs::read_dir(config.join("chats")) {
        for drawer in drawers.flatten() {
            let drawer_path = drawer.path();
            if !drawer_path.is_dir() {
                continue;
            }
            if let Ok(entries) = fs::read_dir(&drawer_path) {
                for entry in entries.flatten() {
                    let dir = entry.path();
                    if !dir.is_dir() {
                        continue;
                    }
                    let Some(id) = entry.file_name().to_str().map(str::to_string) else {
                        continue;
                    };
                    if seen.contains(&id) {
                        continue;
                    }
                    if let Some(session) = describe_cursor_dir(&id, &dir)
                        && seen.insert(id)
                    {
                        out.push(session);
                    }
                }
            }
        }
    }

    out.retain(|s| match (wanted, s.cwd.as_deref()) {
        (Some(w), Some(h)) => same_directory(w, h),
        _ => true,
    });
    out.sort_by_key(|s| std::cmp::Reverse(s.modified_at));
    out.truncate(MAX_SESSIONS);
    out
}

pub fn read_cursor(
    config: &Path,
    id: &str,
) -> Result<(Option<LocalAgentSession>, Vec<LocalAgentMessage>), RpcError> {
    let session = list_cursor(config, None)
        .into_iter()
        .find(|s| s.native_session_id == id)
        .ok_or_else(|| {
            RpcError::new(
                "local_not_found",
                format!("cursor has no session {id} on this machine"),
            )
        })?;
    Ok((Some(session), Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "berry-agent-sessions-{tag}-{}",
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn opencode_lists_and_reads_file_storage_session_messages() {
        let root = temp_root("opencode");
        let sess_dir = root.join("storage/session/proj1");
        let msg_dir = root.join("storage/message/ses_oc_1");
        let part_dir = root.join("storage/part/msg_1");
        fs::create_dir_all(&sess_dir).unwrap();
        fs::create_dir_all(&msg_dir).unwrap();
        fs::create_dir_all(&part_dir).unwrap();
        fs::write(
            sess_dir.join("ses_oc_1.json"),
            r#"{"id":"ses_oc_1","title":"Fix build","directory":"/repo/a","time":{"updated":1700000000000}}"#,
        )
        .unwrap();
        fs::write(
            msg_dir.join("msg_1.json"),
            r#"{"id":"msg_1","role":"user","time":{"created":1700000000100}}"#,
        )
        .unwrap();
        fs::write(
            part_dir.join("prt_1.json"),
            r#"{"type":"text","text":"please fix the build","time":{"start":1700000000100}}"#,
        )
        .unwrap();

        let listed = list_opencode(&root, Some("/repo/a"));
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].native_session_id, "ses_oc_1");
        assert_eq!(listed[0].title, "Fix build");

        let (sess, msgs) = read_opencode(&root, "ses_oc_1").unwrap();
        assert_eq!(sess.unwrap().native_session_id, "ses_oc_1");
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].role, "user");
        assert_eq!(msgs[0].text, "please fix the build");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cursor_discovers_acp_and_legacy_chat_stores_with_acp_precedence() {
        let root = temp_root("cursor");
        let acp_dir = root.join("acp-sessions/cur-1");
        let legacy_dup = root.join("chats/abc123/cur-1");
        let legacy_only = root.join("chats/abc123/cur-2");
        fs::create_dir_all(&acp_dir).unwrap();
        fs::create_dir_all(&legacy_dup).unwrap();
        fs::create_dir_all(&legacy_only).unwrap();
        fs::write(acp_dir.join("store.db"), b"sqlite").unwrap();
        fs::write(
            acp_dir.join("meta.json"),
            r#"{"name":"ACP session","workspacePath":"/repo/x","updatedAt":1700000002000}"#,
        )
        .unwrap();
        fs::write(legacy_dup.join("store.db"), b"sqlite").unwrap();
        fs::write(legacy_only.join("store.db"), b"sqlite").unwrap();
        fs::write(
            legacy_only.join("meta.json"),
            r#"{"title":"Legacy chat","cwd":"/repo/x","updatedAt":1700000001000}"#,
        )
        .unwrap();

        let listed = list_cursor(&root, Some("/repo/x"));
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].native_session_id, "cur-1");
        assert_eq!(listed[0].title, "ACP session");
        assert_eq!(listed[1].native_session_id, "cur-2");
        assert_eq!(listed[1].title, "Legacy chat");

        let (found, _) = read_cursor(&root, "cur-2").unwrap();
        assert_eq!(found.unwrap().title, "Legacy chat");

        let _ = fs::remove_dir_all(&root);
    }
}
