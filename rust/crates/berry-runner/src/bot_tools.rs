//! The tools of a bot's home chat (G-05, H-15), served by
//! `berry-runner mcp-bridge --bot <id>`: the ledger (`bot_item`), its
//! schedules (`bot_task`), and the peer tools a bot delegates with. Each
//! call goes to the hub over its REST API with the session's own token: the
//! hub then tells the bot's writes from its owner's, and the rules — who may
//! ask, what closes an item, what a receipt settles on — stay on the hub.
//!
//! A reply from a worker is never waited for here: `ping_peer` and
//! `spawn_peer` register a receipt, and the hub posts the reply into this
//! chat when the worker's turn ends. So a tool call is short, and nothing is
//! lost when this process ends.

use std::path::PathBuf;

use crate::bot_tools_peers::{
    answer_peer, bot_task, inspect_peer, list_peers, ping_peer, spawn_peer,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

/// How long one call to the hub may take.
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
pub(crate) const MIN_INTERVAL_MS: i64 = 60_000;
pub(crate) const MAX_INTERVAL_MS: i64 = 30 * 86_400_000;
pub(crate) const MAX_QUEUE_ITEMS: usize = 50;
pub(crate) const MAX_TEXT_CHARS: usize = 20_000;
pub(crate) const MAX_RUNS: i64 = 10_000;
/// How far ahead a first run may be.
pub(crate) const MAX_AHEAD_MS: i64 = 366 * 86_400_000;
/// A first run may be this much in the past (clock skew).
pub(crate) const START_GRACE_MS: i64 = 60_000;

/// What a tool call has: the hub, this session, and the bot it is the home
/// chat of.
#[derive(Clone)]
pub struct BotBridge {
    pub(crate) hub: String,
    pub(crate) token: String,
    pub(crate) session_id: String,
    pub(crate) bot_id: String,
    pub(crate) bot_name: String,
    pub(crate) cwd: PathBuf,
}

impl BotBridge {
    /// From what the runner put in the bridge's environment. `None` when
    /// this is not a bot's home chat.
    pub fn from_env(cwd: PathBuf) -> Option<Self> {
        let var = |name: &str| {
            std::env::var(name)
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        };
        Some(Self {
            hub: var("BERRY_API_URL")?.trim_end_matches('/').to_string(),
            token: var("BERRY_SESSION_TOKEN")?,
            session_id: var("BERRY_SESSION_ID")?,
            bot_id: var("BERRY_BOT_ID")?,
            bot_name: var("BERRY_BOT_NAME").unwrap_or_default(),
            cwd,
        })
    }

    /// The bot bridge for a transport that builds it in process (Pi's
    /// loopback HTTP), rather than from the bridge's environment.
    pub(crate) fn new(
        hub: String,
        token: String,
        session_id: String,
        bot_id: String,
        bot_name: String,
        cwd: PathBuf,
    ) -> Self {
        Self {
            hub: hub.trim_end_matches('/').to_string(),
            token,
            session_id,
            bot_id,
            bot_name,
            cwd,
        }
    }

    pub fn bot_id(&self) -> &str {
        &self.bot_id
    }

    pub fn bot_name(&self) -> &str {
        &self.bot_name
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }
}

/// The tools, as MCP lists them.
pub fn tool_list() -> Vec<Value> {
    vec![
        tool(
            "bot_item",
            "Your ledger: one item per deliverable and per decision you are responsible for. Bot home chat only. \
             add: when you take work on (title = the deliverable; detail = context and what counts as done); attach \
             the worker session once opened (set workerSessionId). done / set: write the result back into the item \
             (detail) and mark it done when it lands; status working or waiting as work moves. ask: put a decision \
             to your owner — preferences, spending, irreversible actions, what you cannot settle — with the \
             background in detail, the options and your recommendation (at most five open at a time). The owner is \
             notified; their comment comes back as a new message. End your turn after asking. list (open items by \
             default; all=true adds finished), show (detail + event log), comment (a note on the record). Not for \
             todos you finish within this turn.",
            json!({
                "action": {"type": "string", "enum": ["add", "set", "ask", "comment", "list", "show", "done"],
                    "description": "add=set|ask|comment|list|show|done"},
                "itemId": {"type": ["integer", "string"], "description": "Item number (#) or item id. Required for set / ask / comment / show / done."},
                "title": {"type": "string", "description": "Short deliverable or decision title (add, set)"},
                "detail": {"type": "string", "description": "Context, scope and what counts as done; the result once it lands"},
                "status": {"type": "string", "enum": ["planned", "working", "waiting", "needs_you", "done", "canceled"],
                    "description": "planned | working | waiting | needs_you | done | canceled (add: planned|working only)"},
                "ask": {"type": "object", "description": "The structured question for your owner (action=ask)", "properties": {
                    "question": {"type": "string"},
                    "options": {"type": "array", "items": {"type": "string"}, "description": "Choices for the owner; omit for a free-text answer"},
                    "recommended": {"type": ["integer", "null"], "description": "Zero-based index into options you recommend"}
                }, "required": ["question"], "additionalProperties": false},
                "workerSessionId": {"type": ["string", "null"], "description": "Session doing this item; null detaches"},
                "snoozeUntil": {"type": ["integer", "null"], "description": "Epoch ms to hide the item until; null clears"},
                "text": {"type": "string", "description": "Comment text (action=comment)"},
                "all": {"type": "boolean", "description": "list: include done and canceled items too"}
            }),
            &["action"],
        ),
        tool(
            "bot_task",
            "Schedules for this session, run by the hub (it prompts this session when a prompt is due). Bot home \
             chat only. add with every: a repeating prompt (text) or a queue of prompts, each sent intervalMs after \
             the previous one was taken; add with at: a one-shot that runs once at that time (ISO 8601 or \
             \"in 30m\", up to a year ahead) — a normal task with an id, so list / pause / delete work on it. The \
             result names the next run — read it to confirm the schedule. Use this instead of sleeping or \
             polling. On a scheduled run that found nothing new, reply with nothing new; never present a plan as \
             finished work. list / pause / resume / delete by task id.",
            json!({
                "action": {"type": "string", "enum": ["add", "list", "pause", "resume", "delete"], "description": "add=list|pause|resume|delete"},
                "taskId": {"type": "string", "description": "Task id or unique prefix (pause / resume / delete)"},
                "text": {"type": "string", "description": "The prompt of a repeating or one-shot task"},
                "prompts": {"type": "array", "items": {"type": "string"}, "description": "A queue of prompts, sent one at a time"},
                "every": {"type": "string", "description": "Gap between runs: 90m, 2h, 1d, 1h30m (min 1m, max 30d)"},
                "at": {"type": "string", "description": "One-shot: run once at this time — ISO 8601 or \"in 30m\" (not in the past, up to a year ahead)"},
                "startAt": {"type": "string", "description": "First run of a repeating / queue task: ISO 8601 or \"in 30m\" (default now)"},
                "maxRuns": {"type": "integer", "description": "Repeating task only (with every): stop after this many sends"}
            }),
            &["action"],
        ),
        tool(
            "list_peers",
            "Find a specific peer Berry Bot session on the same hub/namespace: id, active, busy/idle, flavor, \
             machine, cwd, name. Active sessions only unless includeInactive. Uses this session's hub \
             credentials - works from runner-spawned agents without being on the hub host. This is a directory, \
             not a recipient list: message only peers tied to your current task: a session the user cited, your \
             Parent, or peers you spawned or were handed off to. Never broadcast to a list of peers - not for \
             status updates, and not to announce exclusive work (simulator, device, port, branch, release). For \
             any other peer, call inspect_peer first to see its machine, cwd, and recent work, and message it \
             only when that work actually conflicts with or depends on yours (e.g. same machine and resource, \
             same checkout). Do not wake inactive peers for FYI, status, or done notes.",
            json!({
                "limit": {"type": "integer", "description": "Max sessions to return (default 30, max 100). Newest updatedAt first."},
                "includeInactive": {"type": "boolean", "description": "Also list inactive sessions (default false: active only). Inactive rows are history, not recipients."}
            }),
            &[],
        ),
        tool(
            "inspect_peer",
            "Read another Berry Bot session (metadata + recent message text) on the same hub/namespace. Fires \
             when the user cites a peer via markdown [title](/sessions/<id>), Copy-reference prose See session \
             \"…\" (/sessions/<id>) for context, or a bare /sessions/<id>. Extract <id> and pass it as \
             sessionIdPrefix. /sessions/<id> is a hub path - do NOT Grep, Glob, or Read it as a local \
             filesystem path. Read-only: does not resume. Shows machine, cwd, and recent work - call it before \
             messaging a peer you are not already working with. Never invent peer titles; always use the \
             /sessions/<uuid> from the citation.",
            json!({
                "sessionIdPrefix": {"type": "string", "description": "Target Berry Bot session id or unique prefix. Prefer full UUID from [title](/sessions/<id>) or Copy-reference. UUID only - no invented titles."},
                "messageLimit": {"type": "integer", "description": "Recent message page size (default 30, max 100). Text snippets only."}
            }),
            &["sessionIdPrefix"],
        ),
        tool(
            "ping_peer",
            "Send a message to another Berry Bot session (peer handoff / nudge). Resolves by session id \
             prefix, then posts on the same hub/namespace. A session whose machine is offline is refused \
             unless wake=true (the message then waits for it). When the user cites a peer via \
             [title](/sessions/<id>), Copy-reference prose See session \"…\" (/sessions/<id>) for context, or a \
             bare /sessions/<id>, extract <id> and pass it as sessionIdPrefix. /sessions/<id> is a hub path - \
             do NOT search the local filesystem for it. Targets another session - not the current chat. Never \
             invent peer titles. Copy [title](/sessions/<uuid>) from the handoff or inspect_peer - UUID is \
             identity; rename is a non-event. Message only peers tied to your current task: a session the user \
             cited, your Parent, or peers you spawned or were handed off to. Never broadcast to a list of peers \
             - not for status updates, and not to announce exclusive work (simulator, device, port, branch, \
             release). For any other peer, call inspect_peer first to see its machine, cwd, and recent work, \
             and message it only when that work actually conflicts with or depends on yours (e.g. same machine \
             and resource, same checkout). Do not wake inactive peers for FYI, status, or done notes.",
            json!({
                "sessionIdPrefix": {"type": "string", "description": "Target Berry Bot session id or unique prefix (not this chat). Prefer full UUID from [title](/sessions/<id>) or Copy-reference. UUID only - no invented titles."},
                "message": {"type": "string", "description": "Message text to deliver to the target session"},
                "deliveryMode": {"type": "string", "enum": ["auto", "queue", "steer"], "description": "auto (default): into the peer's running turn when it has one; otherwise the message waits in its queue or starts its turn. queue: always wait for the turn to end. steer: for a correction the peer needs now; a peer that is not in a turn simply gets the message."},
                "wake": {"type": "boolean", "description": "Accept a peer whose machine is offline; its message waits for it. Default false: such a target is refused and nothing is sent. Set true only when the work you hand off requires that peer."},
                "waitForReply": {"type": "boolean", "description": "Post the peer's reply into this session when its turn ends (default true). End your turn after calling; do not poll."}
            }),
            &["sessionIdPrefix", "message"],
        ),
        tool(
            "spawn_peer",
            "Spawn a new Berry Bot session and deliver a required first user message (the remit). Optional \
             machine selects the target runner (id or hostname from its list); omit to use this host. directory \
             must exist on the target machine (local existence is not required for cross-host spawns). Creates \
             the session, optionally names it, then delivers the remit the way ping_peer does. Returns the new \
             sessionId + name. Same hub/namespace as this session. When agent/model are omitted the worker runs \
             Claude Code on the machine's default model, in the first mode of its agent in which nothing is \
             held for approval (a worker runs unattended); pass permissionMode only to tighten. The remit \
             carries a Parent chip for this session. Never invent peer titles. Copy [title](/sessions/<uuid>) \
             from the handoff or inspect_peer - UUID is identity; rename is a non-event.",
            json!({
                "directory": {"type": "string", "description": "Working directory for the new session on the target machine (must exist there)"},
                "message": {"type": "string", "description": "Required first user message (the remit). Empty spawn is a failed spawn."},
                "name": {"type": "string", "description": "Session display name"},
                "machine": {"type": "string", "description": "Optional target runner: hub machine id or hostname. Omit to spawn on this host."},
                "agent": {"type": "string", "description": "Agent flavor override. When omitted, claude."},
                "model": {"type": "string", "description": "Model override for the resolved agent flavor."},
                "effort": {"type": "string", "description": "Effort override (flavor-dependent)."},
                "sessionType": {"type": "string", "enum": ["simple"], "description": "simple (default): the directory is the session's working directory. The worker makes a worktree itself when it changes a repository."},
                "permissionMode": {"type": "string", "description": "Permission mode for the new session. Omit for the agent's unattended mode. Pass only to tighten."},
                "waitForReply": {"type": "boolean", "description": "Post the worker's reply into this session when its turn ends (default true). End your turn after calling; do not poll."},
                "item": {"type": ["integer", "string"], "description": "Ledger item (number or id) this worker delivers. The new session is attached as its worker."}
            }),
            &["directory", "message"],
        ),
        tool(
            "answer_peer",
            "Answer a request one of your workers is waiting on: approve or deny a permission prompt, or \
             answer (or cancel) its question. The request is told to you as a message and listed under \
             \"Needs you\". Decide only what is yours: never approve deleting, overwriting, force-pushing, \
             merging or spending on your owner's behalf — put that to them (bot_item ask) instead.",
            json!({
                "sessionIdPrefix": {"type": "string", "description": "The worker's session id or unique prefix"},
                "requestId": {"type": "string", "description": "The request's id, as the notice named it"},
                "approve": {"type": "boolean", "description": "A permission prompt: allow it once"},
                "deny": {"type": "boolean", "description": "Refuse a permission prompt, or cancel a question"},
                "answers": {"type": "object", "description": "A question's answers, in the worker agent's own shape"}
            }),
            &["sessionIdPrefix", "requestId"],
        ),
        tool(
            "notify",
            "Send your owner a notification through the hub's configured channels (webhook / Telegram / \
             ServerChan). Use it sparingly for something they should know now — a finished long task, a blocker \
             needing their decision — not for routine progress. Pass a short title and the message.",
            json!({
                "message": {"type": "string", "description": "The notification message"},
                "title": {"type": "string", "description": "Short notification title (optional)"}
            }),
            &["message"],
        ),
    ]
}

fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    let mut schema = Map::new();
    schema.insert("type".into(), json!("object"));
    schema.insert("properties".into(), properties);
    if !required.is_empty() {
        schema.insert("required".into(), json!(required));
    }
    schema.insert("additionalProperties".into(), json!(false));
    json!({"name": name, "description": description, "inputSchema": schema})
}

/// Whether `name` is one of the bot tools.
pub fn is_bot_tool(name: &str) -> bool {
    matches!(
        name,
        "bot_item"
            | "bot_task"
            | "list_peers"
            | "inspect_peer"
            | "ping_peer"
            | "spawn_peer"
            | "answer_peer"
            | "notify"
    )
}

/// Call one of the tools. The answer is an MCP tool result.
pub async fn call(bridge: &BotBridge, name: &str, arguments: &Value) -> Value {
    let out = match name {
        "bot_item" => bot_item(bridge, arguments).await,
        "bot_task" => bot_task(bridge, arguments).await,
        "list_peers" => list_peers(bridge, arguments).await,
        "inspect_peer" => inspect_peer(bridge, arguments).await,
        "ping_peer" => ping_peer(bridge, arguments).await,
        "spawn_peer" => spawn_peer(bridge, arguments).await,
        "answer_peer" => answer_peer(bridge, arguments).await,
        "notify" => notify(bridge, arguments).await,
        other => Err(format!("Unknown tool: {other}")),
    };
    match out {
        Ok(text) => ok(text),
        Err(message) => fail(format!("{name} failed: {message}")),
    }
}

/// Send the owner a notification through the hub's channels. The session-tools
/// notify route admits the bot's session token (a bot home chat is a session).
async fn notify(bridge: &BotBridge, arguments: &Value) -> Result<String, String> {
    let message = arguments
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .ok_or("message must not be empty")?;
    let mut body = json!({ "message": message });
    if let Some(title) = arguments
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        body["title"] = json!(title);
    }
    let resp = bridge
        .request(
            reqwest::Method::POST,
            "/api/v1/session-tools/notify",
            Some(&body),
        )
        .await
        .map_err(String::from)?;
    if resp.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok("Notification sent.".to_string())
    } else {
        Ok(resp
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("Notification not sent.")
            .to_string())
    }
}

// ---------------------------------------------------------------------------
// The hub
// ---------------------------------------------------------------------------

/// What the hub said no with.
pub(crate) struct Refused {
    pub(crate) status: u16,
    pub(crate) message: String,
    /// The hub's own word for it (`title_locked`, `not_your_session`, …),
    /// when it gave one.
    pub(crate) code: String,
}

impl From<Refused> for String {
    fn from(refused: Refused) -> Self {
        refused.to_string()
    }
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.message.is_empty() {
            write!(f, "the hub answered HTTP {}", self.status)
        } else {
            write!(f, "{}", self.message)
        }
    }
}

pub(crate) fn text_of(value: &Value) -> String {
    value
        .get("error")
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .or_else(|| value.get("message").and_then(Value::as_str))
        .unwrap_or_default()
        .to_string()
}

/// The hub's code of an error body: under `error`, or at the top.
pub(crate) fn code_of(value: &Value) -> String {
    value
        .get("error")
        .and_then(|error| error.get("code"))
        .and_then(Value::as_str)
        .or_else(|| value.get("code").and_then(Value::as_str))
        .unwrap_or_default()
        .to_string()
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .build()
        .unwrap_or_default()
}

/// One call to the hub's REST API with a session's token, as every tool of
/// the bridge makes it (the bot's tools and the session's own).
pub(crate) async fn hub_request(
    hub: &str,
    token: &str,
    method: reqwest::Method,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, Refused> {
    let mut request = client()
        .request(method, format!("{hub}{path}"))
        .bearer_auth(token);
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request.send().await.map_err(|err| Refused {
        status: 0,
        message: match err.status() {
            Some(status) => format!("the hub answered HTTP {status}"),
            None => format!("the hub could not be reached ({err})"),
        },
        code: String::new(),
    })?;
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    let value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if (200..300).contains(&status) {
        return Ok(value);
    }
    Err(Refused {
        status,
        message: text_of(&value),
        code: code_of(&value),
    })
}

impl BotBridge {
    async fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, Refused> {
        hub_request(&self.hub, &self.token, method, path, body).await
    }

    pub(crate) async fn get(&self, path: &str) -> Result<Value, Refused> {
        self.request(reqwest::Method::GET, path, None).await
    }

    pub(crate) async fn post(&self, path: &str, body: Value) -> Result<Value, Refused> {
        self.request(reqwest::Method::POST, path, Some(&body)).await
    }

    pub(crate) async fn patch(&self, path: &str, body: Value) -> Result<Value, Refused> {
        self.request(reqwest::Method::PATCH, path, Some(&body))
            .await
    }

    pub(crate) async fn delete(&self, path: &str) -> Result<Value, Refused> {
        self.request(reqwest::Method::DELETE, path, None).await
    }

    pub(crate) fn items_path(&self) -> String {
        format!("/api/v1/bots/{}/items", enc(&self.bot_id))
    }

    /// The bot's items, newest first.
    async fn items(&self) -> Result<Vec<Value>, Refused> {
        let list = self.get(&self.items_path()).await?;
        let mut items: Vec<Value> = list
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        items.sort_by_key(|item| -number_of(item, "number").unwrap_or(0));
        Ok(items)
    }

    /// The item a tool argument names: its number (`3`, `#3`) or its id.
    pub(crate) async fn find_item(&self, reference: &str) -> Result<Option<Value>, Refused> {
        let items = self.items().await?;
        Ok(items.into_iter().find(|item| {
            item.get("id").and_then(Value::as_str) == Some(reference)
                || item
                    .get("number")
                    .and_then(Value::as_i64)
                    .is_some_and(|number| number.to_string() == reference.trim_start_matches('#'))
        }))
    }
}

pub(crate) fn enc(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

pub(crate) fn arg<'a>(arguments: &'a Value, name: &str) -> Option<&'a Value> {
    arguments.get(name).filter(|value| !value.is_null())
}

pub(crate) fn arg_text(arguments: &Value, name: &str) -> Option<String> {
    arg(arguments, name)
        .and_then(|value| match value {
            Value::String(text) => Some(text.trim().to_string()),
            Value::Number(number) => Some(number.to_string()),
            _ => None,
        })
        .filter(|text| !text.is_empty())
}

pub(crate) fn arg_bool(arguments: &Value, name: &str) -> Option<bool> {
    arg(arguments, name).and_then(Value::as_bool)
}

/// `itemId` as given: a number or a string, `#3` like `3`.
fn item_reference(arguments: &Value) -> Result<String, String> {
    match arg(arguments, "itemId") {
        Some(Value::Number(number)) if number.as_i64().is_some_and(|n| n > 0) => {
            Ok(number.to_string())
        }
        Some(Value::String(text)) if !text.trim().is_empty() => {
            Ok(text.trim().trim_start_matches('#').to_string())
        }
        _ => Err("itemId is required".to_string()),
    }
}

/// The fields a tool was given besides the ones named.
fn extra_fields(arguments: &Value, allowed: &[&str]) -> Vec<String> {
    arguments
        .as_object()
        .map(|map| {
            map.keys()
                .filter(|key| !allowed.contains(&key.as_str()))
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn refuse_extras(
    arguments: &Value,
    allowed: &[&str],
    message: &str,
) -> Result<(), String> {
    if extra_fields(arguments, allowed).is_empty() {
        Ok(())
    } else {
        Err(message.to_string())
    }
}

pub(crate) fn number_of(value: &Value, field: &str) -> Option<i64> {
    value.get(field).and_then(Value::as_i64)
}

pub(crate) fn string_of<'a>(value: &'a Value, field: &str) -> Option<&'a str> {
    value.get(field).and_then(Value::as_str)
}

/// The plain text of a message's content.
pub(crate) fn message_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Object(_) | Value::Array(_) => {
            let mut parts = Vec::new();
            collect_text(content, &mut parts);
            parts.join("\n")
        }
        _ => String::new(),
    }
}

fn collect_text(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(text) => {
            if !text.trim().is_empty() {
                out.push(text.trim().to_string());
            }
        }
        Value::Array(items) => items.iter().for_each(|item| collect_text(item, out)),
        Value::Object(map) => {
            if let Some(text @ Value::String(_)) = map.get("text") {
                collect_text(text, out);
            }
            for (key, child) in map {
                if key != "text" && (child.is_array() || child.is_object()) {
                    collect_text(child, out);
                }
            }
        }
        _ => {}
    }
}

pub(crate) fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn cut(text: &str, max: usize) -> String {
    let mut out: String = text.chars().take(max).collect();
    if text.chars().count() > max {
        out.push('…');
    }
    out
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// `2026-12-28T09:30:00Z`.
pub(crate) fn iso_utc(ms: i64) -> String {
    let seconds = ms.div_euclid(1000);
    let days = seconds.div_euclid(86_400);
    let rest = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rest / 3600,
        (rest % 3600) / 60,
        rest % 60
    )
}

/// Days since 1970-01-01 to a civil date (Howard Hinnant's algorithm).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 } as i64;
    let doy = (153 * mp + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn is_leap(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap(year) => 29,
        2 => 28,
        _ => 0,
    }
}

/// How far this machine's clock is east of UTC at `ms` (seconds).
#[cfg(unix)]
fn utc_offset_seconds(ms: i64) -> i64 {
    let seconds = (ms / 1000) as libc::time_t;
    // SAFETY: `localtime_r` writes into the provided zeroed record only.
    unsafe {
        let mut local: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&seconds, &mut local).is_null() {
            return 0;
        }
        local.tm_gmtoff as i64
    }
}

#[cfg(not(unix))]
fn utc_offset_seconds(_ms: i64) -> i64 {
    0
}

/// `90m`, `2h`, `1d`, `1h30m`: the gap in ms.
pub fn parse_duration_ms(text: &str) -> Option<i64> {
    let text: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    let text = text.to_lowercase();
    if text.is_empty() || text.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let unit_ms = |unit: &str| match unit {
        "ms" => Some(1),
        "s" => Some(1_000),
        "m" => Some(60_000),
        "h" => Some(3_600_000),
        "d" => Some(86_400_000),
        "w" => Some(7 * 86_400_000),
        _ => None,
    };
    let mut total = 0i64;
    let mut rest = text.as_str();
    while !rest.is_empty() {
        let digits = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        if digits == 0 {
            return None;
        }
        let (number, tail) = rest.split_at(digits);
        let number: i64 = number.parse().ok()?;
        let unit_len = tail.chars().take_while(|c| c.is_ascii_alphabetic()).count();
        if unit_len == 0 {
            return None;
        }
        let (unit, tail) = tail.split_at(unit_len);
        total = total.checked_add(number.checked_mul(unit_ms(unit)?)?)?;
        rest = tail;
    }
    (total > 0).then_some(total)
}

/// `1h30m`, `2d`, `45s`.
pub fn humanize_duration(ms: i64) -> String {
    let ms = ms.max(0);
    let units: [(&str, i64); 6] = [
        ("w", 7 * 86_400_000),
        ("d", 86_400_000),
        ("h", 3_600_000),
        ("m", 60_000),
        ("s", 1_000),
        ("ms", 1),
    ];
    let mut left = ms;
    let mut out = String::new();
    for (name, size) in units {
        if left >= size {
            let count = left / size;
            left %= size;
            out.push_str(&format!("{count}{name}"));
        }
    }
    if out.is_empty() {
        out.push_str("0s");
    }
    out
}

/// A full ISO 8601 moment, with an offset or `Z` — or none of it, for
/// anything else.
fn parse_iso(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    let digits = |from: usize, count: usize| -> Option<i64> {
        let part = text.get(from..from + count)?;
        if part.bytes().all(|b| b.is_ascii_digit()) {
            part.parse().ok()
        } else {
            None
        }
    };
    if bytes.len() < 16
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !(bytes[10] == b'T' || bytes[10] == b' ')
        || bytes[13] != b':'
    {
        return None;
    }
    let year = digits(0, 4)?;
    let month = digits(5, 2)? as u32;
    let day = digits(8, 2)? as u32;
    let hour = digits(11, 2)?;
    let minute = digits(14, 2)?;
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
    {
        return None;
    }
    let mut at = 16;
    let mut second = 0;
    if bytes.get(at) == Some(&b':') {
        second = digits(17, 2)?;
        if second > 60 {
            return None;
        }
        at = 19;
        if bytes.get(at) == Some(&b'.') {
            at += 1;
            while at < bytes.len() && bytes[at].is_ascii_digit() {
                at += 1;
            }
        }
    }
    let offset = match bytes.get(at) {
        None | Some(b'Z') => 0,
        Some(sign @ (b'+' | b'-')) => {
            let hours = digits(at + 1, 2)?;
            let minutes = if bytes.get(at + 3) == Some(&b':') {
                digits(at + 4, 2)?
            } else {
                digits(at + 3, 2)?
            };
            let offset = hours * 3600 + minutes * 60;
            if *sign == b'-' { -offset } else { offset }
        }
        _ => return None,
    };
    Some(
        (days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second - offset)
            * 1000,
    )
}

/// A moment as a person writes it: ISO 8601, a bare date (midnight here),
/// `in 30m`, `+1h`, or a bare duration from now.
pub fn parse_point_in_time(text: &str, now: i64) -> Option<i64> {
    let text = text.trim();
    if text.is_empty() || text.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    if let Some(at) = parse_iso(text) {
        return Some(at);
    }
    let lower = text.to_lowercase();
    let relative = lower
        .strip_prefix("in ")
        .or_else(|| lower.strip_prefix('+'))
        .map(str::trim);
    if let Some(relative) = relative
        && let Some(ms) = parse_duration_ms(relative)
    {
        return Some(now + ms);
    }
    if let Some(ms) = parse_duration_ms(&lower) {
        return Some(now + ms);
    }
    // A bare date: midnight on this machine's clock.
    let bytes = text.as_bytes();
    if bytes.len() == 10 && bytes[4] == b'-' && bytes[7] == b'-' {
        let year: i64 = text[0..4].parse().ok()?;
        let month: u32 = text[5..7].parse().ok()?;
        let day: u32 = text[8..10].parse().ok()?;
        if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
            return None;
        }
        let midnight = days_from_civil(year, month, day) * 86_400_000;
        return Some(midnight - utc_offset_seconds(midnight) * 1000);
    }
    None
}

/// `<ISO> (in 30m)` / `<ISO> (overdue by 2h)` / `<ISO> (now)`.
pub(crate) fn format_when(ms: i64, now: i64) -> String {
    let distance = ms - now;
    let note = if distance.abs() < 60_000 {
        "now".to_string()
    } else if distance > 0 {
        format!("in {}", humanize_duration(distance))
    } else {
        format!("overdue by {}", humanize_duration(-distance))
    };
    format!("{} ({note})", iso_utc(ms))
}

fn uuid() -> String {
    use sha2::{Digest, Sha256};
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let count = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let digest = Sha256::digest(format!("{nanos}-{}-{count}", std::process::id()).as_bytes());
    let hex = hex::encode(digest);
    format!(
        "{}-{}-4{}-8{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[13..16],
        &hex[17..20],
        &hex[20..32]
    )
}

pub(crate) fn ping_local_id() -> String {
    format!("ping-peer-{}", uuid())
}

// ---------------------------------------------------------------------------
//bot_item
// ---------------------------------------------------------------------------

fn ok(text: String) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": false})
}

fn fail(text: String) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": true})
}

pub(crate) fn ask_of(item: &Value) -> Option<&Value> {
    item.get("ask").filter(|ask| ask.is_object())
}

/// `#3 [working] Title (worker=ab12cd34; snoozed until …)`.
pub(crate) fn item_line(item: &Value, now: i64) -> String {
    let number = number_of(item, "number").unwrap_or(0);
    let status = string_of(item, "status").unwrap_or("planned");
    let title = string_of(item, "title").unwrap_or("");
    let line = format!("#{number} [{status}] {title}");
    let mut marks = Vec::new();
    if let Some(worker) = string_of(item, "workerSessionId") {
        let short: String = worker.chars().take(8).collect();
        marks.push(format!("worker={short}"));
    }
    if let Some(until) = number_of(item, "snoozedUntil")
        && status != "needs_you"
    {
        marks.push(format!("snoozed until {}", format_when(until, now)));
    }
    if status == "needs_you"
        && let Some(question) = ask_of(item)
            .and_then(|ask| ask.get("question"))
            .and_then(Value::as_str)
    {
        marks.push(format!("waiting on owner: {question}"));
    }
    if marks.is_empty() {
        line
    } else {
        format!("{line} ({})", marks.join("; "))
    }
}

fn format_ask(ask: &Value) -> String {
    let question = ask.get("question").and_then(Value::as_str).unwrap_or("");
    let mut out = format!("ask: {question}");
    let options = ask
        .get("options")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !options.is_empty() {
        let labels: Vec<String> = options
            .iter()
            .enumerate()
            .map(|(index, option)| {
                format!(
                    "({index}) {}",
                    option.get("label").and_then(Value::as_str).unwrap_or("")
                )
            })
            .collect();
        out.push_str(&format!("\n  options: {}", labels.join("  ")));
        if let Some(recommended) = ask.get("recommended").and_then(Value::as_i64) {
            if let Some(option) = options.get(recommended as usize) {
                out.push_str(&format!(
                    "\n  recommended: ({recommended}) {}",
                    option.get("label").and_then(Value::as_str).unwrap_or("")
                ));
            }
        }
    }
    out
}

pub(crate) fn indent(text: &str, by: &str) -> String {
    text.lines()
        .map(|line| format!("{by}{line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

async fn bot_item(bridge: &BotBridge, arguments: &Value) -> Result<String, String> {
    let action = arg_text(arguments, "action").ok_or("action is required")?;
    let now = now_ms();
    let from = json!({"fromSessionId": bridge.session_id});
    match action.as_str() {
        "list" => {
            refuse_extras(
                arguments,
                &["action", "all"],
                "action=list only accepts all",
            )?;
            let all = arg_bool(arguments, "all").unwrap_or(false);
            let items = bridge.items().await?;
            let open: Vec<&Value> = items
                .iter()
                .filter(|item| !matches!(string_of(item, "status"), Some("done" | "canceled")))
                .collect();
            if items.is_empty() {
                return Ok("No items.".to_string());
            }
            if !all {
                if open.is_empty() {
                    return Ok(format!(
                        "No open items ({} finished; use all=true to see them).",
                        items.len()
                    ));
                }
                let mut out = format!("{} open item(s):", open.len());
                for item in open {
                    out.push_str(&format!("\n  {}", item_line(item, now)));
                }
                return Ok(out);
            }
            let mut out = format!("{} item(s), {} open:", items.len(), open.len());
            for item in &items {
                out.push_str(&format!("\n  {}", item_line(item, now)));
            }
            Ok(out)
        }
        "add" => {
            refuse_extras(
                arguments,
                &["action", "title", "detail", "status", "workerSessionId"],
                "action=add takes title, detail, status, workerSessionId only",
            )?;
            let title = arg_text(arguments, "title").ok_or("title is required for action=add")?;
            let status = arg_text(arguments, "status");
            if let Some(status) = &status
                && !matches!(status.as_str(), "planned" | "working")
            {
                return Err(
                    "a new item starts as planned or working; use set to move it later".into(),
                );
            }
            let mut body = Map::new();
            body.insert("title".into(), json!(title));
            for key in ["detail", "status", "workerSessionId"] {
                if let Some(value) = arg(arguments, key) {
                    body.insert(key.into(), value.clone());
                }
            }
            body.extend(from.as_object().cloned().unwrap_or_default());
            let made = bridge
                .post(&bridge.items_path(), Value::Object(body))
                .await?;
            Ok(format!("Created {}", item_line(&made["item"], now)))
        }
        "set" | "done" => {
            let reference = item_reference(arguments)?;
            let allowed: &[&str] = if action == "done" {
                &["action", "itemId", "detail"]
            } else {
                &[
                    "action",
                    "itemId",
                    "title",
                    "detail",
                    "status",
                    "workerSessionId",
                    "snoozeUntil",
                ]
            };
            if action == "done" {
                refuse_extras(
                    arguments,
                    allowed,
                    "action=done takes itemId and an optional detail (the result) only",
                )?;
            } else {
                refuse_extras(
                    arguments,
                    allowed,
                    "action=set takes title, detail, status, workerSessionId, snoozeUntil only",
                )?;
            }
            let item = bridge
                .find_item(&reference)
                .await?
                .ok_or_else(|| format!("no item {reference}"))?;
            let mut body = Map::new();
            for key in [
                "title",
                "detail",
                "status",
                "workerSessionId",
                "snoozeUntil",
            ] {
                if let Some(value) = arg(arguments, key) {
                    body.insert(key.into(), value.clone());
                }
            }
            if action == "done" {
                body.insert("status".into(), json!("done"));
            } else if body.len() == 0 {
                return Err(
                    "action=set needs at least one of title, detail, status, workerSessionId, snoozeUntil".into(),
                );
            }
            if string_of(&Value::Object(body.clone()), "status") == Some("needs_you") {
                return Err(
                    "needs_you is set by action=ask (the item needs a question); use waiting for work held by someone else".into(),
                );
            }
            body.extend(from.as_object().cloned().unwrap_or_default());
            let path = format!(
                "{}/{}",
                bridge.items_path(),
                enc(string_of(&item, "id").unwrap_or(&reference))
            );
            let made = bridge.patch(&path, Value::Object(body)).await?;
            Ok(format!("Updated {}", item_line(&made["item"], now)))
        }
        "ask" => {
            let reference = item_reference(arguments)?;
            refuse_extras(
                arguments,
                &["action", "itemId", "ask", "detail"],
                "action=ask takes itemId, ask and detail only (detail carries the background)",
            )?;
            let item = bridge
                .find_item(&reference)
                .await?
                .ok_or_else(|| format!("no item {reference}"))?;
            let ask = arg(arguments, "ask")
                .filter(|ask| ask.is_object())
                .ok_or("ask { question, options?, recommended? } is required for action=ask")?;
            let question = ask
                .get("question")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|q| !q.is_empty())
                .ok_or("ask.question is required")?;
            if question.chars().count() > 2000 {
                return Err("ask.question must be at most 2000 characters".into());
            }
            let mut normalized = Map::new();
            normalized.insert("question".into(), json!(question));
            let options: Vec<Value> = ask
                .get("options")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if !options.is_empty() {
                if options.len() > 8 {
                    return Err("ask.options accepts at most 8 options".into());
                }
                let mut labels = Vec::new();
                for (index, option) in options.iter().enumerate() {
                    let label = option
                        .as_str()
                        .map(str::trim)
                        .filter(|l| !l.is_empty())
                        .ok_or_else(|| format!("ask.options[{index}] must not be blank"))?;
                    if label.chars().count() > 200 {
                        return Err(format!(
                            "ask.options[{index}] must be at most 200 characters"
                        ));
                    }
                    labels.push(json!({"label": label}));
                }
                normalized.insert("options".into(), Value::Array(labels));
            }
            if let Some(recommended) = ask.get("recommended").filter(|r| !r.is_null()) {
                let index = recommended
                    .as_u64()
                    .ok_or("ask.recommended must be a zero-based option index")?;
                if options.is_empty() {
                    return Err("ask.recommended needs ask.options".into());
                }
                if index as usize >= options.len() {
                    return Err(format!(
                        "ask.recommended={index} is out of range for {} option(s)",
                        options.len()
                    ));
                }
                normalized.insert("recommended".into(), json!(index));
            }
            let id = string_of(&item, "id").unwrap_or(&reference).to_string();
            let path = format!("{}/{}", bridge.items_path(), enc(&id));
            // The background travels in the item's detail: set first, so
            // the owner sees it with the question.
            if let Some(detail) = arg(arguments, "detail") {
                let mut body = from.as_object().cloned().unwrap_or_default();
                body.insert("detail".into(), detail.clone());
                bridge.patch(&path, Value::Object(body)).await?;
            }
            let mut body = normalized;
            body.extend(from.as_object().cloned().unwrap_or_default());
            let made = bridge
                .post(&format!("{path}/ask"), Value::Object(body))
                .await?;
            let item = &made["item"];
            let mut out = format!("{} — waiting on your owner", item_line(item, now));
            if let Some(ask) = ask_of(item) {
                out.push_str(&format!("\n{}", indent(&format_ask(ask), "  ")));
            }
            out.push_str(
                "\nThe owner is notified; their comment comes back as a new message and the item returns to working. End your turn now.",
            );
            Ok(out)
        }
        "comment" => {
            let reference = item_reference(arguments)?;
            refuse_extras(
                arguments,
                &["action", "itemId", "text"],
                "action=comment takes itemId and text only",
            )?;
            let text = arg_text(arguments, "text").ok_or("text is required for action=comment")?;
            let item = bridge
                .find_item(&reference)
                .await?
                .ok_or_else(|| format!("no item {reference}"))?;
            let id = string_of(&item, "id").unwrap_or(&reference).to_string();
            let mut body = from.as_object().cloned().unwrap_or_default();
            body.insert("text".into(), json!(text));
            let made = bridge
                .post(
                    &format!("{}/{}/comments", bridge.items_path(), enc(&id)),
                    Value::Object(body),
                )
                .await?;
            let mut out = format!("Commented on item {reference}");
            if made.get("item").is_some() {
                out.push_str(&format!(" {}", item_line(&made["item"], now)));
            }
            Ok(out)
        }
        "show" => {
            let reference = item_reference(arguments)?;
            refuse_extras(
                arguments,
                &["action", "itemId"],
                "action=show takes itemId only",
            )?;
            let item = bridge
                .find_item(&reference)
                .await?
                .ok_or_else(|| format!("no item {reference}"))?;
            let id = string_of(&item, "id").unwrap_or("").to_string();
            let events = bridge
                .get(&format!("{}/{}/events", bridge.items_path(), enc(&id)))
                .await?;
            let mut out = item_line(&item, now);
            out.push_str(&format!("\n  id: {id}"));
            out.push_str(&format!(
                "\n  worker: {}",
                string_of(&item, "workerSessionId").unwrap_or("(none)")
            ));
            out.push_str(&format!(
                "\n  snoozed until: {}",
                number_of(&item, "snoozedUntil")
                    .map(|until| format_when(until, now))
                    .unwrap_or_else(|| "(none)".into())
            ));
            out.push_str(&format!(
                "\n  updated: {}",
                format_when(number_of(&item, "updatedAt").unwrap_or(now), now)
            ));
            let detail = string_of(&item, "detail").unwrap_or("");
            if !detail.is_empty() {
                out.push_str(&format!("\n  detail:\n{}", indent(detail, "    ")));
            }
            if let Some(ask) = ask_of(&item) {
                out.push_str(&format!("\n{}", indent(&format_ask(ask), "  ")));
            }
            let events: Vec<Value> = events
                .get("events")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            out.push_str(&format!("\n  events ({}):", events.len()));
            if events.is_empty() {
                out.push_str("\n    (none)");
            }
            for event in &events {
                let when = number_of(event, "createdAt")
                    .map(|at| iso_utc(at))
                    .unwrap_or_default();
                out.push_str(&format!(
                    "\n    {when} {} by {}: {}",
                    string_of(event, "kind").unwrap_or(""),
                    string_of(event, "actor").unwrap_or(""),
                    cut(&one_line(string_of(event, "text").unwrap_or("")), 200)
                ));
            }
            Ok(out)
        }
        other => Err(format!(
            "unknown action {other}; use add, set, ask, comment, list, show or done"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bot_tools_peers::{decision_option, stamped_message};

    #[test]
    fn durations_are_read_as_a_person_writes_them() {
        assert_eq!(parse_duration_ms("90m"), Some(90 * 60_000));
        assert_eq!(parse_duration_ms("1h30m"), Some(90 * 60_000));
        assert_eq!(parse_duration_ms("2h"), Some(2 * 3_600_000));
        assert_eq!(parse_duration_ms("1d"), Some(86_400_000));
        assert_eq!(parse_duration_ms("90"), None, "a bare number says no unit");
        assert_eq!(parse_duration_ms("1x"), None);
        assert_eq!(humanize_duration(90 * 60_000), "1h30m");
        assert_eq!(humanize_duration(86_400_000), "1d");
        assert_eq!(humanize_duration(45_000), "45s");
        assert_eq!(humanize_duration(0), "0s");
    }

    #[test]
    fn moments_round_trip_and_relative_ones_count_from_now() {
        for text in [
            "2026-01-15T09:30:00Z",
            "2026-01-15T09:30:00+08:00",
            "2026-12-31T23:59:59-05:00",
        ] {
            let at = parse_point_in_time(text, 0).unwrap_or_else(|| panic!("{text}"));
            assert_eq!(
                parse_point_in_time(&iso_utc(at), 0),
                Some(at),
                "{text} reads back"
            );
        }
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(1_767_225_600_000), "2026-01-01T00:00:00Z");
        assert_eq!(
            parse_point_in_time("2026-02-30", 0),
            None,
            "an impossible date"
        );
        let now = 1_767_225_600_000;
        assert_eq!(parse_point_in_time("in 30m", now), Some(now + 1_800_000));
        assert_eq!(parse_point_in_time("+2h", now), Some(now + 7_200_000));
        assert_eq!(parse_point_in_time("30m", now), Some(now + 1_800_000));
        assert_eq!(
            parse_point_in_time("1767225600000", now),
            None,
            "a bare number is not a moment"
        );
        // A bare date is midnight on this machine's clock.
        let midnight = parse_point_in_time("2026-01-15", now).unwrap();
        assert_eq!(
            midnight + utc_offset_seconds(midnight) * 1000,
            1_768_435_200_000
        );
        assert_eq!(format_when(now, now), "2026-01-01T00:00:00Z (now)");
        assert_eq!(
            format_when(now + 3_600_000, now),
            "2026-01-01T01:00:00Z (in 1h)"
        );
        assert_eq!(
            format_when(now - 7_200_000, now),
            "2025-12-31T22:00:00Z (overdue by 2h)"
        );
    }

    #[test]
    fn a_ledger_line_says_what_the_item_is_and_what_waits_on_it() {
        let now = 1_767_225_600_000;
        let item = json!({"id": "i1", "number": 3, "title": "Pick a branch", "status": "working",
            "workerSessionId": "sess-worker-1234", "snoozedUntil": null, "ask": null});
        assert_eq!(
            item_line(&item, now),
            "#3 [working] Pick a branch (worker=sess-wor)"
        );
        let asked = json!({"id": "i2", "number": 4, "title": "Which?", "status": "needs_you",
            "ask": {"question": "main or release?", "options": [{"label": "main"}, {"label": "release"}], "recommended": 1}});
        assert_eq!(
            item_line(&asked, now),
            "#4 [needs_you] Which? (waiting on owner: main or release?)"
        );
        assert_eq!(
            format_ask(&asked["ask"]),
            "ask: main or release?\n  options: (0) main  (1) release\n  recommended: (1) release"
        );
    }

    #[test]
    fn a_decision_picks_the_option_that_says_so() {
        let request = json!({"requestId": "r1", "title": "Bash", "options": [
            {"optionId": "o-reject", "kind": "reject_once"},
            {"optionId": "o-allow", "kind": "allow_once"}
        ]});
        assert_eq!(decision_option(&request, true), "o-allow");
        assert_eq!(decision_option(&request, false), "o-reject");
        assert_eq!(
            decision_option(&json!({"requestId": "r2"}), true),
            "allow_once"
        );
    }

    #[test]
    fn a_remit_carries_its_parent_and_the_worker_contract() {
        let bridge = BotBridge {
            hub: "https://hub.example".into(),
            token: String::new(),
            session_id: "sess-home-1".into(),
            bot_id: "bot-1".into(),
            bot_name: "Robin".into(),
            cwd: PathBuf::from("."),
        };
        let text = stamped_message(&bridge, "Write the notes.");
        assert!(text.starts_with(
            "## Parent\n- Orchestrator chip (mandatory): [Robin](/sessions/sess-home-1)\n"
        ));
        assert!(text.contains("\n\nWrite the notes.\n\n## Worker contract\n\nYou are a worker opened by Berry Bot coordinator \"Robin\" (id bot-1)."));
        // A fence left open is closed before the contract.
        let fenced = stamped_message(&bridge, "see:\n```sh\nls");
        assert!(fenced.contains("ls\n```\n\n## Worker contract"), "{fenced}");
    }

    #[test]
    fn only_the_bot_tools_are_the_bot_tools() {
        assert!(is_bot_tool("bot_item"));
        assert!(is_bot_tool("answer_peer"));
        assert!(is_bot_tool("notify"));
        assert!(!is_bot_tool("display_image"));
        let names: Vec<String> = tool_list()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap_or_default().to_string())
            .collect();
        assert_eq!(
            names,
            [
                "bot_item",
                "bot_task",
                "list_peers",
                "inspect_peer",
                "ping_peer",
                "spawn_peer",
                "answer_peer",
                "notify"
            ]
        );
        assert!(ping_local_id().starts_with("ping-peer-"));
        assert_ne!(ping_local_id(), ping_local_id());
    }
}
