use super::*;

// ---------------------------------------------------------------------------
// Desktop state.vscdb (cursorDiskKV / ItemTable)
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
pub(super) struct StateDbRaw {
    path: PathBuf,
    workspace_cwd: Option<String>,
    composers: BTreeMap<String, Value>,
    bubbles: BTreeMap<String, Vec<(String, Value)>>,
    agent_blobs: HashMap<String, Vec<u8>>,
    checkpoints: BTreeMap<String, String>,
    composer_list: Vec<Map<String, Value>>,
    chatdata: Vec<Value>,
    warnings: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub(super) struct ComposerEnrichment {
    name: Option<String>,
    model: Option<String>,
    cwd: Option<String>,
    created_at: Option<i64>,
    updated_at: Option<i64>,
}

pub(super) fn trim_json_bytes(bytes: &[u8]) -> &[u8] {
    let mut slice = bytes;
    if slice.starts_with(&[0xEF, 0xBB, 0xBF]) {
        slice = &slice[3..];
    }
    let mut start = 0usize;
    while start < slice.len() && (slice[start] == 0 || slice[start].is_ascii_whitespace()) {
        start += 1;
    }
    let mut end = slice.len();
    while end > start && (slice[end - 1] == 0 || slice[end - 1].is_ascii_whitespace()) {
        end -= 1;
    }
    &slice[start..end]
}

pub(super) fn json_from_bytes(bytes: &[u8]) -> Result<Value, serde_json::Error> {
    serde_json::from_slice(trim_json_bytes(bytes))
}

pub(super) fn read_kv_rows(
    conn: &Connection,
    table: &str,
) -> Result<Vec<(String, Vec<u8>)>, rusqlite::Error> {
    let try_sql = |sql: &str| -> Result<Vec<(String, Vec<u8>)>, rusqlite::Error> {
        let mut stmt = conn.prepare(sql)?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let Some(key) = row_value_to_string(row, 0) else {
                continue;
            };
            out.push((key, row_value_to_bytes(row, 1).unwrap_or_default()));
        }
        Ok(out)
    };
    let escaped = table.replace('"', "\"\"");
    let ordered = format!("SELECT key, value FROM \"{escaped}\" ORDER BY rowid");
    match try_sql(&ordered) {
        Ok(rows) => Ok(rows),
        Err(_) => try_sql(&format!("SELECT key, value FROM \"{escaped}\"")),
    }
}

pub(super) fn collect_composer_list_entries(value: &Value, out: &mut Vec<Map<String, Value>>) {
    let container_keys = [
        "allComposers",
        "composers",
        "history",
        "composerList",
        "items",
    ];
    match value {
        Value::Object(object) => {
            let has_arrays = container_keys
                .iter()
                .any(|key| matches!(object.get(*key), Some(Value::Array(_))));
            if !has_arrays
                && (object.contains_key("composerId")
                    || object.contains_key("composer_id")
                    || object.contains_key("id"))
            {
                out.push(object.clone());
            }
            for key in container_keys {
                if let Some(Value::Array(items)) = object.get(key) {
                    for item in items {
                        if let Some(entry) = item.as_object() {
                            out.push(entry.clone());
                        }
                    }
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                if let Some(entry) = item.as_object() {
                    out.push(entry.clone());
                }
            }
        }
        _ => {}
    }
}

pub(super) fn composer_model(object: &Map<String, Value>) -> Option<String> {
    if let Some(model_config) = object.get("modelConfig").and_then(Value::as_object)
        && let Some(model) = string_field(model_config, &["modelName", "modelId", "model"])
    {
        return Some(model);
    }
    string_field(object, &["model", "lastUsedModel", "modelName"])
}

pub(super) fn workspace_identifier_cwd(object: &Map<String, Value>) -> Option<String> {
    if let Some(identifier) = object.get("workspaceIdentifier").and_then(Value::as_object) {
        if let Some(uri) = identifier.get("uri").and_then(Value::as_object)
            && let Some(path) = string_field(uri, &["fsPath", "fs_path", "path"])
            && let Some(converted) = uri_to_path(&path)
        {
            return Some(converted);
        }
        if let Some(path) = string_field(identifier, &["path", "fsPath", "fs_path"])
            && let Some(converted) = uri_to_path(&path)
        {
            return Some(converted);
        }
    }
    for key in ["workspacePath", "workspace_path", "cwd", "path"] {
        if let Some(text) = string_field(object, &[key])
            && let Some(converted) = uri_to_path(&text)
        {
            return Some(converted);
        }
    }
    None
}

pub(super) fn read_state_db(candidate: &CursorStoreCandidate) -> Result<StateDbRaw, String> {
    let path = candidate.path.clone();
    let conn = open_sqlite_read_only(&path, 2_000).ok_or_else(|| {
        format!(
            "cannot open Cursor state database {} read-only (busy or unreadable)",
            path.display()
        )
    })?;
    let has_kv = table_exists(&conn, "cursorDiskKV");
    let has_item = table_exists(&conn, "ItemTable");
    if !has_kv && !has_item {
        return Err(format!(
            "not a Cursor state database (no cursorDiskKV or ItemTable table): {}",
            path.display()
        ));
    }
    let mut raw = StateDbRaw {
        path: path.clone(),
        workspace_cwd: candidate.workspace_cwd.clone(),
        ..Default::default()
    };
    let mut malformed_rows: u64 = 0;
    let mut malformed_bubbles: u64 = 0;

    if has_kv {
        let rows = read_kv_rows(&conn, "cursorDiskKV").unwrap_or_default();
        for (key, data) in rows {
            if let Some(composer_id) = key.strip_prefix("composerData:") {
                let composer_id = composer_id.trim();
                if composer_id.is_empty() {
                    malformed_rows += 1;
                    continue;
                }
                match json_from_bytes(&data) {
                    Ok(Value::Object(object)) => {
                        raw.composers
                            .insert(composer_id.to_string(), Value::Object(object));
                    }
                    _ => malformed_rows += 1,
                }
            } else if let Some(rest) = key.strip_prefix("bubbleId:") {
                let Some((composer_id, bubble_id)) = rest.split_once(':') else {
                    malformed_bubbles += 1;
                    continue;
                };
                if composer_id.is_empty() || bubble_id.is_empty() {
                    malformed_bubbles += 1;
                    continue;
                }
                match json_from_bytes(&data) {
                    Ok(value @ Value::Object(_)) => {
                        raw.bubbles
                            .entry(composer_id.to_string())
                            .or_default()
                            .push((bubble_id.to_string(), value));
                    }
                    _ => malformed_bubbles += 1,
                }
            } else if let Some(blob_id) = key.strip_prefix("agentKv:blob:") {
                let blob_id = blob_id.trim().to_ascii_lowercase();
                if !blob_id.is_empty() {
                    raw.agent_blobs.insert(blob_id, data);
                }
            } else if let Some(composer_id) = key.strip_prefix("agentKv:checkpoint:") {
                let composer_id = composer_id.trim();
                let text = String::from_utf8_lossy(&data);
                let root_id = text
                    .trim_matches(|c: char| c.is_whitespace() || c == '\0' || c == '"')
                    .to_string();
                if !composer_id.is_empty() && !root_id.is_empty() {
                    raw.checkpoints.insert(composer_id.to_string(), root_id);
                }
            }
        }
    }

    if has_item {
        let rows = read_kv_rows(&conn, "ItemTable").unwrap_or_default();
        for (key, data) in rows {
            let is_composer_list = key == "composer.composerData"
                || key.ends_with(".composerData") && key.contains("composer");
            let is_chatdata = key == "workbench.panel.aichat.view.aichat.chatdata"
                || key.starts_with("workbench.panel.aichat.view.aichat.chatdata.")
                || (key.contains("aichat") && key.contains("chatdata"));
            if is_composer_list {
                match json_from_bytes(&data) {
                    Ok(value) => collect_composer_list_entries(&value, &mut raw.composer_list),
                    Err(_) => malformed_rows += 1,
                }
            } else if is_chatdata {
                match json_from_bytes(&data) {
                    Ok(value) => raw.chatdata.push(value),
                    Err(_) => malformed_rows += 1,
                }
            }
        }
    }

    if malformed_rows > 0 {
        raw.warnings.push(format!(
            "skipped {malformed_rows} malformed cursorDiskKV/ItemTable row(s) in {}",
            path.display()
        ));
    }
    if malformed_bubbles > 0 {
        raw.warnings.push(format!(
            "skipped {malformed_bubbles} malformed bubble row(s) in {}",
            path.display()
        ));
    }
    Ok(raw)
}

pub(super) fn merge_composer_enrichment(
    raw: &StateDbRaw,
    map: &mut HashMap<String, ComposerEnrichment>,
) {
    for entry in &raw.composer_list {
        let Some(id) = string_field(entry, &["composerId", "composer_id", "id"]) else {
            continue;
        };
        let enrichment = map.entry(id).or_default();
        if enrichment.name.is_none() {
            enrichment.name = string_field(entry, &["name", "title"])
                .filter(|name| name != CURSOR_DEFAULT_COMPOSER_NAME);
        }
        if enrichment.model.is_none() {
            enrichment.model = composer_model(entry);
        }
        if enrichment.cwd.is_none() {
            enrichment.cwd = workspace_identifier_cwd(entry).or_else(|| raw.workspace_cwd.clone());
        }
        if enrichment.created_at.is_none() {
            enrichment.created_at =
                number_field(entry, &["createdAt", "createdAtMs", "created_at"]);
        }
        if enrichment.updated_at.is_none() {
            enrichment.updated_at =
                number_field(entry, &["lastUpdatedAt", "updatedAt", "updated_at"]);
        }
    }
}

pub(super) enum ComposerRoot {
    BlobId(String),
    Bytes(Vec<u8>),
}

pub(super) fn try_decode_base64(input: &str) -> Option<Vec<u8>> {
    let cleaned: String = input.chars().filter(|c| !c.is_whitespace()).collect();
    if cleaned.is_empty() {
        return None;
    }
    let mut padded = cleaned;
    while !padded.len().is_multiple_of(4) {
        padded.push('=');
    }
    decode_base64(&padded)
}

pub(super) fn composer_conversation_root(
    composer: Option<&Map<String, Value>>,
    checkpoint: Option<&String>,
    blobs: &HashMap<String, Vec<u8>>,
) -> Option<ComposerRoot> {
    if let Some(composer) = composer {
        if let Some(state) = composer.get("conversationState")
            && !state.is_null()
        {
            match state {
                Value::String(text) => {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        if trimmed.len() % 2 == 0
                            && trimmed.bytes().all(|byte| byte.is_ascii_hexdigit())
                            && let Ok(bytes) = hex::decode(trimmed)
                            && parse_proto_fields(&bytes).is_some()
                        {
                            return Some(ComposerRoot::Bytes(bytes));
                        }
                        if lookup_blob(blobs, trimmed).is_some() {
                            return Some(ComposerRoot::BlobId(trimmed.to_string()));
                        }
                        if let Some(bytes) = try_decode_base64(trimmed)
                            && parse_proto_fields(&bytes).is_some()
                        {
                            return Some(ComposerRoot::Bytes(bytes));
                        }
                    }
                }
                Value::Object(object) => {
                    for key in ["rootBlobId", "latestRootBlobId", "blobId", "checkpoint"] {
                        if let Some(id) =
                            object.get(key).and_then(Value::as_str).and_then(non_empty)
                        {
                            return Some(ComposerRoot::BlobId(id.trim().to_string()));
                        }
                    }
                }
                _ => {}
            }
        }
        for key in ["latestRootBlobId", "rootBlobId"] {
            if let Some(id) = composer
                .get(key)
                .and_then(Value::as_str)
                .and_then(non_empty)
            {
                return Some(ComposerRoot::BlobId(id.trim().to_string()));
            }
        }
    }
    checkpoint
        .filter(|id| !id.is_empty())
        .map(|id| ComposerRoot::BlobId(id.clone()))
}

// -- Bubble decoding --------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ToolFinishState {
    Pending,
    Completed,
    Failed,
}

pub(super) fn role_from_str(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "user" | "human" | "me" => Some("user"),
        "2" | "assistant" | "ai" | "bot" | "model" => Some("assistant"),
        _ => None,
    }
}

pub(super) fn bubble_role(object: &Map<String, Value>) -> Option<&'static str> {
    if let Some(ty) = object.get("type") {
        match ty {
            Value::Number(number) => {
                if number.as_i64() == Some(1) {
                    return Some("user");
                }
                if number.as_i64() == Some(2) {
                    return Some("assistant");
                }
                if let Some(float) = number.as_f64() {
                    if (float - 1.0).abs() < f64::EPSILON {
                        return Some("user");
                    }
                    if (float - 2.0).abs() < f64::EPSILON {
                        return Some("assistant");
                    }
                }
                return None;
            }
            Value::String(text) => return role_from_str(text),
            _ => {}
        }
    }
    if let Some(role) = object.get("role").and_then(Value::as_str) {
        return role_from_str(role);
    }
    if truthy(object.get("isUser")) {
        return Some("user");
    }
    if truthy(object.get("isAssistant")) {
        return Some("assistant");
    }
    None
}

pub(super) fn value_to_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => non_empty(text),
        Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                if let Some(text) = value_to_text(item) {
                    parts.push(text);
                }
            }
            join_parts(parts)
        }
        Value::Object(object) => object
            .get("text")
            .or_else(|| object.get("content"))
            .or_else(|| object.get("value"))
            .and_then(value_to_text),
        _ => None,
    }
}

pub(super) fn extract_bubble_text(object: &Map<String, Value>) -> Option<String> {
    for key in ["text", "richText", "rich_text", "content", "message"] {
        if let Some(value) = object.get(key)
            && let Some(text) = value_to_text(value)
        {
            if let Some(query) = extract_user_query_tag(&text) {
                return Some(query);
            }
            return Some(text);
        }
    }
    None
}

pub(super) fn thinking_value_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => non_empty(text),
        Value::Object(object) => object
            .get("text")
            .or_else(|| object.get("thinking"))
            .or_else(|| object.get("content"))
            .and_then(thinking_value_text),
        Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                if let Some(text) = thinking_value_text(item) {
                    parts.push(text);
                }
            }
            join_parts(parts)
        }
        _ => None,
    }
}

pub(super) fn extract_bubble_thinking(object: &Map<String, Value>) -> Option<String> {
    for key in [
        "thinking",
        "allThinkingBlocks",
        "thinkingBlocks",
        "reasoning",
    ] {
        if let Some(value) = object.get(key)
            && !value.is_null()
            && let Some(text) = thinking_value_text(value)
        {
            return Some(text);
        }
    }
    None
}

pub(super) fn classify_status_word(raw: &str) -> Option<ToolFinishState> {
    let lower = raw.trim().to_ascii_lowercase().replace(['-', ' '], "_");
    if lower.is_empty() {
        return None;
    }
    if lower.contains("error")
        || lower.contains("fail")
        || lower.contains("reject")
        || lower.contains("cancel")
        || lower.contains("abort")
        || lower.contains("denied")
        || lower.contains("timeout")
    {
        return Some(ToolFinishState::Failed);
    }
    if lower.contains("success")
        || lower.contains("complete")
        || lower.contains("done")
        || lower == "ok"
        || lower.contains("finish")
    {
        return Some(ToolFinishState::Completed);
    }
    if lower.contains("pending")
        || lower.contains("running")
        || lower.contains("in_progress")
        || lower.contains("started")
        || lower.contains("waiting")
        || lower.contains("streaming")
        || lower.contains("queued")
    {
        return Some(ToolFinishState::Pending);
    }
    None
}

pub(super) fn tool_record_state_word(object: &Map<String, Value>) -> Option<ToolFinishState> {
    for key in ["status", "state", "resultStatus"] {
        if let Some(status) = object.get(key) {
            match status {
                Value::String(text) => {
                    if let Some(state) = classify_status_word(text) {
                        return Some(state);
                    }
                }
                Value::Number(number) => {
                    let code = number.as_i64().unwrap_or(0);
                    if code == 1 {
                        return Some(ToolFinishState::Completed);
                    }
                    if (2..=4).contains(&code) {
                        return Some(ToolFinishState::Failed);
                    }
                    if code == 0 {
                        return Some(ToolFinishState::Pending);
                    }
                }
                _ => {}
            }
        }
    }
    None
}

pub(super) fn determine_tool_state(
    object: &Map<String, Value>,
    outcome: Option<&Value>,
) -> ToolFinishState {
    let status_state = tool_record_state_word(object);
    let outcome_state = classify_tool_outcome(outcome);
    if let Some((is_error, _)) = &outcome_state
        && matches!(status_state, None | Some(ToolFinishState::Pending))
    {
        return if *is_error {
            ToolFinishState::Failed
        } else {
            ToolFinishState::Completed
        };
    }
    if let Some(state) = status_state {
        return state;
    }
    if let Some((is_error, _)) = outcome_state {
        return if is_error {
            ToolFinishState::Failed
        } else {
            ToolFinishState::Completed
        };
    }
    if truthy(object.get("aborted"))
        || truthy(object.get("is_error"))
        || truthy(object.get("isError"))
    {
        return ToolFinishState::Failed;
    }
    if truthy(object.get("error")) {
        return ToolFinishState::Failed;
    }
    if let Some(decision) = object.get("userDecision").and_then(Value::as_str) {
        let lower = decision.trim().to_ascii_lowercase();
        if lower.contains("reject") || lower.contains("declin") || lower.contains("denied") {
            return ToolFinishState::Failed;
        }
    }
    if ["result", "output", "toolResult"]
        .iter()
        .any(|key| object.get(*key).is_some_and(|value| !value.is_null()))
    {
        return ToolFinishState::Completed;
    }
    ToolFinishState::Pending
}

impl CursorBuilder {
    fn process_bubble(&mut self, bubble_id: &str, bubble: &Value, fallback_ts: i64) {
        self.stats.bubbles += 1;
        let Some(object) = bubble.as_object() else {
            self.stats.malformed_bubbles += 1;
            return;
        };
        let parsed_ts = object_timestamp(
            object,
            &["createdAt", "timestamp", "created_at", "ts", "time"],
        );
        let ts = parsed_ts.unwrap_or(fallback_ts);
        let Some(role) = bubble_role(object) else {
            self.stats.ignored_bubbles += 1;
            return;
        };
        if truthy(object.get("error")) {
            self.stats.error_bubbles += 1;
            return;
        }
        if let Some(parsed) = parsed_ts {
            self.note_ts(parsed);
        }
        if object
            .get("codeBlocks")
            .and_then(Value::as_array)
            .is_some_and(|blocks| !blocks.is_empty())
        {
            self.stats.code_blocks_ignored += 1;
        }
        let text = extract_bubble_text(object);
        let thinking = extract_bubble_thinking(object);
        if role == "user" {
            if let Some(text) = text {
                self.note_first_user_text(&text);
                self.project_message("user", &text, ts, bubble_id);
            }
        } else if let Some(text) = text {
            self.project_message("assistant", &text, ts, bubble_id);
            self.emit_message_settled(bubble_id, ts, &text);
        }
        if let Some(thinking) = thinking {
            self.emit_thinking(bubble_id, ts, &thinking);
        }
        self.process_bubble_tools(bubble_id, object, ts);
    }

    fn process_bubble_tools(&mut self, bubble_id: &str, object: &Map<String, Value>, ts: i64) {
        if let Some(value) = object.get("toolFormerData")
            && !value.is_null()
        {
            match parse_tool_former_value(value) {
                Some(Value::Array(items)) => {
                    for (index, item) in items.iter().enumerate() {
                        if let Some(item_object) = item.as_object() {
                            self.process_tool_call_record(bubble_id, item_object, index, ts);
                        } else {
                            self.stats.malformed_bubbles += 1;
                        }
                    }
                }
                Some(Value::Object(item)) => self.process_tool_call_record(bubble_id, &item, 0, ts),
                Some(_) => self.stats.malformed_bubbles += 1,
                None => {
                    let empty_string =
                        matches!(value, Value::String(text) if text.trim().is_empty());
                    if !empty_string {
                        self.stats.malformed_bubbles += 1;
                    }
                }
            }
        }
        for key in ["toolCalls", "tool_calls", "tool_call"] {
            if let Some(value) = object.get(key) {
                match value {
                    Value::Array(items) => {
                        for (index, item) in items.iter().enumerate() {
                            if let Some(item_object) = item.as_object() {
                                self.process_tool_call_record(bubble_id, item_object, index, ts);
                            }
                        }
                    }
                    Value::Object(item) => self.process_tool_call_record(bubble_id, item, 0, ts),
                    _ => {}
                }
            }
        }
        if let Some(value) = object.get("toolResults") {
            match value {
                Value::Array(items) => {
                    for (index, item) in items.iter().enumerate() {
                        if let Some(item_object) = item.as_object() {
                            self.process_tool_result_item(bubble_id, item_object, index, ts);
                        }
                    }
                }
                Value::Object(item) => {
                    let direct = [
                        "name",
                        "toolName",
                        "tool_name",
                        "toolCallId",
                        "tool_call_id",
                        "callId",
                        "call_id",
                        "id",
                    ]
                    .iter()
                    .any(|key| item.contains_key(*key));
                    if direct {
                        self.process_tool_result_item(bubble_id, item, 0, ts);
                    } else {
                        for (index, (key, inner)) in item.iter().enumerate() {
                            if let Some(inner_object) = inner.as_object() {
                                let mut copy = inner_object.clone();
                                copy.entry("toolCallId".to_string())
                                    .or_insert_with(|| json!(key));
                                self.process_tool_result_item(bubble_id, &copy, index, ts);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    fn process_tool_call_record(
        &mut self,
        bubble_id: &str,
        object: &Map<String, Value>,
        index: usize,
        bubble_ts: i64,
    ) {
        let name = string_field(object, &["name", "toolName", "tool_name", "tool"]).or_else(|| {
            object
                .get("function")
                .and_then(Value::as_object)
                .and_then(|function| string_field(function, &["name"]))
        });
        let explicit_id = [
            "toolCallId",
            "tool_call_id",
            "toolCallID",
            "callId",
            "call_id",
            "id",
        ]
        .iter()
        .find_map(|key| object.get(*key).and_then(Value::as_str).and_then(non_empty));
        let has_payload = [
            "params",
            "args",
            "input",
            "arguments",
            "rawArgs",
            "result",
            "output",
        ]
        .iter()
        .any(|key| object.get(*key).is_some_and(|value| !value.is_null()));
        if name.is_none() && explicit_id.is_none() && !has_payload {
            return;
        }
        let call_id = match explicit_id {
            Some(id) => id.trim().to_string(),
            None => {
                self.stats.missing_tool_ids += 1;
                format!("cursor-tool-{bubble_id}-{}", index + 1)
            }
        };
        let input = ["params", "args", "input", "arguments", "rawArgs"]
            .iter()
            .find_map(|key| object.get(*key).filter(|value| !value.is_null()))
            .map(parse_maybe_json_value)
            .unwrap_or_else(|| json!({}));
        let started_ts = object_timestamp(
            object,
            &[
                "startedAt",
                "startTime",
                "started_at",
                "createdAt",
                "timestamp",
            ],
        )
        .unwrap_or(bubble_ts);
        let completed_ts = object_timestamp(
            object,
            &[
                "completedAt",
                "finishedAt",
                "endTime",
                "endedAt",
                "updatedAt",
                "completed_at",
            ],
        )
        .unwrap_or(bubble_ts);
        let outcome = object
            .get("outcome")
            .or_else(|| object.get("toolOutcome"))
            .or_else(|| object.get("resultOutcome"))
            .cloned();
        let output = ["result", "output", "toolResult"]
            .iter()
            .find_map(|key| object.get(*key).filter(|value| !value.is_null()))
            .map(parse_maybe_json_value);
        let state = determine_tool_state(object, outcome.as_ref());
        self.note_ts(started_ts);
        self.emit_tool_start(&call_id, name.clone(), input, started_ts);
        match state {
            ToolFinishState::Pending => {}
            ToolFinishState::Completed => {
                self.note_ts(completed_ts);
                self.emit_tool_finish(&call_id, name, completed_ts, false, output, None);
            }
            ToolFinishState::Failed => {
                let error_text = outcome
                    .as_ref()
                    .and_then(|value| classify_tool_outcome(Some(value)))
                    .and_then(|(_, message)| message)
                    .or_else(|| object.get("error").and_then(outcome_error_text))
                    .or_else(|| object.get("userDecision").and_then(outcome_error_text))
                    .or_else(|| output.as_ref().map(output_preview))
                    .unwrap_or_else(|| "tool failed".to_string());
                self.note_ts(completed_ts);
                self.emit_tool_finish(&call_id, name, completed_ts, true, output, Some(error_text));
            }
        }
    }

    fn process_tool_result_item(
        &mut self,
        bubble_id: &str,
        object: &Map<String, Value>,
        index: usize,
        bubble_ts: i64,
    ) {
        let name = string_field(object, &["name", "toolName", "tool_name", "tool"]);
        let explicit_id = [
            "toolCallId",
            "tool_call_id",
            "toolCallID",
            "callId",
            "call_id",
            "id",
        ]
        .iter()
        .find_map(|key| object.get(*key).and_then(Value::as_str).and_then(non_empty));
        if name.is_none() && explicit_id.is_none() {
            return;
        }
        let call_id = match explicit_id {
            Some(id) => id.trim().to_string(),
            None => {
                self.stats.missing_tool_ids += 1;
                format!("cursor-tool-{bubble_id}-result-{}", index + 1)
            }
        };
        let raw_result = object
            .get("result")
            .or_else(|| object.get("output"))
            .or_else(|| object.get("content"))
            .cloned()
            .unwrap_or(Value::Null);
        let output = tool_result_output(&raw_result);
        let outcome = cursor_outcome_from_part(object).or_else(|| object.get("outcome").cloned());
        let failed = match classify_tool_outcome(outcome.as_ref()) {
            Some((is_error, _)) => is_error,
            None => {
                truthy(object.get("is_error"))
                    || truthy(object.get("isError"))
                    || truthy(object.get("error"))
                    || matches!(
                        tool_record_state_word(object),
                        Some(ToolFinishState::Failed)
                    )
            }
        };
        let error = if failed {
            Some(
                outcome
                    .as_ref()
                    .and_then(|value| classify_tool_outcome(Some(value)))
                    .and_then(|(_, message)| message)
                    .or_else(|| object.get("error").and_then(outcome_error_text))
                    .unwrap_or_else(|| output_preview(&output)),
            )
        } else {
            None
        };
        let ts = object_timestamp(
            object,
            &["createdAt", "timestamp", "completedAt", "updatedAt"],
        )
        .unwrap_or(bubble_ts);
        self.note_ts(ts);
        self.emit_tool_finish(&call_id, name, ts, failed, Some(output), error);
    }
}

pub(super) fn chat_messages_array(object: &Map<String, Value>) -> Option<&Vec<Value>> {
    for key in [
        "chatHistory",
        "messages",
        "history",
        "bubbles",
        "conversation",
    ] {
        if let Some(Value::Array(items)) = object.get(key) {
            return Some(items);
        }
    }
    None
}

pub(super) fn build_chatdata_sessions(
    raw: &StateDbRaw,
    file_mtime: i64,
) -> (Vec<CursorTranscript>, Vec<String>) {
    let mut sessions: Vec<CursorTranscript> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut empty_tabs: u64 = 0;
    let mut malformed_rows: u64 = 0;
    for value in &raw.chatdata {
        let tabs: Vec<&Value> = match value {
            Value::Object(object) => {
                if let Some(Value::Array(items)) =
                    object.get("tabs").or_else(|| object.get("chats"))
                {
                    items.iter().collect()
                } else if chat_messages_array(object).is_some() {
                    vec![value]
                } else {
                    malformed_rows += 1;
                    continue;
                }
            }
            Value::Array(items) => items.iter().collect(),
            _ => {
                malformed_rows += 1;
                continue;
            }
        };
        for (tab_index, tab_value) in tabs.iter().enumerate() {
            let Some(tab) = tab_value.as_object() else {
                malformed_rows += 1;
                continue;
            };
            let Some(messages) = chat_messages_array(tab) else {
                empty_tabs += 1;
                continue;
            };
            if messages.is_empty() {
                empty_tabs += 1;
                continue;
            }
            let raw_session_id =
                string_field(tab, &["chatId", "threadId", "tabId", "composerId", "id"])
                    .filter(|id| !id.is_empty())
                    .unwrap_or_else(|| format!("chat-{}", tab_index + 1));
            let (session_id, fit_warning) = fit_cursor_session_id(
                &raw_session_id,
                &format!("cursor chatdata {}", raw.path.display()),
            );
            let mut extra_warnings = Vec::new();
            if let Some(warning) = fit_warning {
                extra_warnings.push(warning);
            }
            let seed_created = number_field(
                tab,
                &["createdAt", "createdAtMs", "created_at", "timestamp"],
            )
            .or_else(|| {
                messages.iter().find_map(|message| {
                    message.as_object().and_then(|object| {
                        object_timestamp(
                            object,
                            &["timestamp", "createdAt", "created_at", "ts", "time"],
                        )
                    })
                })
            });
            let seed_updated = number_field(tab, &["lastUpdatedAt", "updatedAt", "updated_at"]);
            let mut builder = CursorBuilder::new(
                session_id,
                seed_created.unwrap_or(0),
                seed_updated.unwrap_or(0),
            );
            builder.set_fallback_ts(seed_created.unwrap_or(file_mtime));
            let mut current_ts = builder.fallback_ts;
            for (index, message) in messages.iter().enumerate() {
                if let Some(object) = message.as_object()
                    && let Some(ts) = object_timestamp(
                        object,
                        &["timestamp", "createdAt", "created_at", "ts", "time"],
                    )
                {
                    current_ts = ts;
                }
                let bubble_id = message
                    .get("bubbleId")
                    .or_else(|| message.get("id"))
                    .and_then(Value::as_str)
                    .and_then(non_empty)
                    .unwrap_or_else(|| format!("msg-{}", index + 1));
                builder.process_bubble(&bubble_id, message, current_ts);
            }
            let explicit_title = string_field(tab, &["title", "name"]);
            let model = composer_model(tab);
            let cwd = workspace_identifier_cwd(tab).or_else(|| raw.workspace_cwd.clone());
            let metadata =
                build_cursor_metadata(CursorStoreKind::ChatData, &raw.path, &raw_session_id, None);
            sessions.push(builder.finish(
                raw.path.clone(),
                CursorStoreKind::ChatData,
                raw_session_id,
                cwd,
                explicit_title,
                model,
                metadata,
                file_mtime,
                extra_warnings,
            ));
        }
    }
    if empty_tabs > 0 {
        warnings.push(format!(
            "skipped {empty_tabs} empty Cursor Chat panel tab(s) in {}",
            raw.path.display()
        ));
    }
    if malformed_rows > 0 {
        warnings.push(format!(
            "skipped {malformed_rows} malformed Cursor Chat panel row(s) in {}",
            raw.path.display()
        ));
    }
    (sessions, warnings)
}

pub(super) fn build_state_sessions(
    raw: &StateDbRaw,
    enrichment: &HashMap<String, ComposerEnrichment>,
) -> (Vec<CursorTranscript>, Vec<String>) {
    let mut sessions: Vec<CursorTranscript> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let file_mtime = file_mtime_ms(&raw.path);
    let mut composer_ids: BTreeSet<String> = BTreeSet::new();
    composer_ids.extend(raw.composers.keys().cloned());
    composer_ids.extend(raw.bubbles.keys().cloned());
    composer_ids.extend(raw.checkpoints.keys().cloned());
    for composer_id in composer_ids {
        let composer_value = raw.composers.get(&composer_id);
        let composer = composer_value.and_then(Value::as_object);
        let enrichment_for = enrichment.get(&composer_id);
        let (session_id, fit_warning) =
            fit_cursor_session_id(&composer_id, &format!("cursor composer {composer_id}"));
        let mut extra_warnings = Vec::new();
        if let Some(warning) = fit_warning {
            extra_warnings.push(warning);
        }
        let seed_created = composer
            .and_then(|object| number_field(object, &["createdAt", "createdAtMs", "created_at"]))
            .or_else(|| enrichment_for.and_then(|entry| entry.created_at));
        let seed_updated = composer
            .and_then(|object| number_field(object, &["lastUpdatedAt", "updatedAt", "updated_at"]))
            .or_else(|| enrichment_for.and_then(|entry| entry.updated_at));
        let mut builder = CursorBuilder::new(
            session_id,
            seed_created.unwrap_or(0),
            seed_updated.unwrap_or(0),
        );
        builder.set_fallback_ts(seed_created.unwrap_or(file_mtime));

        if let Some(bubble_list) = raw
            .bubbles
            .get(&composer_id)
            .filter(|list| !list.is_empty())
        {
            let mut current_ts = builder.fallback_ts;
            for (bubble_id, bubble) in bubble_list {
                if let Some(object) = bubble.as_object()
                    && let Some(ts) = object_timestamp(
                        object,
                        &["createdAt", "timestamp", "created_at", "ts", "time"],
                    )
                {
                    current_ts = ts;
                }
                builder.process_bubble(bubble_id, bubble, current_ts);
            }
        } else {
            let root = composer_conversation_root(
                composer,
                raw.checkpoints.get(&composer_id),
                &raw.agent_blobs,
            );
            let mut decode = match root {
                Some(ComposerRoot::BlobId(id)) => {
                    decode_legacy_root(Some(&id), &raw.agent_blobs, &mut builder.stats)
                }
                Some(ComposerRoot::Bytes(bytes)) => {
                    decode_root_proto_bytes(&bytes, &raw.agent_blobs, &mut builder.stats)
                }
                None => LegacyRootDecode::default(),
            };
            let mut used_inline = false;
            if decode.decoded {
                if let Some(start_ms) = decode.start_time_ms {
                    builder.note_ts(start_ms);
                    if builder.created_at == 0 {
                        builder.set_fallback_ts(start_ms);
                    }
                }
                for blob_id in decode.prompt_blob_ids.clone() {
                    let Some(bytes) = lookup_blob(&raw.agent_blobs, &blob_id) else {
                        builder.stats.bad_blobs += 1;
                        continue;
                    };
                    builder.stats.blobs_read += 1;
                    match serde_json::from_slice::<Value>(trim_json_bytes(bytes)) {
                        Ok(value) => {
                            builder.process_legacy_prompt_json(&blob_id, &value, &mut decode)
                        }
                        Err(_) => builder.stats.bad_blobs += 1,
                    }
                }
                for (index, inline) in decode.inline_messages.clone().iter().enumerate() {
                    builder.process_legacy_prompt_json(
                        &format!("inline-{}", index + 1),
                        inline,
                        &mut decode,
                    );
                }
                used_inline = true;
            }
            if !used_inline && let Some(composer) = composer {
                for key in ["messages", "bubbles", "conversation", "chatHistory"] {
                    if let Some(Value::Array(items)) = composer.get(key) {
                        if items.is_empty() {
                            continue;
                        }
                        let mut current_ts = builder.fallback_ts;
                        for (index, item) in items.iter().enumerate() {
                            if let Some(object) = item.as_object()
                                && let Some(ts) = object_timestamp(
                                    object,
                                    &["createdAt", "timestamp", "created_at", "ts", "time"],
                                )
                            {
                                current_ts = ts;
                            }
                            let bubble_id = item
                                .get("bubbleId")
                                .or_else(|| item.get("id"))
                                .and_then(Value::as_str)
                                .and_then(non_empty)
                                .unwrap_or_else(|| format!("inline-{}", index + 1));
                            builder.process_bubble(&bubble_id, item, current_ts);
                        }
                        break;
                    }
                }
            }
        }

        let explicit_title = composer
            .and_then(|object| {
                string_field(object, &["name", "title"])
                    .filter(|name| name != CURSOR_DEFAULT_COMPOSER_NAME)
            })
            .or_else(|| enrichment_for.and_then(|entry| entry.name.clone()));
        let model = composer
            .and_then(composer_model)
            .or_else(|| enrichment_for.and_then(|entry| entry.model.clone()));
        let cwd = composer
            .and_then(workspace_identifier_cwd)
            .or_else(|| enrichment_for.and_then(|entry| entry.cwd.clone()))
            .or_else(|| raw.workspace_cwd.clone());
        let metadata =
            build_cursor_metadata(CursorStoreKind::StateDb, &raw.path, &composer_id, None);
        sessions.push(builder.finish(
            raw.path.clone(),
            CursorStoreKind::StateDb,
            composer_id,
            cwd,
            explicit_title,
            model,
            metadata,
            file_mtime,
            extra_warnings,
        ));
    }
    let (chat_sessions, chat_warnings) = build_chatdata_sessions(raw, file_mtime);
    sessions.extend(chat_sessions);
    warnings.extend(chat_warnings);
    (sessions, warnings)
}

// ---------------------------------------------------------------------------
// Parse orchestration + import
// ---------------------------------------------------------------------------

pub(super) fn dedupe_cursor_transcripts(
    transcripts: Vec<CursorTranscript>,
    warnings: &mut Vec<String>,
) -> Vec<CursorTranscript> {
    let mtimes: Vec<i64> = transcripts
        .iter()
        .map(|transcript| file_mtime_ms(&transcript.path))
        .collect();
    let mut keep = vec![true; transcripts.len()];
    let mut best: HashMap<String, usize> = HashMap::new();
    for (idx, transcript) in transcripts.iter().enumerate() {
        match best.get(&transcript.session_id).copied() {
            None => {
                best.insert(transcript.session_id.clone(), idx);
            }
            Some(prev) => {
                let cur_better = transcript.messages.len() > transcripts[prev].messages.len()
                    || (transcript.messages.len() == transcripts[prev].messages.len()
                        && (mtimes[idx] > mtimes[prev]
                            || (mtimes[idx] == mtimes[prev]
                                && transcript.path < transcripts[prev].path)));
                if cur_better {
                    keep[prev] = false;
                    best.insert(transcript.session_id.clone(), idx);
                } else {
                    keep[idx] = false;
                }
            }
        }
    }
    let mut out = Vec::with_capacity(transcripts.len());
    for (idx, transcript) in transcripts.into_iter().enumerate() {
        if keep[idx] {
            out.push(transcript);
        } else {
            warnings.push(format!(
                "duplicate cursor session id `{}`: skipped store {}",
                transcript.session_id,
                transcript.path.display()
            ));
        }
    }
    out
}

/// Scan and parse every Cursor session under `root`.
pub fn parse_cursor_transcripts(root: &Path) -> Result<CursorParseResult, ImportError> {
    let scan = scan_cursor_sessions(root)?;
    let files_total = scan.files.len();
    let mut warnings: Vec<String> = scan.warnings;
    let mut state_raws: Vec<StateDbRaw> = Vec::new();
    let mut transcripts: Vec<CursorTranscript> = Vec::new();

    for candidate in &scan.candidates {
        match candidate.kind {
            CursorStoreKind::Legacy | CursorStoreKind::Acp => {
                match parse_cursor_chat_store_candidate(candidate) {
                    Ok(transcript) => {
                        warnings.extend(transcript.warnings.iter().cloned());
                        transcripts.push(transcript);
                    }
                    Err(err) => warnings.push(format!(
                        "skipped cursor store {}: {err}",
                        candidate.path.display()
                    )),
                }
            }
            CursorStoreKind::StateDb | CursorStoreKind::ChatData => {
                match read_state_db(candidate) {
                    Ok(raw) => {
                        warnings.extend(raw.warnings.iter().cloned());
                        state_raws.push(raw);
                    }
                    Err(err) => warnings.push(format!(
                        "skipped cursor state database {}: {err}",
                        candidate.path.display()
                    )),
                }
            }
            CursorStoreKind::Unknown => {}
        }
    }

    let mut enrichment: HashMap<String, ComposerEnrichment> = HashMap::new();
    for raw in &state_raws {
        merge_composer_enrichment(raw, &mut enrichment);
    }
    for raw in &state_raws {
        let (sessions, state_warnings) = build_state_sessions(raw, &enrichment);
        warnings.extend(state_warnings);
        for transcript in sessions {
            warnings.extend(transcript.warnings.iter().cloned());
            transcripts.push(transcript);
        }
    }

    let mut sessions = dedupe_cursor_transcripts(transcripts, &mut warnings);
    sessions.sort_by(|a, b| {
        a.session_id
            .cmp(&b.session_id)
            .then_with(|| a.path.cmp(&b.path))
    });
    Ok(CursorParseResult {
        files_total,
        sessions,
        warnings,
    })
}

/// Synchronous facade for the CLI. Builds a private multi-thread Tokio
/// runtime. Calling it from inside an existing Tokio runtime returns
/// `ImportError::Runtime`; use [`import_cursor_sessions_async`] there.
pub fn import_cursor_sessions(
    root: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return Err(ImportError::Runtime(
            "import_cursor_sessions cannot be called inside a tokio runtime; use import_cursor_sessions_async"
                .to_string(),
        ));
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|err| ImportError::Runtime(err.to_string()))?;
    runtime.block_on(import_cursor_sessions_async(root, mysql_url, dry_run))
}

/// Async entry point. When `dry_run` is true the stores are only scanned and
/// parsed; MySQL is not contacted and nothing is written.
pub async fn import_cursor_sessions_async(
    root: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    let start = Instant::now();
    let parsed = parse_cursor_transcripts(root)?;
    let transcripts = parsed.sessions;
    let warnings = parsed.warnings;
    let files_total = Some(parsed.files_total);
    let total_messages: u64 = transcripts.iter().map(|t| t.messages.len() as u64).sum();

    if dry_run {
        let mut report = ImportReport {
            sessions_total: transcripts.len() as u64,
            messages_total: total_messages,
            warnings,
            files_total,
            dry_run: true,
            ..Default::default()
        };
        report.duration_ms = start.elapsed().as_millis() as u64;
        return Ok(report);
    }

    let store = Store::connect_and_migrate(mysql_url).await?;
    let mut report = ImportReport {
        sessions_total: transcripts.len() as u64,
        messages_total: total_messages,
        warnings,
        files_total,
        dry_run: false,
        ..Default::default()
    };

    for transcript in &transcripts {
        let session_id = transcript.session_id.clone();
        if session_id.is_empty() || session_id.chars().count() > MAX_ID {
            report.warnings.push(format!(
                "skipped cursor session {} with invalid or oversized session id ({} chars)",
                transcript.path.display(),
                session_id.chars().count()
            ));
            continue;
        }
        let agent = fit_optional(
            Some(CURSOR_AGENT.to_string()),
            MAX_AGENT,
            "agent",
            &session_id,
            &mut report.warnings,
        );
        let model = fit_optional(
            transcript.model.clone(),
            MAX_MODEL,
            "model",
            &session_id,
            &mut report.warnings,
        );
        let cwd = fit_optional(
            transcript.cwd.clone(),
            MAX_CWD,
            "cwd",
            &session_id,
            &mut report.warnings,
        );
        let title = fit_optional(
            transcript.title.clone(),
            MAX_TITLE,
            "title",
            &session_id,
            &mut report.warnings,
        );
        let created_at = transcript.created_at;
        let updated_at = if transcript.updated_at > 0 {
            transcript.updated_at
        } else {
            created_at
        };
        let metadata = Some(transcript.metadata.clone());
        let fields = ImportedSessionFields {
            id: session_id.clone(),
            namespace: "default".to_string(),
            machine_id: None,
            tag: None,
            agent,
            model,
            cwd,
            metadata,
            title,
            created_at,
            updated_at,
        };
        let created_this_run = ensure_imported_session(&store, &fields).await?;
        if created_this_run {
            report.sessions_created += 1;
        } else {
            report.sessions_existing += 1;
        }

        for message in &transcript.messages {
            store
                .insert_message(NewMessage {
                    id: message.id.clone(),
                    session_id: session_id.clone(),
                    seq: message.seq,
                    local_id: message.local_id.clone(),
                    role: Some(message.role.clone()),
                    content: message.content.clone(),
                    created_at: message.created_at,
                })
                .await?;
            report.messages_imported += 1;
        }

        if !transcript.events.is_empty() {
            let outcomes = store
                .append_events(&session_id, transcript.events.clone())
                .await?;
            record_event_outcomes(&mut report, outcomes);
        }

        if created_this_run {
            restore_imported_session_updated_at(&store, &session_id, updated_at).await?;
        }
    }

    report.duration_ms = start.elapsed().as_millis() as u64;
    Ok(report)
}
