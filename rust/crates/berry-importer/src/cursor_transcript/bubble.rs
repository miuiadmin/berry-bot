use super::*;

// ---------------------------------------------------------------------------
// Legacy chat store (`~/.cursor/chats/.../store.db`, `acp-sessions/...`)
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
pub(super) struct LegacyMeta {
    name: Option<String>,
    last_used_model: Option<String>,
    latest_root_blob_id: Option<String>,
    created_at: Option<i64>,
}

#[derive(Debug, Default)]
pub(super) struct SidecarMeta {
    cwd: Option<String>,
    title: Option<String>,
    model: Option<String>,
    created_at: Option<i64>,
    updated_at: Option<i64>,
}

pub(super) fn string_field(object: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(text) = object.get(*key).and_then(Value::as_str).and_then(non_empty) {
            return Some(text.trim().to_string());
        }
    }
    None
}

pub(super) fn number_field(object: &Map<String, Value>, keys: &[&str]) -> Option<i64> {
    for key in keys {
        if let Some(value) = object.get(*key)
            && let Some(ts) = parse_cursor_timestamp(value)
        {
            return Some(ts);
        }
    }
    None
}

/// Decode a Cursor chat-store `meta` value: raw JSON text or hex-encoded
/// UTF-8 JSON (mirrors TS `decodeMetaValue`).
pub fn decode_meta_value(value: &str) -> Option<Map<String, Value>> {
    let trimmed = value.trim();
    if trimmed.starts_with('{')
        && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed)
    {
        return Some(map);
    }
    if !trimmed.is_empty()
        && trimmed.len().is_multiple_of(2)
        && trimmed.bytes().all(|byte| byte.is_ascii_hexdigit())
        && let Ok(bytes) = hex::decode(trimmed)
        && let Ok(text) = String::from_utf8(bytes)
    {
        let text = text.trim();
        if text.starts_with('{')
            && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text)
        {
            return Some(map);
        }
    }
    None
}

pub(super) fn read_sidecar_meta(path: Option<&Path>) -> Option<SidecarMeta> {
    let path = path?;
    let raw = std::fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let object = value.as_object()?;
    Some(SidecarMeta {
        cwd: string_field(object, &["cwd", "workspacePath", "path"])
            .and_then(|text| uri_to_path(&text)),
        title: string_field(object, &["title", "name"]),
        model: string_field(object, &["model", "lastUsedModel", "modelName"]),
        created_at: number_field(object, &["createdAtMs", "createdAt", "created_at_ms"]),
        updated_at: number_field(object, &["updatedAtMs", "updatedAt", "updated_at_ms"]),
    })
}

pub(super) fn parse_legacy_meta(map: &Map<String, Value>) -> LegacyMeta {
    LegacyMeta {
        name: string_field(map, &["name", "title"]),
        last_used_model: string_field(map, &["lastUsedModel", "model"]),
        latest_root_blob_id: string_field(map, &["latestRootBlobId"]),
        created_at: number_field(map, &["createdAt", "createdAtMs", "updatedAt"]),
    }
}

pub(super) fn open_sqlite_read_only(path: &Path, busy_ms: u64) -> Option<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags).ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(busy_ms));
    Some(conn)
}

pub(super) fn table_exists(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [table],
        |_| Ok(()),
    )
    .is_ok()
}

pub(super) fn row_value_to_string(row: &rusqlite::Row<'_>, idx: usize) -> Option<String> {
    match row.get_ref(idx).ok()? {
        rusqlite::types::ValueRef::Text(bytes) | rusqlite::types::ValueRef::Blob(bytes) => {
            Some(String::from_utf8_lossy(bytes).into_owned())
        }
        rusqlite::types::ValueRef::Integer(value) => Some(value.to_string()),
        rusqlite::types::ValueRef::Real(value) => Some(value.to_string()),
        rusqlite::types::ValueRef::Null => None,
    }
}

pub(super) fn row_value_to_bytes(row: &rusqlite::Row<'_>, idx: usize) -> Option<Vec<u8>> {
    match row.get_ref(idx).ok()? {
        rusqlite::types::ValueRef::Text(bytes) | rusqlite::types::ValueRef::Blob(bytes) => {
            Some(bytes.to_vec())
        }
        rusqlite::types::ValueRef::Integer(value) => Some(value.to_string().into_bytes()),
        rusqlite::types::ValueRef::Real(value) => Some(value.to_string().into_bytes()),
        rusqlite::types::ValueRef::Null => None,
    }
}

pub(super) fn lookup_blob<'a>(blobs: &'a HashMap<String, Vec<u8>>, id: &str) -> Option<&'a [u8]> {
    if let Some(data) = blobs.get(id) {
        return Some(data.as_slice());
    }
    let lower = id.to_ascii_lowercase();
    if let Some(data) = blobs.get(&lower) {
        return Some(data.as_slice());
    }
    blobs
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(&lower))
        .map(|(_, data)| data.as_slice())
}

pub(super) struct RawChatStore {
    meta: Option<LegacyMeta>,
    meta_decoded: bool,
    meta_present: bool,
    blobs: HashMap<String, Vec<u8>>,
}

pub(super) fn read_chat_store(path: &Path) -> Result<RawChatStore, String> {
    let conn = open_sqlite_read_only(path, 2_000).ok_or_else(|| {
        format!(
            "cannot open cursor chat store {} read-only (busy or unreadable)",
            path.display()
        )
    })?;
    if !table_exists(&conn, "blobs") {
        return Err(format!(
            "cursor chat store {} has no blobs table",
            path.display()
        ));
    }

    let mut meta_present = false;
    let mut meta_decoded = false;
    let mut meta: Option<LegacyMeta> = None;
    if table_exists(&conn, "meta")
        && let Ok(mut stmt) = conn.prepare("SELECT value FROM meta LIMIT 1")
        && let Ok(mut rows) = stmt.query([])
        && let Ok(Some(row)) = rows.next()
        && let Some(raw) = row_value_to_string(row, 0)
    {
        meta_present = true;
        if let Some(map) = decode_meta_value(&raw) {
            meta_decoded = true;
            meta = Some(parse_legacy_meta(&map));
        }
    }

    let mut blobs: HashMap<String, Vec<u8>> = HashMap::new();
    let mut stmt = conn
        .prepare("SELECT id, data FROM blobs")
        .map_err(|err| format!("cursor chat store {}: {err}", path.display()))?;
    let mut rows = stmt
        .query([])
        .map_err(|err| format!("cursor chat store {}: {err}", path.display()))?;
    while let Ok(Some(row)) = rows.next() {
        let Some(id) = row_value_to_string(row, 0) else {
            continue;
        };
        let id = id.trim().to_string();
        if id.is_empty() {
            continue;
        }
        match row_value_to_bytes(row, 1) {
            Some(data) => {
                blobs.insert(id, data);
            }
            None => {
                blobs.insert(id, Vec::new());
            }
        }
    }

    Ok(RawChatStore {
        meta,
        meta_decoded,
        meta_present,
        blobs,
    })
}

#[derive(Debug, Default)]
pub(super) struct LegacyRootDecode {
    pub(super) prompt_blob_ids: Vec<String>,
    pub(super) inline_messages: Vec<Value>,
    pub(super) workspace_uris: Vec<String>,
    pub(super) start_time_ms: Option<i64>,
    pub(super) user_times: VecDeque<i64>,
    pub(super) assistant_times: VecDeque<i64>,
    pub(super) tool_times: HashMap<String, (Option<i64>, Option<i64>)>,
    pub(super) decoded: bool,
}

pub(super) fn proto_ts(value: ProtoValue<'_>) -> Option<i64> {
    match value {
        ProtoValue::Varint(v) => normalize_epoch_ms(v as f64),
        ProtoValue::Fixed64(v) => normalize_epoch_ms(v as f64),
        _ => None,
    }
}

pub(super) fn collect_turn_blob(
    bytes: &[u8],
    blobs: &HashMap<String, Vec<u8>>,
    decode: &mut LegacyRootDecode,
    visited: &mut HashSet<String>,
    stats: &mut CursorSessionStats,
    depth: usize,
) {
    if depth > 4 || bytes.is_empty() {
        return;
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        let id = text.trim();
        if !id.is_empty()
            && lookup_blob(blobs, id).is_some()
            && visited.insert(id.to_ascii_lowercase())
            && let Some(blob) = lookup_blob(blobs, id)
        {
            stats.blobs_read += 1;
            collect_turn_blob(blob, blobs, decode, visited, stats, depth + 1);
            return;
        }
    }
    let Some(fields) = parse_proto_fields(bytes) else {
        return;
    };
    let mut tool_call_id: Option<String> = None;
    let mut started_at: Option<i64> = None;
    let mut completed_at: Option<i64> = None;
    let mut assistant_start: Option<i64> = None;
    let mut user_start: Option<i64> = None;
    let mut nested: Vec<Vec<u8>> = Vec::new();
    for (field, value) in fields {
        match (field, value) {
            (2, ProtoValue::Varint(_) | ProtoValue::Fixed64(_)) => {
                assistant_start = proto_ts(value).or(assistant_start);
            }
            (25, ProtoValue::Varint(_) | ProtoValue::Fixed64(_)) => {
                user_start = proto_ts(value).or(user_start);
            }
            (57, ProtoValue::Bytes(bytes)) => {
                if let Ok(text) = std::str::from_utf8(bytes) {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        tool_call_id = Some(trimmed.to_string());
                    }
                }
            }
            (59, ProtoValue::Varint(_) | ProtoValue::Fixed64(_)) => {
                started_at = proto_ts(value).or(started_at);
            }
            (60, ProtoValue::Varint(_) | ProtoValue::Fixed64(_)) => {
                completed_at = proto_ts(value).or(completed_at);
            }
            (_, ProtoValue::Bytes(child)) => {
                nested.push(child.to_vec());
            }
            _ => {}
        }
    }
    if let Some(call_id) = tool_call_id {
        let entry = decode.tool_times.entry(call_id).or_insert((None, None));
        if entry.0.is_none() {
            entry.0 = started_at;
        }
        if entry.1.is_none() {
            entry.1 = completed_at;
        }
    } else if let Some(ts) = assistant_start {
        decode.assistant_times.push_back(ts);
    } else if let Some(ts) = user_start {
        decode.user_times.push_back(ts);
    }
    for child in nested {
        collect_turn_blob(&child, blobs, decode, visited, stats, depth + 1);
    }
}

pub(super) fn decode_legacy_root(
    root_id: Option<&str>,
    blobs: &HashMap<String, Vec<u8>>,
    stats: &mut CursorSessionStats,
) -> LegacyRootDecode {
    let Some(root_id) = root_id else {
        return LegacyRootDecode::default();
    };
    let Some(root_bytes) = lookup_blob(blobs, root_id) else {
        stats.bad_blobs += 1;
        return LegacyRootDecode::default();
    };
    stats.blobs_read += 1;
    decode_root_proto_bytes(root_bytes, blobs, stats)
}

pub(super) fn decode_root_proto_bytes(
    root_bytes: &[u8],
    blobs: &HashMap<String, Vec<u8>>,
    stats: &mut CursorSessionStats,
) -> LegacyRootDecode {
    let mut decode = LegacyRootDecode::default();
    let Some(fields) = parse_proto_fields(root_bytes) else {
        stats.bad_blobs += 1;
        return decode;
    };
    decode.decoded = true;
    let mut visited: HashSet<String> = HashSet::new();
    for (field, value) in fields {
        match (field, value) {
            (1, ProtoValue::Bytes(bytes)) => {
                if let Ok(text) = std::str::from_utf8(bytes) {
                    let id = text.trim();
                    if !id.is_empty() {
                        if id.starts_with('{')
                            && let Ok(parsed) = serde_json::from_str::<Value>(id)
                            && parsed.is_object()
                        {
                            decode.inline_messages.push(parsed);
                            continue;
                        }
                        decode.prompt_blob_ids.push(id.to_string());
                    }
                }
            }
            (8, ProtoValue::Bytes(bytes)) => {
                collect_turn_blob(bytes, blobs, &mut decode, &mut visited, stats, 0);
            }
            (9, ProtoValue::Bytes(bytes)) => {
                if let Ok(text) = std::str::from_utf8(bytes) {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        decode.workspace_uris.push(trimmed.to_string());
                    }
                }
            }
            (26, value) => {
                if let Some(ts) = proto_ts(value) {
                    decode.start_time_ms = Some(ts);
                }
            }
            _ => {}
        }
    }
    decode
}

pub(super) fn extract_user_query_tag(text: &str) -> Option<String> {
    let start_tag = "<user_query>";
    let end_tag = "</user_query>";
    let start = text.find(start_tag)?;
    let after = &text[start + start_tag.len()..];
    let end = after.find(end_tag).unwrap_or(after.len());
    non_empty(after[..end].trim())
}

pub(super) fn looks_like_context_block(text: &str) -> bool {
    let trimmed = text.trim_start();
    if !trimmed.starts_with('<') {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    const CONTEXT_PREFIXES: [&str; 12] = [
        "<user_info",
        "<rules",
        "<agent_transcripts",
        "<environment_details",
        "<open_files",
        "<project_layout",
        "<system_reminder",
        "<custom_instructions",
        "<attached_files",
        "<context",
        "<file_content",
        "<terminal_state",
    ];
    CONTEXT_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

pub(super) fn classify_legacy_user_text(
    text: &str,
    queries: &mut Vec<String>,
    texts: &mut Vec<String>,
    context_items: &mut u64,
) {
    if let Some(query) = extract_user_query_tag(text) {
        queries.push(query);
    } else if looks_like_context_block(text) {
        *context_items += 1;
    } else if let Some(text) = non_empty(text) {
        texts.push(text);
    }
}

pub(super) fn extract_legacy_user_text(
    content: &Value,
    stats: &mut CursorSessionStats,
) -> Option<String> {
    let mut queries: Vec<String> = Vec::new();
    let mut texts: Vec<String> = Vec::new();
    let mut context_items = 0u64;

    match content {
        Value::String(text) => {
            classify_legacy_user_text(text, &mut queries, &mut texts, &mut context_items);
        }
        Value::Array(items) => {
            for item in items {
                match item {
                    Value::String(text) => {
                        classify_legacy_user_text(
                            text,
                            &mut queries,
                            &mut texts,
                            &mut context_items,
                        );
                    }
                    Value::Object(object) => {
                        let part_type = object
                            .get("type")
                            .and_then(Value::as_str)
                            .map(|ty| ty.trim().to_ascii_lowercase())
                            .unwrap_or_default();
                        if matches!(
                            part_type.as_str(),
                            "" | "text" | "input_text" | "user_query" | "query"
                        ) {
                            if let Some(text) = object
                                .get("text")
                                .or_else(|| object.get("query"))
                                .and_then(Value::as_str)
                            {
                                classify_legacy_user_text(
                                    text,
                                    &mut queries,
                                    &mut texts,
                                    &mut context_items,
                                );
                            }
                        } else {
                            context_items += 1;
                        }
                    }
                    _ => {}
                }
            }
        }
        Value::Object(object) => {
            if let Some(text) = object
                .get("text")
                .or_else(|| object.get("query"))
                .and_then(Value::as_str)
            {
                classify_legacy_user_text(text, &mut queries, &mut texts, &mut context_items);
            }
        }
        _ => {}
    }
    stats.context_items += context_items;
    if !queries.is_empty() {
        join_parts(queries)
    } else {
        join_parts(texts)
    }
}

#[derive(Debug, Clone)]
pub(super) struct ParsedToolCall {
    call_id: String,
    call_id_missing: bool,
    name: Option<String>,
    args: Value,
}

pub(super) fn parse_tool_call_object(
    object: &Map<String, Value>,
    fallback_id: String,
) -> ParsedToolCall {
    let nested = object.get("toolCall").and_then(Value::as_object);
    let function = object.get("function").and_then(Value::as_object);
    let explicit_id = [
        "toolCallId",
        "tool_call_id",
        "toolCallID",
        "callId",
        "call_id",
        "id",
    ]
    .iter()
    .find_map(|key| object.get(*key).and_then(Value::as_str).and_then(non_empty))
    .or_else(|| {
        nested.and_then(|inner| {
            ["id", "toolCallId", "callId"]
                .iter()
                .find_map(|key| inner.get(*key).and_then(Value::as_str).and_then(non_empty))
        })
    });
    let call_id_missing = explicit_id.is_none();
    let call_id = explicit_id.unwrap_or(fallback_id);
    let name = string_field(object, &["toolName", "tool_name", "name"])
        .or_else(|| nested.and_then(|inner| string_field(inner, &["name", "toolName"])))
        .or_else(|| function.and_then(|inner| string_field(inner, &["name"])));
    let raw_args = ["args", "input", "arguments", "params", "rawArgs"]
        .iter()
        .find_map(|key| object.get(*key).filter(|value| !value.is_null()))
        .or_else(|| {
            nested.and_then(|inner| {
                ["args", "input", "arguments", "params"]
                    .iter()
                    .find_map(|key| inner.get(*key).filter(|value| !value.is_null()))
            })
        })
        .or_else(|| function.and_then(|inner| inner.get("arguments")));
    let args = raw_args
        .map(parse_maybe_json_value)
        .unwrap_or_else(|| json!({}));
    ParsedToolCall {
        call_id,
        call_id_missing,
        name,
        args,
    }
}

pub(super) fn handle_assistant_object(
    object: &Map<String, Value>,
    index: usize,
    item_key: &str,
    texts: &mut Vec<String>,
    thinking: &mut Vec<String>,
    tools: &mut Vec<ParsedToolCall>,
) {
    let part_type = object
        .get("type")
        .and_then(Value::as_str)
        .map(|ty| ty.trim().to_ascii_lowercase().replace(['-', ' '], "_"))
        .unwrap_or_default();
    if part_type.contains("reason") || part_type.contains("think") {
        if let Some(text) = object
            .get("thinking")
            .or_else(|| object.get("text"))
            .and_then(Value::as_str)
            .and_then(non_empty)
        {
            thinking.push(text);
        }
        return;
    }
    let is_tool_part = part_type.contains("tool")
        || object.contains_key("toolCallId")
        || object.contains_key("tool_call_id")
        || object.contains_key("toolName")
        || object.contains_key("tool_name");
    if is_tool_part {
        let fallback = format!("cursor-tool-{item_key}-{}", index + 1);
        tools.push(parse_tool_call_object(object, fallback));
        return;
    }
    if let Some(text) = object
        .get("text")
        .and_then(Value::as_str)
        .and_then(non_empty)
    {
        texts.push(text);
    } else if let Some(text) = object
        .get("content")
        .and_then(Value::as_str)
        .and_then(non_empty)
    {
        texts.push(text);
    }
}

/// Extract assistant content parts into `(texts, thinking, tool_calls)`.
pub(super) fn extract_assistant_parts(
    content: &Value,
    item_key: &str,
) -> (Vec<String>, Vec<String>, Vec<ParsedToolCall>) {
    let mut texts: Vec<String> = Vec::new();
    let mut thinking: Vec<String> = Vec::new();
    let mut tools: Vec<ParsedToolCall> = Vec::new();
    match content {
        Value::String(text) => {
            if let Some(text) = non_empty(text) {
                texts.push(text);
            }
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                match item {
                    Value::String(text) => {
                        if let Some(text) = non_empty(text) {
                            texts.push(text);
                        }
                    }
                    Value::Object(object) => {
                        handle_assistant_object(
                            object,
                            index,
                            item_key,
                            &mut texts,
                            &mut thinking,
                            &mut tools,
                        );
                    }
                    _ => {}
                }
            }
        }
        Value::Object(object) => {
            handle_assistant_object(object, 0, item_key, &mut texts, &mut thinking, &mut tools);
        }
        _ => {}
    }
    (texts, thinking, tools)
}

impl CursorBuilder {
    pub(super) fn process_legacy_prompt_json(
        &mut self,
        blob_id: &str,
        value: &Value,
        decode: &mut LegacyRootDecode,
    ) {
        let Some(object) = value.as_object() else {
            self.stats.bad_blobs += 1;
            return;
        };
        self.stats.prompt_messages += 1;
        let role = object
            .get("role")
            .and_then(Value::as_str)
            .map(|role| role.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let item_key = object
            .get("id")
            .and_then(Value::as_str)
            .and_then(non_empty)
            .unwrap_or_else(|| blob_id.to_string());
        match role.as_str() {
            "system" => {
                self.stats.ignored_prompt_messages += 1;
            }
            "user" => {
                let content = object.get("content").unwrap_or(&Value::Null);
                if let Some(text) = extract_legacy_user_text(content, &mut self.stats) {
                    let ts = decode.user_times.pop_front().unwrap_or(self.fallback_ts);
                    self.note_ts(ts);
                    self.note_first_user_text(&text);
                    self.project_message("user", &text, ts, &item_key);
                }
            }
            "assistant" => {
                let content = object.get("content").unwrap_or(&Value::Null);
                let (texts, thinking, tool_calls) = extract_assistant_parts(content, &item_key);
                let ts = decode
                    .assistant_times
                    .pop_front()
                    .unwrap_or(self.fallback_ts);
                self.note_ts(ts);
                if let Some(text) = join_parts(texts) {
                    self.project_message("assistant", &text, ts, &item_key);
                    self.emit_message_settled(&item_key, ts, &text);
                }
                if let Some(thinking) = join_parts(thinking) {
                    self.emit_thinking(&item_key, ts, &thinking);
                }
                for call in tool_calls {
                    if call.call_id_missing {
                        self.stats.missing_tool_ids += 1;
                    }
                    let start_ts = decode
                        .tool_times
                        .get(&call.call_id)
                        .and_then(|(start, _)| *start)
                        .unwrap_or(ts);
                    self.note_ts(start_ts);
                    self.emit_tool_start(&call.call_id, call.name, call.args, start_ts);
                }
            }
            "tool" => self.process_legacy_tool_message(object, decode),
            _ => {
                self.stats.ignored_prompt_messages += 1;
            }
        }
    }

    pub(super) fn process_legacy_tool_message(
        &mut self,
        object: &Map<String, Value>,
        decode: &mut LegacyRootDecode,
    ) {
        let content = object.get("content");
        let parts: Vec<Map<String, Value>> = match content {
            Some(Value::Array(items)) => {
                items.iter().filter_map(Value::as_object).cloned().collect()
            }
            Some(Value::Object(inner)) => vec![inner.clone()],
            _ => {
                if [
                    "toolCallId",
                    "tool_call_id",
                    "toolCallID",
                    "toolName",
                    "tool_name",
                ]
                .iter()
                .any(|key| object.contains_key(*key))
                {
                    vec![object.clone()]
                } else {
                    Vec::new()
                }
            }
        };
        for part in &parts {
            let Some(call_id) = [
                "toolCallId",
                "tool_call_id",
                "toolCallID",
                "callId",
                "call_id",
                "id",
            ]
            .iter()
            .find_map(|key| part.get(*key).and_then(Value::as_str).and_then(non_empty)) else {
                self.stats.missing_tool_ids += 1;
                continue;
            };
            let name = string_field(part, &["toolName", "tool_name", "name"]);
            let raw_result = part
                .get("result")
                .or_else(|| part.get("output"))
                .or_else(|| part.get("content"))
                .cloned()
                .unwrap_or(Value::Null);
            let output = tool_result_output(&raw_result);
            let outcome = cursor_outcome_from_part(part);
            let (failed, error) = match classify_tool_outcome(outcome.as_ref()) {
                Some((is_error, detail)) => {
                    if is_error {
                        (
                            true,
                            Some(detail.unwrap_or_else(|| output_preview(&output))),
                        )
                    } else {
                        (false, None)
                    }
                }
                None => {
                    let is_error = truthy(part.get("is_error")) || truthy(part.get("isError"));
                    if is_error {
                        let detail = part
                            .get("error")
                            .and_then(outcome_error_text)
                            .unwrap_or_else(|| output_preview(&output));
                        (true, Some(detail))
                    } else {
                        (false, None)
                    }
                }
            };
            let (start_ts, end_ts) = decode
                .tool_times
                .get(&call_id)
                .copied()
                .unwrap_or((None, None));
            let ts = end_ts.or(start_ts).unwrap_or(self.fallback_ts);
            self.note_ts(ts);
            self.emit_tool_finish(&call_id, name, ts, failed, Some(output), error);
        }
    }
}

pub(super) fn parse_cursor_chat_store_candidate(
    candidate: &CursorStoreCandidate,
) -> Result<CursorTranscript, String> {
    let path = candidate.path.clone();
    let kind = match candidate.kind {
        CursorStoreKind::Acp => CursorStoreKind::Acp,
        _ => CursorStoreKind::Legacy,
    };
    let raw_session_id = candidate
        .session_id_hint
        .clone()
        .or_else(|| {
            path.parent()
                .and_then(|dir| dir.file_name())
                .and_then(|name| name.to_str())
                .map(str::to_string)
        })
        .filter(|id| !id.is_empty())
        .ok_or_else(|| format!("cursor chat store {} has no session id", path.display()))?;
    let (session_id, fit_warning) =
        fit_cursor_session_id(&raw_session_id, &format!("cursor store {}", path.display()));
    let mut extra_warnings: Vec<String> = Vec::new();
    if let Some(warning) = fit_warning {
        extra_warnings.push(warning);
    }
    if !is_safe_cursor_session_id(&raw_session_id) {
        extra_warnings.push(format!(
            "session dir name `{raw_session_id}` is not a safe cursor session basename"
        ));
    }

    let sidecar_path = candidate
        .sidecar_meta_path
        .clone()
        .or_else(|| readable_sidecar(&path));
    let sidecar = read_sidecar_meta(sidecar_path.as_deref()).unwrap_or_default();

    let store = read_chat_store(&path)?;
    if !store.meta_present {
        extra_warnings
            .push("chat store has no meta record; title/model/root blob unavailable".to_string());
    } else if !store.meta_decoded {
        extra_warnings.push("chat store meta record was not valid JSON or hex JSON".to_string());
    }
    if store.blobs.is_empty() {
        extra_warnings.push("chat store blobs table is empty; no conversation content".to_string());
    }
    let meta = store.meta.unwrap_or_default();
    let root_id = meta.latest_root_blob_id.clone();

    let seed_created = meta.created_at.or(sidecar.created_at);
    let seed_updated = sidecar.updated_at;
    let file_mtime = file_mtime_ms(&path);
    let mut builder = CursorBuilder::new(
        session_id,
        seed_created.unwrap_or(0),
        seed_updated.unwrap_or(0),
    );
    builder.set_fallback_ts(seed_created.unwrap_or(file_mtime));

    let mut decode = decode_legacy_root(root_id.as_deref(), &store.blobs, &mut builder.stats);
    if root_id.is_some() && !decode.decoded {
        extra_warnings.push(format!(
            "root blob {} was missing or did not decode as ConversationStateStructure protobuf",
            root_id.unwrap_or_default()
        ));
    } else if root_id.is_none() && !store.blobs.is_empty() {
        extra_warnings.push(
            "meta record has no latestRootBlobId; conversation blobs not decoded".to_string(),
        );
    }
    if let Some(start_ms) = decode.start_time_ms {
        builder.note_ts(start_ms);
        if builder.created_at == 0 {
            builder.set_fallback_ts(start_ms);
        }
    }

    for blob_id in decode.prompt_blob_ids.clone() {
        let Some(blob_bytes) = lookup_blob(&store.blobs, &blob_id) else {
            builder.stats.bad_blobs += 1;
            continue;
        };
        builder.stats.blobs_read += 1;
        match serde_json::from_slice::<Value>(blob_bytes) {
            Ok(value) => builder.process_legacy_prompt_json(&blob_id, &value, &mut decode),
            Err(_) => builder.stats.bad_blobs += 1,
        }
    }
    for (index, inline) in decode.inline_messages.clone().iter().enumerate() {
        let blob_id = format!("inline-{}", index + 1);
        builder.process_legacy_prompt_json(&blob_id, inline, &mut decode);
    }

    let cwd = sidecar.cwd.clone().or_else(|| {
        decode
            .workspace_uris
            .first()
            .and_then(|uri| uri_to_path(uri))
    });
    let explicit_title = sidecar.title.clone().or_else(|| {
        meta.name
            .clone()
            .filter(|name| name.trim() != CURSOR_DEFAULT_COMPOSER_NAME)
    });
    let model = meta
        .last_used_model
        .clone()
        .or_else(|| sidecar.model.clone());
    let metadata = build_cursor_metadata(
        kind,
        &path,
        &raw_session_id,
        candidate.workspace_hash.as_deref(),
    );
    Ok(builder.finish(
        path,
        kind,
        raw_session_id,
        cwd,
        explicit_title,
        model,
        metadata,
        file_mtime,
        extra_warnings,
    ))
}
