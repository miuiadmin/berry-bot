//! Stateless Codex app-server JSON-RPC field, text, reasoning, command,
//! and error extraction helpers (extracted from `codex.rs` under Berry 2.0 Wave 3).

use serde_json::Value;

pub(crate) fn str_at<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

pub(crate) fn non_empty_str<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    str_at(v, key).filter(|s| !s.is_empty())
}

pub(crate) fn get_str(v: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|k| non_empty_str(v, k).map(String::from))
}

pub(crate) fn get_i64(v: &Value, keys: &[&str]) -> Option<i64> {
    for key in keys {
        if let Some(x) = v.get(*key)
            && !x.is_null()
        {
            if let Some(n) = x.as_i64() {
                return Some(n);
            }
            if let Some(f) = x.as_f64()
                && f.is_finite()
            {
                return Some(f as i64);
            }
        }
    }
    None
}

pub(crate) fn get_bool(v: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter()
        .find_map(|k| v.get(*k).and_then(|x| x.as_bool()))
}

pub(crate) fn object_at<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    keys.iter()
        .find_map(|k| v.get(*k).filter(|x| x.is_object()))
}

pub(crate) fn extract_item_id(params: &Value) -> Option<String> {
    get_str(params, &["itemId", "item_id", "id"]).or_else(|| {
        params
            .get("item")
            .filter(|v| v.is_object())
            .and_then(|item| get_str(item, &["id", "itemId", "item_id"]))
    })
}

pub(crate) fn extract_turn_id(params: &Value) -> Option<String> {
    get_str(params, &["turnId", "turn_id"]).or_else(|| {
        params
            .get("turn")
            .filter(|v| v.is_object())
            .and_then(|turn| get_str(turn, &["id", "turnId", "turn_id"]))
    })
}

pub(crate) fn turn_id_from_start_result(result: &Value) -> Option<String> {
    result
        .get("turn")
        .and_then(|t| get_str(t, &["id", "turnId", "turn_id"]))
        .or_else(|| get_str(result, &["turnId", "turn_id"]))
}

pub(crate) fn extract_thread_id(params: &Value) -> Option<String> {
    get_str(params, &["threadId", "thread_id"]).or_else(|| {
        params
            .get("thread")
            .filter(|v| v.is_object())
            .and_then(|thread| get_str(thread, &["id", "threadId", "thread_id"]))
    })
}

/// Record thread/turn scope carried by a notification.

pub(crate) fn normalize_item_type(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
        .flat_map(|c| c.to_lowercase())
        .collect()
}

pub(crate) fn extract_text_from_content(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Array(entries) => {
            let mut chunks = String::new();
            for entry in entries {
                if let Some(text) = get_str(entry, &["text", "message", "content"])
                    && !text.is_empty()
                {
                    chunks.push_str(&text);
                }
            }
            if chunks.is_empty() {
                None
            } else {
                Some(chunks)
            }
        }
        _ => None,
    }
}

pub(crate) fn extract_item_text(item: &Value) -> Option<String> {
    get_str(item, &["text", "message"])
        .or_else(|| item.get("content").and_then(extract_text_from_content))
}

pub(crate) fn join_reasoning_blocks(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::Array(entries) => {
            let chunks: Vec<String> = entries
                .iter()
                .filter_map(|e| {
                    e.as_str()
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .or_else(|| get_str(e, &["text", "message"]))
                })
                .collect();
            if chunks.is_empty() {
                None
            } else {
                Some(chunks.join("\n"))
            }
        }
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

pub(crate) fn extract_reasoning_text(item: &Value) -> Option<String> {
    if let Some(direct) = extract_item_text(item) {
        return Some(direct);
    }
    // v2 `reasoning` items carry `summary: string[]` and `content: string[]`.
    join_reasoning_blocks(item.get("summary"))
        .or_else(|| join_reasoning_blocks(item.get("content")))
        .or_else(|| {
            join_reasoning_blocks(item.get("summary_text").or_else(|| item.get("summaryText")))
        })
}

pub(crate) fn extract_command(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Array(parts) => {
            let joined: Vec<&str> = parts.iter().filter_map(|p| p.as_str()).collect();
            if joined.is_empty() {
                None
            } else {
                Some(joined.join(" "))
            }
        }
        _ => None,
    }
}

pub(crate) fn extract_command_field(item: &Value) -> Option<String> {
    item.get("command")
        .or_else(|| item.get("cmd"))
        .or_else(|| item.get("args"))
        .and_then(extract_command)
}

pub(crate) fn extract_error_text(value: Option<&Value>) -> Option<String> {
    let value = value?;
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Object(_) => get_str(value, &["message", "reason", "error"])
            .or_else(|| serde_json::to_string(value).ok()),
        Value::Null => None,
        other => Some(other.to_string()),
    }
}

pub(crate) fn codex_error_info(params: &Value, error_obj: Option<&Value>) -> Option<String> {
    let value = params
        .get("codexErrorInfo")
        .or_else(|| params.get("codex_error_info"))
        .or_else(|| {
            error_obj.and_then(|e| {
                e.get("codexErrorInfo")
                    .or_else(|| e.get("codex_error_info"))
            })
        })?;
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        // Externally-tagged enum variants (`{ httpConnectionFailed: {...} }`)
        // carry no `type`/`kind` field: the variant name is the only key.
        Value::Object(map) => get_str(value, &["type", "kind"]).or_else(|| {
            map.keys()
                .find(|key| !matches!(key.as_str(), "httpStatusCode" | "http_status_code"))
                .cloned()
        }),
        _ => None,
    }
}

pub(crate) fn codex_error_raw_info<'a>(
    params: &'a Value,
    error_obj: Option<&'a Value>,
) -> Option<&'a Value> {
    params
        .get("codexErrorInfo")
        .or_else(|| params.get("codex_error_info"))
        .or_else(|| {
            error_obj.and_then(|e| {
                e.get("codexErrorInfo")
                    .or_else(|| e.get("codex_error_info"))
            })
        })
}

pub(crate) fn codex_error_http_status(info: Option<&Value>) -> Option<i64> {
    let info = info?;
    match info {
        Value::Object(map) => map.values().find_map(|inner| {
            inner
                .get("httpStatusCode")
                .or_else(|| inner.get("http_status_code"))
                .and_then(Value::as_i64)
                .or_else(|| inner.as_i64())
        }),
        _ => None,
    }
}

pub(crate) fn sanitize_stream_suffix(item_id: &str) -> String {
    item_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect()
}
