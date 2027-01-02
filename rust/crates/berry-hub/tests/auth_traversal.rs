//! Berry 2.2 `W0-02` authorization traversal and query-token closeout.
//!
//! The axum router cannot be enumerated at runtime, so this test maintains the
//! complete route inventory and checks it against every `.route("…")` literal
//! in the hub's router modules. With MySQL available it then exercises every
//! route with no credentials, a normal user token, the admin token, and the
//! three agent tool tokens (`session-tools`, `bot-tools`, `worker-tools`),
//! covering the four extractor boundaries (`HumanCaller`, `BotToolCaller`,
//! `SessionToolCaller`, `RunnerCaller`).
//!
//! It also closes the `BERRY_ALLOW_QUERY_TOKEN` compatibility window:
//! `deny` returns 401 for `?token=` on runner/client/terminal WebSockets and
//! the SSE stream (Bearer headers and stream tickets keep working), while
//! `warn` accepts them and increments the observable warning counter.
//!
//! Without `BERRY_TEST_MYSQL_URL` the DB-backed tests skip like the rest of
//! the hub integration suite; the pure route-inventory test always runs.

mod common;

use std::collections::BTreeSet;

use berry_hub::http_guard::{query_token_denials_total, query_token_warnings_total};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const TRAVERSAL_USER: &str = "traversal-user";
const LOGOUT_USER: &str = "traversal-logout";
const PASSWORD: &str = "password123";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Access {
    /// No credentials required; arbitrary non-5xx is fine.
    Public,
    /// Human/admin/user token accepted; every agent tool token is 403.
    Human,
    /// Admin token only; user token and tool tokens are 403.
    Admin,
    /// Model-catalog owner routes: admin only; users get 403 `owner_only`.
    Owner,
    /// Human or `bot-tools`; `session-tools`/`worker-tools` are 403.
    BotOrHuman,
    /// A session-scoped token (`session-tools`/`bot-tools`/`worker-tools`);
    /// human callers are 403.
    SessionTool,
    /// Any valid bearer caller, human or agent tool token.
    AnyCaller,
    /// A user account token; the static admin token is 403.
    UserOnly,
    /// Static admin token or the shared runner token.
    RunnerEnroll,
    /// Relay route with its own live-relay-token authentication.
    Relay,
    /// Runner WebSocket (`RunnerCaller`): only runner credentials.
    RunnerWs,
    /// Client/terminal WebSocket: human credentials only.
    HumanWs,
}

#[derive(Debug, Clone, Copy)]
struct RouteSpec {
    method: &'static str,
    path: &'static str,
    access: Access,
}

use Access::{
    Admin, AnyCaller, BotOrHuman, Human, HumanWs, Owner, Public, Relay, RunnerEnroll, RunnerWs,
    SessionTool, UserOnly,
};

macro_rules! routes {
    ($(($method:literal, $path:literal, $access:ident)),+ $(,)?) => {
        &[
            $(RouteSpec {
                method: $method,
                path: $path,
                access: Access::$access,
            }),+
        ]
    };
}

const ROUTES: &[RouteSpec] = routes![
    // http.rs core
    ("GET", "/health", Public),
    ("GET", "/api/v1/version", Public),
    ("POST", "/api/v1/sessions/{id}/restart", Human),
    ("POST", "/api/v1/sessions/{id}/force-stop", Human),
    ("POST", "/api/v1/sessions/{id}/clear", Human),
    ("GET", "/api/v1/commands/{command_id}", Human),
    ("GET", "/api/v1/sessions/{id}/timeline", Human),
    ("POST", "/api/v1/sessions/{id}/prompt", BotOrHuman),
    ("POST", "/api/v1/sessions/{id}/cancel", Human),
    ("GET", "/api/v1/sessions/{id}/queue", Human),
    ("POST", "/api/v1/sessions/{id}/messages/states", Human),
    (
        "POST",
        "/api/v1/sessions/{id}/queue/{client_message_id}/cancel",
        Human
    ),
    (
        "POST",
        "/api/v1/sessions/{id}/queue/{client_message_id}/steer",
        BotOrHuman
    ),
    ("GET", "/api/v1/sessions/{id}/tasks", BotOrHuman),
    ("POST", "/api/v1/sessions/{id}/tasks", BotOrHuman),
    ("GET", "/api/v1/sessions/{id}/tasks/history", BotOrHuman),
    ("PATCH", "/api/v1/sessions/{id}/tasks/{task_id}", BotOrHuman),
    (
        "DELETE",
        "/api/v1/sessions/{id}/tasks/{task_id}",
        BotOrHuman
    ),
    (
        "POST",
        "/api/v1/sessions/{id}/tasks/{task_id}/run",
        BotOrHuman
    ),
    ("GET", "/api/v1/session-tasks", BotOrHuman),
    ("PATCH", "/api/v1/session-tasks/{task_id}", BotOrHuman),
    ("DELETE", "/api/v1/session-tasks/{task_id}", BotOrHuman),
    (
        "POST",
        "/api/v1/sessions/{id}/permissions/{request_id}",
        BotOrHuman
    ),
    (
        "POST",
        "/api/v1/sessions/{id}/questions/{request_id}",
        BotOrHuman
    ),
    ("GET", "/api/v1/bootstrap", Public),
    ("GET", "/api/v1/features", Human),
    ("GET", "/api/v1/hub/settings", Human),
    ("PUT", "/api/v1/hub/settings", Admin),
    ("GET", "/api/v1/hub/audit", Admin),
    ("GET", "/api/v1/agent/directory", Admin),
    ("POST", "/api/v1/bind/codes", UserOnly),
    ("GET", "/api/v1/bind/codes/{code}", Human),
    ("POST", "/api/v1/bind/complete", Public),
    ("POST", "/api/v1/maintenance/prune", Admin),
    ("GET", "/api/v1/maintenance/status", Admin),
    ("GET", "/api/v1/activity", Human),
    ("GET", "/api/v1/sessions/{id}/observations", Human),
    ("POST", "/api/v1/telemetry/events", Human),
    ("GET", "/api/v1/telemetry/events", Admin),
    ("GET", "/api/v1/telemetry/summary", Admin),
    ("POST", "/api/v1/relay/{agent}/{gateway}/{*tail}", Relay),
    ("GET", "/ws/v1/runner", RunnerWs),
    ("GET", "/ws/v1/runner-relay", RunnerWs),
    ("GET", "/ws/v1/client", HumanWs),
    ("GET", "/ws/v1/terminal", HumanWs),
    // http.rs files_router
    ("POST", "/api/v1/files", AnyCaller),
    ("GET", "/api/v1/files", Human),
    ("GET", "/api/v1/files/{id}", Human),
    ("PATCH", "/api/v1/files/{id}", Human),
    ("DELETE", "/api/v1/files/{id}", Human),
    ("GET", "/api/v1/files/{id}/content", Human),
    ("POST", "/api/v1/files/{id}/download-ticket", Human),
    ("POST", "/api/v1/files/{id}/share", Human),
    ("GET", "/api/v1/files/{id}/shares", Human),
    ("DELETE", "/api/v1/files/{id}/share/{share_id}", Human),
    ("GET", "/api/v1/files/{id}/share-audit", Human),
    ("GET", "/s/{token}", Public),
    ("POST", "/api/v1/files/uploads", AnyCaller),
    (
        "PUT",
        "/api/v1/files/uploads/{id}/chunks/{index}",
        AnyCaller
    ),
    ("POST", "/api/v1/files/uploads/{id}/complete", AnyCaller),
    ("DELETE", "/api/v1/files/uploads/{id}", AnyCaller),
    ("GET", "/api/v1/sessions/{id}/scratchlist", Human),
    ("PUT", "/api/v1/sessions/{id}/scratchlist", Human),
    ("POST", "/api/v1/sessions/{id}/files/deliver", Human),
    // metrics
    ("GET", "/metrics", Human),
    // auth_http
    ("POST", "/api/v1/auth/register", Public),
    ("POST", "/api/v1/auth/login", Public),
    ("GET", "/api/v1/auth/me", Human),
    ("POST", "/api/v1/auth/logout", Human),
    ("POST", "/api/v1/auth/logout-all", Human),
    ("POST", "/api/v1/auth/stream-ticket", Human),
    ("POST", "/api/v1/runner/auth/enroll", RunnerEnroll),
    // sessions_http
    ("POST", "/api/v1/sessions", BotOrHuman),
    ("GET", "/api/v1/sessions", BotOrHuman),
    ("GET", "/api/v1/sessions/{id}", BotOrHuman),
    ("PATCH", "/api/v1/sessions/{id}", BotOrHuman),
    ("DELETE", "/api/v1/sessions/{id}", Human),
    ("POST", "/api/v1/sessions/{id}/title-suggestion", Human),
    // agent_profile
    ("GET", "/api/v1/sessions/{id}/agent-profile", Human),
    // fork_http
    ("POST", "/api/v1/sessions/{id}/fork", Human),
    ("POST", "/api/v1/sessions/{id}/rewind", Human),
    ("POST", "/api/v1/sessions/{id}/worktree", Human),
    // messages_http
    ("GET", "/api/v1/sessions/{id}/events", Human),
    ("GET", "/api/v1/sessions/{id}/transcript", Human),
    ("GET", "/api/v1/sessions/{id}/messages", BotOrHuman),
    ("POST", "/api/v1/sessions/{id}/messages/truncate", Human),
    (
        "DELETE",
        "/api/v1/sessions/{id}/messages/{message_id}",
        Human
    ),
    (
        "GET",
        "/api/v1/sessions/{id}/messages/{message_id}/context",
        Human
    ),
    ("POST", "/api/v1/sessions/{id}/read", Human),
    ("GET", "/api/v1/sessions/{id}/read-state", Human),
    ("PUT", "/api/v1/sessions/{id}/read-state", Human),
    // sse_snapshot_http
    ("GET", "/api/v1/sessions/{id}/events/stream", Human),
    ("GET", "/api/v1/sessions/{id}/snapshot", BotOrHuman),
    // search_usage_http
    ("GET", "/api/v1/search", Human),
    ("GET", "/api/v1/sessions/{id}/messages/search", Human),
    ("GET", "/api/v1/usage", Human),
    // mode_goal_http
    ("POST", "/api/v1/sessions/{id}/mode", BotOrHuman),
    ("POST", "/api/v1/sessions/{id}/goal", Human),
    ("POST", "/api/v1/sessions/{id}/plan/approve", Human),
    // machines_http
    ("GET", "/api/v1/machines", BotOrHuman),
    ("GET", "/api/v1/machines/{id}", Human),
    ("PATCH", "/api/v1/machines/{id}", Admin),
    ("GET", "/api/v1/machines/{id}/recovery", Human),
    ("DELETE", "/api/v1/machines/{id}/runner-tokens", Admin),
    ("GET", "/api/v1/models", Human),
    // machine_local
    ("GET", "/api/v1/sessions/{id}/skills", Human),
    ("GET", "/api/v1/sessions/{id}/slash-commands", Human),
    ("GET", "/api/v1/sessions/{id}/directory", Human),
    ("GET", "/api/v1/sessions/{id}/files", Human),
    ("GET", "/api/v1/sessions/{id}/file", Human),
    ("GET", "/api/v1/sessions/{id}/git", Human),
    ("GET", "/api/v1/sessions/{id}/git/numstat", Human),
    ("GET", "/api/v1/sessions/{id}/git/diff", Human),
    ("GET", "/api/v1/sessions/{id}/cursor-chat-store", Human),
    ("GET", "/api/v1/machines/{id}/directory", Human),
    ("GET", "/api/v1/machines/{id}/paths/exists", Human),
    ("POST", "/api/v1/machines/{id}/worktree", Human),
    ("POST", "/api/v1/machines/{id}/restart-runner", Admin),
    ("GET", "/api/v1/machines/{id}/agent-sessions", Human),
    ("POST", "/api/v1/machines/{id}/agent-sessions/import", Human),
    // bots + bots_items
    ("GET", "/api/v1/bots", Human),
    ("POST", "/api/v1/bots", Human),
    ("GET", "/api/v1/bots/{bot_id}", BotOrHuman),
    ("PATCH", "/api/v1/bots/{bot_id}", Human),
    ("DELETE", "/api/v1/bots/{bot_id}", Human),
    ("GET", "/api/v1/bots/{bot_id}/items", BotOrHuman),
    ("POST", "/api/v1/bots/{bot_id}/items", BotOrHuman),
    ("PATCH", "/api/v1/bots/{bot_id}/items/{item_id}", BotOrHuman),
    (
        "POST",
        "/api/v1/bots/{bot_id}/items/{item_id}/ask",
        BotOrHuman
    ),
    (
        "POST",
        "/api/v1/bots/{bot_id}/items/{item_id}/comments",
        BotOrHuman
    ),
    (
        "GET",
        "/api/v1/bots/{bot_id}/items/{item_id}/events",
        BotOrHuman
    ),
    ("GET", "/api/v1/bots/{bot_id}/needs-you", BotOrHuman),
    ("GET", "/api/v1/bots/{bot_id}/workers", BotOrHuman),
    ("POST", "/api/v1/machines/{machine_id}/bot-home", Human),
    // session_tools + peer_tools
    ("PUT", "/api/v1/sessions/{id}/title", AnyCaller),
    ("GET", "/api/v1/session-tools/jobs", SessionTool),
    ("POST", "/api/v1/session-tools/notify", SessionTool),
    ("GET", "/api/v1/session-tools/files", SessionTool),
    ("POST", "/api/v1/session-tools/files/deliver", SessionTool),
    (
        "POST",
        "/api/v1/session-tools/files/{id}/grant",
        SessionTool
    ),
    ("GET", "/api/v1/peer/sessions", AnyCaller),
    ("POST", "/api/v1/peer/sessions", SessionTool),
    ("GET", "/api/v1/peer/sessions/{id}", AnyCaller),
    ("POST", "/api/v1/peer/sessions/{id}/message", AnyCaller),
    // receipts
    ("POST", "/api/v1/sessions/{session_id}/receipts", BotOrHuman),
    // prompt_delivery
    (
        "POST",
        "/api/v1/sessions/{id}/messages/{message_id}/retry",
        Human
    ),
    // drafts
    ("GET", "/api/v1/drafts/sessions", Human),
    ("GET", "/api/v1/sessions/{id}/drafts", Human),
    ("POST", "/api/v1/sessions/{id}/drafts", Human),
    ("PATCH", "/api/v1/sessions/{id}/drafts/{draft_id}", Human),
    ("DELETE", "/api/v1/sessions/{id}/drafts/{draft_id}", Human),
    // session_restarts
    ("GET", "/api/v1/maintenance/session-restarts", Admin),
    ("POST", "/api/v1/maintenance/session-restarts", Admin),
    (
        "GET",
        "/api/v1/maintenance/session-restarts/{run_id}",
        Admin
    ),
    (
        "POST",
        "/api/v1/maintenance/session-restarts/{run_id}/cancel",
        Admin
    ),
    // runner_builds
    ("POST", "/api/v1/runner-builds", Admin),
    ("GET", "/api/v1/runner-builds", Human),
    ("GET", "/api/v1/runner-builds/{id}/content", Admin),
    ("DELETE", "/api/v1/runner-builds/{id}", Admin),
    ("POST", "/api/v1/machines/{id}/upgrade-runner", Admin),
    // devices_http
    ("POST", "/api/v1/devices", Human),
    ("GET", "/api/v1/devices", Human),
    ("DELETE", "/api/v1/devices/{id}", Human),
    // mcp_http
    ("GET", "/api/v1/mcp/catalog", Human),
    ("POST", "/api/v1/mcp/approvals", Human),
    ("POST", "/api/v1/mcp", AnyCaller),
    ("POST", "/api/v1/tools/call", AnyCaller),
    ("GET", "/api/v1/tools/catalog", AnyCaller),
    // push
    ("GET", "/api/v1/push/key", Human),
    ("PUT", "/api/v1/push/subscriptions", Human),
    ("DELETE", "/api/v1/push/subscriptions", Human),
    ("POST", "/api/v1/push/test", Human),
    // notify
    ("GET", "/api/v1/notify/status", Admin),
    ("POST", "/api/v1/notify/host-alert", Admin),
    // notice_planner
    ("POST", "/api/v1/notices/{id}/ack", Human),
    (
        "POST",
        "/api/v1/sessions/{session_id}/notices/{notice_id}/ack",
        Human
    ),
    // model_catalog_http
    ("GET", "/api/v1/model-catalog", Owner),
    ("DELETE", "/api/v1/model-catalog", Owner),
    ("GET", "/api/v1/model-catalog/calls", Owner),
    ("POST", "/api/v1/model-catalog/sources", Owner),
    ("PATCH", "/api/v1/model-catalog/sources/{id}", Owner),
    ("DELETE", "/api/v1/model-catalog/sources/{id}", Owner),
    ("PUT", "/api/v1/model-catalog/sources/{id}/key", Owner),
    ("DELETE", "/api/v1/model-catalog/sources/{id}/key", Owner),
    ("POST", "/api/v1/model-catalog/keys/rotate", Owner),
    ("POST", "/api/v1/model-catalog/models", Owner),
    ("POST", "/api/v1/model-catalog/models/shown", Owner),
    ("PATCH", "/api/v1/model-catalog/models/{id}", Owner),
    ("DELETE", "/api/v1/model-catalog/models/{id}", Owner),
    ("POST", "/api/v1/model-catalog/collect", Owner),
    ("POST", "/api/v1/model-catalog/machines/{id}/collect", Owner),
    ("POST", "/api/v1/model-catalog/machines/{id}/probe", Owner),
    ("DELETE", "/api/v1/model-catalog/machines/{id}", Owner),
    (
        "POST",
        "/api/v1/model-catalog/unreadable/acknowledge",
        Owner
    ),
    ("GET", "/api/v1/model-catalog/usage", Owner),
    ("GET", "/api/v1/model-catalog/budgets", Owner),
    ("PUT", "/api/v1/model-catalog/budgets", Owner),
    ("DELETE", "/api/v1/model-catalog/budgets/{id}", Owner),
    ("GET", "/api/v1/model-catalog/health", Owner),
    ("POST", "/api/v1/sessions/{id}/model", Human),
];

/// Router modules whose `.route("…")` literals the inventory must cover.
const ROUTE_SOURCES: &[(&str, &str)] = &[
    ("http.rs", include_str!("../src/http.rs")),
    ("auth_http.rs", include_str!("../src/auth_http.rs")),
    ("sessions_http.rs", include_str!("../src/sessions_http.rs")),
    ("agent_profile.rs", include_str!("../src/agent_profile.rs")),
    ("fork_http.rs", include_str!("../src/fork_http.rs")),
    ("messages_http.rs", include_str!("../src/messages_http.rs")),
    (
        "sse_snapshot_http.rs",
        include_str!("../src/sse_snapshot_http.rs"),
    ),
    (
        "search_usage_http.rs",
        include_str!("../src/search_usage_http.rs"),
    ),
    (
        "mode_goal_http.rs",
        include_str!("../src/mode_goal_http.rs"),
    ),
    ("machines_http.rs", include_str!("../src/machines_http.rs")),
    ("machine_local.rs", include_str!("../src/machine_local.rs")),
    ("bots.rs", include_str!("../src/bots.rs")),
    ("session_tools.rs", include_str!("../src/session_tools.rs")),
    ("peer_tools.rs", include_str!("../src/peer_tools.rs")),
    ("receipts.rs", include_str!("../src/receipts.rs")),
    (
        "prompt_delivery.rs",
        include_str!("../src/prompt_delivery.rs"),
    ),
    ("drafts.rs", include_str!("../src/drafts.rs")),
    (
        "session_restarts.rs",
        include_str!("../src/session_restarts.rs"),
    ),
    ("runner_builds.rs", include_str!("../src/runner_builds.rs")),
    ("devices_http.rs", include_str!("../src/devices_http.rs")),
    ("mcp_http.rs", include_str!("../src/mcp_http.rs")),
    ("push.rs", include_str!("../src/push.rs")),
    ("notify.rs", include_str!("../src/notify.rs")),
    (
        "notice_planner.rs",
        include_str!("../src/notice_planner.rs"),
    ),
    (
        "model_catalog_http.rs",
        include_str!("../src/model_catalog_http.rs"),
    ),
    ("metrics_http.rs", include_str!("../src/metrics_http.rs")),
    (
        "session_tasks_http.rs",
        include_str!("../src/session_tasks_http.rs"),
    ),
    ("files/mod.rs", include_str!("../src/files/mod.rs")),
];

/// Paths registered through `berry_tools::routes::*` constants (single source
/// of the Hub REST templates). Kept beside the literal extraction so both the
/// constant-registered and literal-registered routes land in the inventory.
fn route_const_path(name: &str) -> Option<&'static str> {
    use berry_tools::routes as r;
    Some(match name {
        "TOOLS_CALL" => r::TOOLS_CALL,
        "TOOLS_CATALOG" => r::TOOLS_CATALOG,
        "MCP_CATALOG" => r::MCP_CATALOG,
        "MCP_APPROVALS" => r::MCP_APPROVALS,
        "MCP" => r::MCP,
        "SESSION_TITLE" => r::SESSION_TITLE,
        "SESSION_TOOL_JOBS" => r::SESSION_TOOL_JOBS,
        "SESSION_TOOL_NOTIFY" => r::SESSION_TOOL_NOTIFY,
        "SESSION_TOOL_FILES" => r::SESSION_TOOL_FILES,
        "SESSION_TOOL_FILES_DELIVER" => r::SESSION_TOOL_FILES_DELIVER,
        "SESSION_TOOL_FILE_GRANT" => r::SESSION_TOOL_FILE_GRANT,
        "PEER_SESSIONS" => r::PEER_SESSIONS,
        "PEER_SESSION" => r::PEER_SESSION,
        "PEER_SESSION_MESSAGE" => r::PEER_SESSION_MESSAGE,
        "SESSION_TASKS" => r::SESSION_TASKS,
        "SESSION_TASK" => r::SESSION_TASK,
        "SESSION_TASK_RUN" => r::SESSION_TASK_RUN,
        "SESSION_PERMISSION" => r::SESSION_PERMISSION,
        "SESSION_QUESTION" => r::SESSION_QUESTION,
        "SESSION_GOAL" => r::SESSION_GOAL,
        "BOT_ITEMS" => r::BOT_ITEMS,
        "MACHINES" => r::MACHINES,
        "SEARCH" => r::SEARCH,
        "SESSION_DIRECTORY" => r::SESSION_DIRECTORY,
        "FILES" => r::FILES,
        "FILES_UPLOADS" => r::FILES_UPLOADS,
        "FILES_UPLOAD_CHUNK" => r::FILES_UPLOAD_CHUNK,
        "FILES_UPLOAD_COMPLETE" => r::FILES_UPLOAD_COMPLETE,
        "FILES_UPLOAD_ABORT" => r::FILES_UPLOAD_ABORT,
        "FILE_CONTENT" => r::FILE_CONTENT,
        _ => return None,
    })
}

fn extract_route_literals(source: &str) -> Vec<String> {
    let mut out = Vec::new();
    let needle = ".route(";
    let const_prefix = "berry_tools::routes::";
    let mut cursor = 0;
    while let Some(relative) = source[cursor..].find(needle) {
        let mut index = cursor + relative + needle.len();
        let bytes = source.as_bytes();
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index < bytes.len() && bytes[index] == b'"' {
            let start = index + 1;
            if let Some(end) = source[start..].find('"') {
                let literal = &source[start..start + end];
                if literal.starts_with("/api/v1")
                    || literal.starts_with("/ws/v1")
                    || literal.starts_with("/s/")
                    || literal == "/health"
                    || literal == "/metrics"
                {
                    out.push(literal.to_string());
                }
                cursor = start + end + 1;
                continue;
            }
        }
        if source[index..].starts_with(const_prefix) {
            let name_start = index + const_prefix.len();
            let name_end = source[name_start..]
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .map(|rel| name_start + rel)
                .unwrap_or(source.len());
            let name = &source[name_start..name_end];
            if let Some(path) = route_const_path(name) {
                out.push(path.to_string());
            }
            cursor = name_end;
            continue;
        }
        cursor += relative + needle.len();
    }
    out
}

#[test]
fn route_inventory_matches_every_registered_router_path() {
    let mut from_source = BTreeSet::new();
    for (name, source) in ROUTE_SOURCES {
        for path in extract_route_literals(source) {
            assert!(
                from_source.insert(path.clone()),
                "{name}: route literal {path} appeared twice in the sources"
            );
        }
    }
    let mut inventory = BTreeSet::new();
    let mut seen = BTreeSet::new();
    for spec in ROUTES {
        assert!(
            seen.insert((spec.method, spec.path)),
            "duplicate route entry {} {}",
            spec.method,
            spec.path
        );
        inventory.insert(spec.path.to_string());
    }

    let missing_from_inventory: Vec<_> = from_source.difference(&inventory).cloned().collect();
    assert!(
        missing_from_inventory.is_empty(),
        "route inventory is missing registered paths: {missing_from_inventory:?}"
    );
    let not_registered: Vec<_> = inventory.difference(&from_source).cloned().collect();
    assert!(
        not_registered.is_empty(),
        "route inventory names paths no router registers: {not_registered:?}"
    );

    // Explicit anchors for the modules named by the W0-02 work item.
    for required in [
        "/api/v1/auth/me",
        "/api/v1/session-tools/jobs",
        "/api/v1/machines",
        "/api/v1/files/uploads",
        "/api/v1/bots",
        "/api/v1/push/key",
        "/api/v1/sessions/{id}/tasks",
        "/api/v1/session-tasks",
        "/api/v1/model-catalog",
        "/ws/v1/runner",
        "/ws/v1/client",
        "/ws/v1/terminal",
        "/api/v1/sessions/{id}/events/stream",
    ] {
        assert!(
            inventory.contains(required),
            "required route {required} missing from the traversal inventory"
        );
    }
}

async fn register_user(client: &Client, hub: &Hub, username: &str, namespace: &str) {
    let (status, body) = http_json(
        client,
        "POST",
        &hub.url("/api/v1/auth/register"),
        Some(CLIENT_TOKEN),
        Some(&json!({
            "username": username,
            "password": PASSWORD,
            "namespace": namespace
        })),
    )
    .await;
    assert_eq!(status, 201, "register {username}: {body}");
}

async fn login(client: &Client, hub: &Hub, username: &str) -> String {
    let (status, body) = http_json(
        client,
        "POST",
        &hub.url("/api/v1/auth/login"),
        None,
        Some(&json!({"username": username, "password": PASSWORD})),
    )
    .await;
    assert_eq!(status, 200, "login {username}: {body}");
    body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

struct Fixture {
    session_id: String,
    user_token: String,
    session_tools_token: String,
    bot_tools_token: String,
    worker_tools_token: String,
    tool_tokens: Vec<(&'static str, String)>,
}

async fn start_hub(db: &TempDb) -> Hub {
    let mut config = test_config(None);
    // The traversal sends hundreds of requests from the same caller; keep the
    // per-caller HTTP limiter out of the way so statuses reflect auth only.
    config.http_rate_limit_per_min = 0;
    config.http_rate_limit_burst = 0;
    Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub")
}

async fn setup_fixture(db: &TempDb, client: &Client) -> (Hub, Fixture) {
    let hub = start_hub(db).await;
    let (status, made) = http_json(
        client,
        "POST",
        &hub.url("/api/v1/sessions"),
        Some(CLIENT_TOKEN),
        Some(&json!({"machineId": "m-auth-traversal", "agent": "claude"})),
    )
    .await;
    assert_eq!(status, 200, "create fixture session: {made}");
    let session_id = made["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    register_user(client, &hub, TRAVERSAL_USER, "ns-traversal").await;
    register_user(client, &hub, LOGOUT_USER, "ns-logout").await;
    let user_token = login(client, &hub, TRAVERSAL_USER).await;

    // Unique per fixture: the hub's short-TTL auth cache is process-global
    // and keyed by token hash, so tests running in parallel must not share
    // tool token strings across their separate temporary databases.
    let session_tools_token = format!("auth-traversal-session-tools-{session_id}");
    let bot_tools_token = format!("auth-traversal-bot-tools-{session_id}");
    let worker_tools_token = format!("auth-traversal-worker-tools-{session_id}");
    let expires_at = Some(berry_hub::state::now_ms() + 3_600_000);
    for (token, scopes) in [
        (
            session_tools_token.as_str(),
            berry_hub::auth::SESSION_TOOLS_SCOPES,
        ),
        (
            bot_tools_token.as_str(),
            berry_hub::auth::SESSION_TOKEN_SCOPES,
        ),
        (
            worker_tools_token.as_str(),
            berry_hub::auth::WORKER_TOOLS_SCOPES,
        ),
    ] {
        db.store
            .create_auth_token(
                "session",
                &session_id,
                Some("default"),
                &berry_hub::auth::sha256_hex(token),
                scopes,
                expires_at,
            )
            .await
            .expect("create session tool token");
    }

    let fixture = Fixture {
        session_id,
        user_token,
        session_tools_token: session_tools_token.clone(),
        bot_tools_token: bot_tools_token.clone(),
        worker_tools_token: worker_tools_token.clone(),
        tool_tokens: vec![
            ("session-tools", session_tools_token),
            ("bot-tools", bot_tools_token),
            ("worker-tools", worker_tools_token),
        ],
    };
    (hub, fixture)
}

fn expand_path(template: &str, tool_caller: bool, session_id: &str) -> String {
    if template == "/api/v1/relay/{agent}/{gateway}/{*tail}" {
        return "/api/v1/relay/claude/default/v1/messages".to_string();
    }
    let session_value = if tool_caller && template == "/api/v1/sessions/{id}/title" {
        session_id
    } else {
        "missing-id"
    };
    let mut path = template.to_string();
    for placeholder in [
        "{*tail}",
        "{agent}",
        "{gateway}",
        "{id}",
        "{session_id}",
        "{bot_id}",
        "{item_id}",
        "{task_id}",
        "{command_id}",
        "{request_id}",
        "{client_message_id}",
        "{message_id}",
        "{draft_id}",
        "{share_id}",
        "{token}",
        "{run_id}",
        "{code}",
        "{index}",
        "{machine_id}",
    ] {
        let replacement = match placeholder {
            "{index}" => "0",
            "{id}" | "{session_id}" => session_value,
            "{agent}" => "claude",
            "{gateway}" => "default",
            "{*tail}" => "v1",
            "{token}" => "shr_missing",
            _ => "missing-id",
        };
        path = path.replace(placeholder, replacement);
    }
    path
}

async fn ws_handshake_status(url: &str, headers: &[(&str, &str)]) -> u16 {
    match connect_ws_with_headers(url, headers).await {
        Ok(ws) => {
            drop(ws);
            101
        }
        Err(WsConnectError::Http(status)) => status,
        Err(WsConnectError::Other) => 0,
    }
}

async fn call_route(
    hub: &Hub,
    client: &Client,
    spec: &RouteSpec,
    bearer: Option<&str>,
    tool_caller: bool,
    session_id: &str,
) -> (u16, Value) {
    let path = expand_path(spec.path, tool_caller, session_id);
    if matches!(spec.access, RunnerWs | HumanWs) {
        let url = hub.ws_url(&path);
        let status = if let Some(token) = bearer {
            let value = format!("Bearer {token}");
            ws_handshake_status(&url, &[("Authorization", value.as_str())]).await
        } else {
            ws_handshake_status(&url, &[]).await
        };
        return (status, Value::Null);
    }
    let body = (spec.method != "GET").then(|| json!({}));
    http_json(client, spec.method, &hub.url(&path), bearer, body.as_ref()).await
}

#[tokio::test]
async fn auth_traversal_covers_every_route_and_caller_class() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping auth_traversal_covers_every_route_and_caller_class: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();
    let (hub, fixture) = setup_fixture(&db, &client).await;

    for spec in ROUTES {
        let label = format!("{} {}", spec.method, spec.path);

        // 1. No credentials: every non-public route is 401 or 403.
        let (status, body) =
            call_route(&hub, &client, spec, None, false, &fixture.session_id).await;
        if spec.access == Public {
            assert!(
                status < 500,
                "{label} (no credentials) took a 5xx: {status} {body}"
            );
            continue;
        }
        assert!(
            matches!(status, 401 | 403),
            "{label} without credentials must be 401/403, got {status} {body}"
        );

        // 2. Normal user token.
        let user_token = if matches!(
            (spec.method, spec.path),
            ("POST", "/api/v1/auth/logout") | ("POST", "/api/v1/auth/logout-all")
        ) {
            // Logout revokes the presented user token; use a token of another
            // account so the main traversal user stays valid for the loop.
            login(&client, &hub, LOGOUT_USER).await
        } else {
            fixture.user_token.clone()
        };
        let (status, body) = call_route(
            &hub,
            &client,
            spec,
            Some(&user_token),
            false,
            &fixture.session_id,
        )
        .await;
        match spec.access {
            Public => unreachable!(),
            Human | HumanWs | BotOrHuman | AnyCaller | UserOnly => assert!(
                !matches!(status, 401 | 403),
                "{label} must accept a normal user token, got {status} {body}"
            ),
            Admin | Owner | SessionTool => assert_eq!(
                status, 403,
                "{label} must refuse a normal user token with 403, got {status} {body}"
            ),
            RunnerEnroll | Relay | RunnerWs => assert!(
                matches!(status, 401 | 403),
                "{label} must refuse a normal user token, got {status} {body}"
            ),
        }

        // 3. Admin token.
        let (status, body) = call_route(
            &hub,
            &client,
            spec,
            Some(CLIENT_TOKEN),
            false,
            &fixture.session_id,
        )
        .await;
        match spec.access {
            Public | Relay | RunnerWs => {}
            UserOnly | SessionTool => assert_eq!(
                status, 403,
                "{label} was meant for non-admin/session callers, admin got {status} {body}"
            ),
            RunnerEnroll | Human | HumanWs | Admin | Owner | BotOrHuman | AnyCaller => assert_ne!(
                status, 401,
                "{label} must not reject the admin token as unauthenticated: {status} {body}"
            ),
        }

        // 4. Every agent tool token class.
        for (token_name, token) in &fixture.tool_tokens {
            let (status, body) =
                call_route(&hub, &client, spec, Some(token), true, &fixture.session_id).await;
            match spec.access {
                Public => unreachable!(),
                Human | Admin | Owner | HumanWs => assert_eq!(
                    status, 403,
                    "{label} must refuse {token_name} with 403, got {status} {body}"
                ),
                BotOrHuman => {
                    if *token_name == "bot-tools" {
                        assert!(
                            !matches!(status, 401 | 403),
                            "{label} must accept bot-tools past auth, got {status} {body}"
                        );
                    } else {
                        assert_eq!(
                            status, 403,
                            "{label} must refuse {token_name} with 403, got {status} {body}"
                        );
                    }
                }
                SessionTool | AnyCaller => assert!(
                    !matches!(status, 401 | 403),
                    "{label} must accept {token_name} past auth, got {status} {body}"
                ),
                UserOnly => assert_eq!(
                    status, 403,
                    "{label} must refuse {token_name} with 403, got {status} {body}"
                ),
                RunnerEnroll => assert_eq!(
                    status, 401,
                    "{label} must refuse {token_name} as unauthenticated, got {status} {body}"
                ),
                Relay | RunnerWs => assert!(
                    matches!(status, 401 | 403),
                    "{label} must refuse {token_name}, got {status} {body}"
                ),
            }
        }
    }

    hub.abort();
    db.cleanup().await;
}

async fn assert_ws_status(
    hub: &Hub,
    path: &str,
    token: Option<&str>,
    expected: u16,
    context: &str,
) {
    let url = hub.ws_url(path);
    let status = if let Some(token) = token {
        let value = format!("Bearer {token}");
        ws_handshake_status(&url, &[("Authorization", value.as_str())]).await
    } else {
        ws_handshake_status(&url, &[]).await
    };
    assert_eq!(
        status, expected,
        "{context}: expected handshake status {expected}, got {status}"
    );
}

#[tokio::test]
async fn four_extractor_boundaries_reject_and_admit_the_right_callers() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping four_extractor_boundaries_reject_and_admit_the_right_callers: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();
    let (hub, fixture) = setup_fixture(&db, &client).await;

    // HumanCaller: POST /api/v1/auth/stream-ticket (admin/user allowed;
    // every tool token gets 403 tool_token_forbidden).
    for token in [CLIENT_TOKEN, fixture.user_token.as_str()] {
        let (status, body) = http_json(
            &client,
            "POST",
            &hub.url("/api/v1/auth/stream-ticket"),
            Some(token),
            Some(&json!({"path": "/ws/v1/client"})),
        )
        .await;
        assert_eq!(status, 201, "HumanCaller accepts human token: {body}");
    }
    let (status, body) = http_json(
        &client,
        "POST",
        &hub.url("/api/v1/auth/stream-ticket"),
        None,
        Some(&json!({"path": "/ws/v1/client"})),
    )
    .await;
    assert_eq!(status, 401, "HumanCaller without credentials: {body}");
    for (token_name, token) in &fixture.tool_tokens {
        let (status, body) = http_json(
            &client,
            "POST",
            &hub.url("/api/v1/auth/stream-ticket"),
            Some(token),
            Some(&json!({"path": "/ws/v1/client"})),
        )
        .await;
        assert_eq!(status, 403, "HumanCaller refuses {token_name}: {body}");
        assert_eq!(body["error"]["code"], "tool_token_forbidden");
    }

    // BotToolCaller: GET /api/v1/bots/{botId}/items (admin/user/bot-tools
    // reach the handler; session-tools and worker-tools are 403).
    let bot_items_path = "/api/v1/bots/missing-bot/items";
    for (label, token) in [
        ("admin", CLIENT_TOKEN),
        ("user", fixture.user_token.as_str()),
        ("bot-tools", fixture.bot_tools_token.as_str()),
    ] {
        let (status, body) =
            http_json(&client, "GET", &hub.url(bot_items_path), Some(token), None).await;
        assert!(
            !matches!(status, 401 | 403),
            "BotToolCaller admits {label}, got {status} {body}"
        );
        assert_eq!(status, 404, "missing bot is 404 for {label}: {body}");
        assert_eq!(body["error"]["code"], "bot_not_found");
    }
    for (label, token) in [
        ("session-tools", fixture.session_tools_token.as_str()),
        ("worker-tools", fixture.worker_tools_token.as_str()),
    ] {
        let (status, body) =
            http_json(&client, "GET", &hub.url(bot_items_path), Some(token), None).await;
        assert_eq!(status, 403, "BotToolCaller refuses {label}: {body}");
        assert_eq!(body["error"]["code"], "session_tools_only");
    }
    let (status, body) = http_json(&client, "GET", &hub.url(bot_items_path), None, None).await;
    assert_eq!(status, 401, "BotToolCaller without credentials: {body}");

    // SessionToolCaller: GET /api/v1/session-tools/jobs (session-scoped
    // tokens, carrying their session id, are admitted; humans are 403).
    let jobs_path = "/api/v1/session-tools/jobs";
    for (token_name, token) in &fixture.tool_tokens {
        let (status, body) =
            http_json(&client, "GET", &hub.url(jobs_path), Some(token), None).await;
        assert_eq!(status, 200, "SessionToolCaller admits {token_name}: {body}");
        assert!(body["tasks"].is_array(), "jobs answer shape: {body}");
    }
    for (label, token) in [
        ("admin", CLIENT_TOKEN),
        ("user", fixture.user_token.as_str()),
    ] {
        let (status, body) =
            http_json(&client, "GET", &hub.url(jobs_path), Some(token), None).await;
        assert_eq!(status, 403, "SessionToolCaller refuses {label}: {body}");
        assert_eq!(body["error"]["code"], "session_tools_only");
    }
    let (status, body) = http_json(&client, "GET", &hub.url(jobs_path), None, None).await;
    assert_eq!(status, 401, "SessionToolCaller without credentials: {body}");

    // RunnerCaller: /ws/v1/runner accepts the shared runner token, refuses
    // missing/wrong/human/tool tokens, and accepts a per-machine credential
    // only with its matching X-Berry-Machine-Id header.
    assert_ws_status(
        &hub,
        "/ws/v1/runner",
        Some(RUNNER_TOKEN),
        101,
        "shared runner token",
    )
    .await;
    assert_ws_status(
        &hub,
        "/ws/v1/runner",
        Some("wrong-token"),
        401,
        "wrong runner token",
    )
    .await;
    assert_ws_status(
        &hub,
        "/ws/v1/runner",
        Some(CLIENT_TOKEN),
        401,
        "admin token as runner",
    )
    .await;
    assert_ws_status(
        &hub,
        "/ws/v1/runner",
        Some(&fixture.user_token),
        401,
        "user token as runner",
    )
    .await;
    for (token_name, token) in &fixture.tool_tokens {
        assert_ws_status(
            &hub,
            "/ws/v1/runner",
            Some(token),
            401,
            &format!("{token_name} as runner"),
        )
        .await;
    }
    let (status, body) = http_json(
        &client,
        "POST",
        &hub.url("/api/v1/runner/auth/enroll"),
        Some(CLIENT_TOKEN),
        Some(&json!({"machineId": "m-per-machine", "namespace": "default"})),
    )
    .await;
    assert_eq!(status, 201, "enroll per-machine runner credential: {body}");
    let machine_token = body["token"].as_str().expect("machine token").to_string();
    let machine_auth = format!("Bearer {machine_token}");
    let url = hub.ws_url("/ws/v1/runner");
    assert_eq!(
        ws_handshake_status(
            &url,
            &[
                ("Authorization", machine_auth.as_str()),
                ("X-Berry-Machine-Id", "m-per-machine"),
            ],
        )
        .await,
        101,
        "per-machine credential with matching header"
    );
    assert_eq!(
        ws_handshake_status(&url, &[("Authorization", machine_auth.as_str())]).await,
        401,
        "per-machine credential without X-Berry-Machine-Id"
    );
    assert_eq!(
        ws_handshake_status(
            &url,
            &[
                ("Authorization", machine_auth.as_str()),
                ("X-Berry-Machine-Id", "m-other"),
            ],
        )
        .await,
        401,
        "per-machine credential bound to another machine"
    );
    // The separate relay WebSocket reuses the same RunnerCaller/per-machine
    // extraction (`2.2-W1-04`).
    let relay_url = hub.ws_url("/ws/v1/runner-relay");
    assert_eq!(
        ws_handshake_status(
            &relay_url,
            &[
                ("Authorization", machine_auth.as_str()),
                ("X-Berry-Machine-Id", "m-per-machine"),
            ],
        )
        .await,
        101,
        "per-machine credential with matching header on runner-relay"
    );
    assert_eq!(
        ws_handshake_status(&relay_url, &[("Authorization", machine_auth.as_str())]).await,
        401,
        "per-machine credential without X-Berry-Machine-Id on runner-relay"
    );
    assert_eq!(
        ws_handshake_status(
            &relay_url,
            &[
                ("Authorization", machine_auth.as_str()),
                ("X-Berry-Machine-Id", "m-other"),
            ],
        )
        .await,
        401,
        "per-machine credential bound to another machine on runner-relay"
    );

    hub.abort();
    db.cleanup().await;
}

struct EnvRestore {
    key: &'static str,
    previous: Option<String>,
}

impl EnvRestore {
    fn new(key: &'static str) -> Self {
        Self {
            key,
            previous: std::env::var(key).ok(),
        }
    }

    fn set(&self, value: &str) {
        // SAFETY: this integration-test binary has a single test that touches
        // `BERRY_ALLOW_QUERY_TOKEN`; EnvRestore restores the previous value.
        unsafe { std::env::set_var(self.key, value) };
    }
}

impl Drop for EnvRestore {
    fn drop(&mut self) {
        // SAFETY: see `EnvRestore::set`.
        unsafe {
            match &self.previous {
                Some(value) => std::env::set_var(self.key, value),
                None => std::env::remove_var(self.key),
            }
        }
    }
}

async fn mint_stream_ticket(
    client: &Client,
    hub: &Hub,
    path: &str,
    session_id: Option<&str>,
) -> String {
    let mut body = json!({"path": path});
    if let Some(session_id) = session_id {
        body["sessionId"] = json!(session_id);
    }
    let (status, response) = http_json(
        client,
        "POST",
        &hub.url("/api/v1/auth/stream-ticket"),
        Some(CLIENT_TOKEN),
        Some(&body),
    )
    .await;
    assert_eq!(status, 201, "mint stream ticket for {path}: {response}");
    response["ticket"].as_str().expect("ticket").to_string()
}

async fn sse_status(client: &Client, url: &str, bearer: Option<&str>) -> u16 {
    let mut request = client.get(url);
    if let Some(token) = bearer {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.expect("SSE request");
    let status = response.status().as_u16();
    drop(response);
    status
}

async fn metric_value(client: &Client, hub: &Hub, name: &str) -> u64 {
    let response = client
        .get(hub.url("/metrics"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("metrics request");
    assert_eq!(response.status(), 200);
    let text = response.text().await.expect("metrics body");
    let prefix = format!("{name} ");
    let line = text
        .lines()
        .find(|line| line.starts_with(&prefix))
        .unwrap_or_else(|| panic!("metric {name} missing from /metrics"));
    line[prefix.len()..]
        .trim()
        .parse::<u64>()
        .unwrap_or_else(|_| panic!("metric {name} is not an integer: {line}"))
}

#[tokio::test]
async fn query_token_deny_and_warn_policies_close_the_loop() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping query_token_deny_and_warn_policies_close_the_loop: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();
    let hub = start_hub(&db).await;
    let (status, made) = http_json(
        &client,
        "POST",
        &hub.url("/api/v1/sessions"),
        Some(CLIENT_TOKEN),
        Some(&json!({"machineId": "m-query-token", "agent": "claude"})),
    )
    .await;
    assert_eq!(status, 200, "create SSE session: {made}");
    let session_id = made["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();
    let stream_path = format!("/api/v1/sessions/{session_id}/events/stream");
    let env = EnvRestore::new("BERRY_ALLOW_QUERY_TOKEN");

    // ------------------------------------------------------------------
    // deny: every ?token= surface is 401, Bearer and stream tickets work.
    // ------------------------------------------------------------------
    env.set("deny");
    let deny_start = query_token_denials_total();
    let warn_start = query_token_warnings_total();

    for (path, token) in [
        ("/ws/v1/runner", RUNNER_TOKEN),
        ("/ws/v1/runner-relay", RUNNER_TOKEN),
        ("/ws/v1/client", CLIENT_TOKEN),
        ("/ws/v1/terminal", CLIENT_TOKEN),
    ] {
        let status = ws_handshake_status(&hub.ws_url(&format!("{path}?token={token}")), &[]).await;
        assert_eq!(
            status, 401,
            "deny must reject ?token= on {path} with 401, got {status}"
        );
    }
    let response = client
        .get(hub.url(&format!("{stream_path}?token={CLIENT_TOKEN}")))
        .send()
        .await
        .expect("SSE deny request");
    assert_eq!(response.status(), 401, "deny must reject SSE ?token=");
    let body: Value = response.json().await.expect("SSE deny body");
    assert_eq!(body["error"]["code"], "unauthorized");
    assert!(
        body["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("query token")),
        "deny message must explain query token policy: {body}"
    );
    assert_eq!(
        query_token_denials_total(),
        deny_start + 5,
        "five ?token= surfaces must each count one denial"
    );
    assert_eq!(
        query_token_warnings_total(),
        warn_start,
        "deny must not increment the warning counter"
    );

    // Bearer headers keep working under deny.
    assert_ws_status(
        &hub,
        "/ws/v1/runner",
        Some(RUNNER_TOKEN),
        101,
        "runner Bearer under deny",
    )
    .await;
    assert_ws_status(
        &hub,
        "/ws/v1/runner-relay",
        Some(RUNNER_TOKEN),
        101,
        "runner-relay Bearer under deny",
    )
    .await;
    assert_ws_status(
        &hub,
        "/ws/v1/client",
        Some(CLIENT_TOKEN),
        101,
        "client Bearer under deny",
    )
    .await;
    assert_ws_status(
        &hub,
        "/ws/v1/terminal",
        Some(CLIENT_TOKEN),
        101,
        "terminal Bearer under deny",
    )
    .await;
    assert_eq!(
        sse_status(&client, &hub.url(&stream_path), Some(CLIENT_TOKEN)).await,
        200,
        "SSE Bearer under deny"
    );

    // Stream tickets keep working under deny (single-use, 30s).
    let client_ticket = mint_stream_ticket(&client, &hub, "/ws/v1/client", None).await;
    let status = ws_handshake_status(
        &hub.ws_url(&format!("/ws/v1/client?ticket={client_ticket}")),
        &[],
    )
    .await;
    assert_eq!(status, 101, "client stream ticket under deny, got {status}");

    let terminal_ticket = mint_stream_ticket(&client, &hub, "/ws/v1/terminal", None).await;
    let status = ws_handshake_status(
        &hub.ws_url(&format!("/ws/v1/terminal?ticket={terminal_ticket}")),
        &[],
    )
    .await;
    assert_eq!(
        status, 101,
        "terminal stream ticket under deny, got {status}"
    );

    let sse_ticket = mint_stream_ticket(&client, &hub, &stream_path, Some(&session_id)).await;
    assert_eq!(
        sse_status(
            &client,
            &hub.url(&format!("{stream_path}?ticket={sse_ticket}")),
            None,
        )
        .await,
        200,
        "SSE stream ticket under deny"
    );
    assert_eq!(
        query_token_denials_total(),
        deny_start + 5,
        "Bearer and ticket requests must not count as query-token denials"
    );

    // ------------------------------------------------------------------
    // warn: ?token= is accepted while each use increments the counter.
    // ------------------------------------------------------------------
    env.set("warn");
    let warn_before = query_token_warnings_total();
    let deny_before = query_token_denials_total();

    for (path, token) in [
        ("/ws/v1/runner", RUNNER_TOKEN),
        ("/ws/v1/runner-relay", RUNNER_TOKEN),
        ("/ws/v1/client", CLIENT_TOKEN),
        ("/ws/v1/terminal", CLIENT_TOKEN),
    ] {
        let status = ws_handshake_status(&hub.ws_url(&format!("{path}?token={token}")), &[]).await;
        assert_eq!(
            status, 101,
            "warn must accept ?token= on {path}, got {status}"
        );
    }
    assert_eq!(
        sse_status(
            &client,
            &hub.url(&format!("{stream_path}?token={CLIENT_TOKEN}")),
            None,
        )
        .await,
        200,
        "warn must accept SSE ?token="
    );
    assert_eq!(
        query_token_warnings_total(),
        warn_before + 5,
        "five accepted ?token= requests must each increment warnings"
    );
    assert_eq!(
        query_token_denials_total(),
        deny_before,
        "warn must not increment the denial counter"
    );
    assert_eq!(
        metric_value(&client, &hub, "berry_hub_query_token_warnings_total").await,
        warn_before + 5,
        "/metrics must expose the live query-token warning count"
    );
    assert_eq!(
        metric_value(&client, &hub, "berry_hub_query_token_denials_total").await,
        deny_before,
        "/metrics must expose the live query-token denial count"
    );

    hub.abort();
    db.cleanup().await;
}
