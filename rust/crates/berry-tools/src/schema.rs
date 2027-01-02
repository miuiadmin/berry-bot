//! JSON schemas for every Berry tool (single source for the Hub gateway,
//! ToolTransport, Hub `/api/v1/tools/*` and CLI protocol tests).

use serde_json::{Value, json};

fn object(properties: Value, required: &[&str]) -> Value {
    let mut schema = serde_json::Map::new();
    schema.insert("type".into(), json!("object"));
    schema.insert("properties".into(), properties);
    if !required.is_empty() {
        schema.insert("required".into(), json!(required));
    }
    schema.insert("additionalProperties".into(), json!(false));
    Value::Object(schema)
}

pub fn change_title() -> Value {
    object(
        json!({
            "title": { "type": "string", "description": "The new title for the chat session", "minLength": 1, "maxLength": 200 }
        }),
        &["title"],
    )
}

pub fn notify() -> Value {
    object(
        json!({
            "message": { "type": "string", "description": "The notification message", "minLength": 1 },
            "title": { "type": "string", "description": "Short notification title (optional)" }
        }),
        &["message"],
    )
}

pub fn list_peers() -> Value {
    object(
        json!({
            "limit": { "type": "integer", "description": "Max sessions to return (default 30, max 100). Newest updatedAt first.", "minimum": 1, "maximum": 100 },
            "includeInactive": { "type": "boolean", "description": "Also list inactive sessions (default false: active only). Inactive rows are history, not recipients." }
        }),
        &[],
    )
}

pub fn inspect_peer() -> Value {
    object(
        json!({
            "sessionIdPrefix": { "type": "string", "description": "Target Berry Bot session id or unique prefix. Prefer full UUID from [title](/sessions/<id>) or Copy-reference. UUID only - no invented titles.", "minLength": 1 },
            "messageLimit": { "type": "integer", "description": "Recent message page size (default 30, max 100). Text snippets only.", "minimum": 1, "maximum": 100 }
        }),
        &["sessionIdPrefix"],
    )
}

pub fn ping_peer() -> Value {
    object(
        json!({
            "sessionIdPrefix": { "type": "string", "description": "Target Berry Bot session id or unique prefix (not this chat). Prefer full UUID from [title](/sessions/<id>) or Copy-reference. UUID only - no invented titles.", "minLength": 1 },
            "message": { "type": "string", "description": "Message text to deliver to the target session", "minLength": 1 },
            "deliveryMode": { "type": "string", "enum": ["auto", "queue", "steer"], "description": "auto (default): into the peer's running turn when it has one; otherwise the message waits in its queue or starts its turn. queue: always wait for the turn to end. steer: for a correction the peer needs now; a peer that is not in a turn simply gets the message." },
            "wake": { "type": "boolean", "description": "Accept a peer whose machine is offline; its message waits for it. Default false: such a target is refused and nothing is sent. Set true only when the work you hand off requires that peer." },
            "waitForReply": { "type": "boolean", "description": "Post the peer's reply into this session when its turn ends (default true). End your turn after calling; do not poll." },
            "fileIds": { "type": "array", "items": { "type": "string" }, "description": "Optional relayed fileIds to attach to the peer message" },
            "filePaths": { "type": "array", "items": { "type": "string" }, "description": "Optional local file paths to upload and attach to the peer message" }
        }),
        &["sessionIdPrefix", "message"],
    )
}

pub fn spawn_peer() -> Value {
    object(
        json!({
            "message": { "type": "string", "description": "Required first user message (the remit). Empty spawn is a failed spawn.", "minLength": 1 },
            "name": { "type": "string", "description": "Session display name" },
            "agent": { "type": "string", "description": "Agent flavor override. When omitted, claude." },
            "model": { "type": "string", "description": "Model override for the resolved agent flavor." },
            "cwd": { "type": "string", "description": "Working directory (defaults to this session's)" },
            "directory": { "type": "string", "description": "Working directory for the new session on the target machine (must exist there)" },
            "machine": { "type": "string", "description": "Optional target runner: hub machine id or hostname. Omit to spawn on this host." },
            "effort": { "type": "string", "description": "Effort override (flavor-dependent)." },
            "sessionType": { "type": "string", "enum": ["simple"], "description": "simple (default): the directory is the session's working directory." },
            "permissionMode": { "type": "string", "description": "Permission mode for the new session. Omit for the agent's unattended mode. Pass only to tighten." },
            "waitForReply": { "type": "boolean", "description": "Post the worker's reply into this session when its turn ends (default true). End your turn after calling; do not poll." },
            "item": { "type": ["integer", "string"], "description": "Ledger item (number or id) this worker delivers." },
            "fileIds": { "type": "array", "items": { "type": "string" }, "description": "Optional relayed fileIds to attach to the peer's first task" },
            "filePaths": { "type": "array", "items": { "type": "string" }, "description": "Optional local file paths to upload and attach to the peer's first task" }
        }),
        &["message"],
    )
}

pub fn answer_peer() -> Value {
    object(
        json!({
            "sessionIdPrefix": { "type": "string", "description": "The worker's session id or unique prefix", "minLength": 1 },
            "requestId": { "type": "string", "description": "The request's id, as the notice named it", "minLength": 1 },
            "decision": { "type": "string", "description": "Permission option/decision id (legacy form)" },
            "approve": { "type": "boolean", "description": "A permission prompt: allow it once" },
            "deny": { "type": "boolean", "description": "Refuse a permission prompt, or cancel a question" },
            "answers": { "type": "object", "description": "A question's answers, in the worker agent's own shape" },
            "reason": { "type": "string", "description": "Optional reason attached to the decision" }
        }),
        &["sessionIdPrefix", "requestId"],
    )
}

pub fn empty() -> Value {
    object(json!({}), &[])
}

pub fn session_task() -> Value {
    object(
        json!({
            "action": { "type": "string", "enum": ["list", "create", "pause", "resume", "delete", "run_now"], "description": "list | create | pause | resume | delete | run_now" },
            "taskId": { "type": "string", "description": "Task id or unique prefix (pause / resume / delete / run_now)" },
            "prompt": { "type": "string", "description": "The prompt of a repeating or one-shot task (alias for text)" },
            "schedule": { "type": "string", "description": "Schedule shorthand (e.g. 90m, 2h, 1d or ISO 8601 for a one-shot)" },
            "text": { "type": "string", "description": "The prompt of a repeating or one-shot task" },
            "prompts": { "type": "array", "items": { "type": "string" }, "description": "A queue of prompts, sent one at a time" },
            "every": { "type": "string", "description": "Gap between runs: 90m, 2h, 1d, 1h30m (min 1m, max 30d)" },
            "at": { "type": "string", "description": "One-shot: run once at this time — ISO 8601 or \"in 30m\"" },
            "startAt": { "type": "string", "description": "First run of a repeating / queue task: ISO 8601 or \"in 30m\" (default now)" },
            "maxRuns": { "type": "integer", "description": "Repeating task only: stop after this many sends", "minimum": 1, "maximum": 10000 }
        }),
        &["action"],
    )
}

pub fn bot_task() -> Value {
    object(
        json!({
            "action": { "type": "string", "enum": ["add", "list", "pause", "resume", "delete"], "description": "add | list | pause | resume | delete" },
            "taskId": { "type": "string", "description": "Task id or unique prefix (pause / resume / delete)" },
            "text": { "type": "string", "description": "The prompt of a repeating or one-shot task" },
            "prompts": { "type": "array", "items": { "type": "string" }, "description": "A queue of prompts, sent one at a time" },
            "every": { "type": "string", "description": "Gap between runs: 90m, 2h, 1d, 1h30m (min 1m, max 30d)" },
            "at": { "type": "string", "description": "One-shot: run once at this time — ISO 8601 or \"in 30m\" (not in the past, up to a year ahead)" },
            "startAt": { "type": "string", "description": "First run of a repeating / queue task: ISO 8601 or \"in 30m\" (default now)" },
            "maxRuns": { "type": "integer", "description": "Repeating task only (with every): stop after this many sends" }
        }),
        &["action"],
    )
}

pub fn bot_item() -> Value {
    object(
        json!({
            "action": { "type": "string", "enum": ["add", "set", "ask", "comment", "list", "show", "done"], "description": "add | set | ask | comment | list | show | done" },
            "itemId": { "type": ["integer", "string"], "description": "Item number (#) or item id. Required for set / ask / comment / show / done." },
            "title": { "type": "string", "description": "Short deliverable or decision title (add, set)" },
            "detail": { "type": "string", "description": "Context, scope and what counts as done; the result once it lands" },
            "status": { "type": "string", "enum": ["planned", "working", "waiting", "needs_you", "done", "canceled"], "description": "planned | working | waiting | needs_you | done | canceled (add: planned|working only)" },
            "ask": { "type": "object", "description": "The structured question for your owner (action=ask)", "properties": {
                "question": { "type": "string" },
                "options": { "type": "array", "items": { "type": "string" }, "description": "Choices for the owner; omit for a free-text answer" },
                "recommended": { "type": ["integer", "null"], "description": "Zero-based index into options you recommend" }
            }, "required": ["question"], "additionalProperties": false },
            "workerSessionId": { "type": ["string", "null"], "description": "Session doing this item; null detaches" },
            "snoozeUntil": { "type": ["integer", "null"], "description": "Epoch ms to hide the item until; null clears" },
            "text": { "type": "string", "description": "Comment text (action=comment)" },
            "all": { "type": "boolean", "description": "list: include done and canceled items too" }
        }),
        &["action"],
    )
}

pub fn search() -> Value {
    object(
        json!({
            "query": { "type": "string", "minLength": 1 },
            "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
        }),
        &["query"],
    )
}

pub fn search_files() -> Value {
    object(
        json!({
            "query": { "type": "string", "minLength": 1 },
            "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
        }),
        &["query"],
    )
}

pub fn goal() -> Value {
    object(
        json!({
            "action": { "type": "string", "enum": ["show", "get", "set", "pause", "resume", "clear"] },
            "objective": { "type": "string" },
            "tokenBudget": { "type": "integer", "minimum": 0 }
        }),
        &["action"],
    )
}

pub fn local_read() -> Value {
    object(
        json!({
            "sessionIdPrefix": { "type": "string" },
            "kind": { "type": "string", "enum": ["directory", "files", "git_diff"] },
            "path": { "type": "string" }
        }),
        &["kind"],
    )
}

pub fn skill_lookup() -> Value {
    object(
        json!({
            "name": { "type": "string", "description": "Exact skill name shown by Berry Bot skill autocomplete", "minLength": 1 }
        }),
        &["name"],
    )
}

pub fn display_image() -> Value {
    object(
        json!({
            "path": { "type": "string", "description": "Filesystem path of the local image to display to the human user", "minLength": 1 },
            "title": { "type": "string", "description": "Optional display title or filename shown to the human user" }
        }),
        &["path"],
    )
}

pub fn send_file() -> Value {
    object(
        json!({
            "path": { "type": "string", "description": "Absolute or cwd-relative path of the local file to deliver", "minLength": 1 },
            "title": { "type": "string", "description": "Optional display title shown on the file card" },
            "caption": { "type": "string", "description": "Optional short note shown under the file card" },
            "filename": { "type": "string", "description": "Optional override filename for download" },
            "ttlSeconds": { "type": "integer", "minimum": 0, "description": "Optional retention TTL in seconds (default 30 days)" },
            "displayMode": { "type": "string", "enum": ["auto", "inline", "card"], "description": "Optional presentation mode: auto (inline for video/image/audio, card for other files), inline, or card" },
            "noPoster": { "type": "boolean", "description": "Skip best-effort video poster frame extraction" }
        }),
        &["path"],
    )
}

pub fn file_put() -> Value {
    object(
        json!({
            "path": { "type": "string", "description": "Absolute or cwd-relative path of the local file to upload", "minLength": 1 },
            "filename": { "type": "string", "description": "Optional override filename" },
            "title": { "type": "string", "description": "Optional description/title" },
            "ttlSeconds": { "type": "integer", "minimum": 0, "description": "Optional retention TTL in seconds (default 7 days)" }
        }),
        &["path"],
    )
}

pub fn file_get() -> Value {
    object(
        json!({
            "fileId": { "type": "string", "description": "The Berry Hub fileId to download (e.g. file_...)", "minLength": 1 },
            "out": { "type": "string", "description": "Optional local destination file path or directory (defaults to <cwd>/.berry-received/<filename>)" }
        }),
        &["fileId"],
    )
}

pub fn file_ls() -> Value {
    object(
        json!({
            "sessionId": { "type": "string", "description": "Optional sessionId filter" },
            "purpose": { "type": "string", "description": "Optional purpose filter (user_upload | agent_deliver | peer_relay | inline_media)" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Max files to return (default 50, max 200)" }
        }),
        &[],
    )
}

pub fn ask_user_question() -> Value {
    object(
        json!({
            "prompt": { "type": "string", "minLength": 1 },
            "title": { "type": "string" },
            "options": { "type": "array", "items": { "type": "string" } },
            "multiSelect": { "type": "boolean" }
        }),
        &["prompt"],
    )
}
