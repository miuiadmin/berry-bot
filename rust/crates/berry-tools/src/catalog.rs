//! Single authoritative Berry tool catalog: tool -> schema -> capability ->
//! approval -> route / local alias. Every runtime derives from this table.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::capability::{ApprovalPolicy, Capability, CapabilitySet, ExecutionSite, SessionKind};
use crate::descriptions as d;
use crate::routes;
use crate::schema;

/// MCP tool behavioral annotations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolAnnotations {
    pub read_only_hint: bool,
    pub destructive_hint: bool,
    pub idempotent_hint: bool,
    pub open_world_hint: bool,
}

/// Declared Hub REST route: HTTP method + axum route template.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HubRoute {
    pub method: &'static str,
    pub path: &'static str,
}

impl HubRoute {
    pub const fn new(method: &'static str, path: &'static str) -> Self {
        Self { method, path }
    }

    /// Legacy `"METHOD /path"` form used by catalog responses.
    pub fn scoped(&self) -> String {
        format!("{} {}", self.method, self.path)
    }
}

/// Complete specification of one Berry tool.
#[derive(Debug, Clone)]
pub struct ToolSpec {
    pub name: &'static str,
    /// Short human title for MCP bridge listings.
    pub title: &'static str,
    pub description: &'static str,
    pub site: ExecutionSite,
    pub capability: Capability,
    /// Scoped Hub route (`None` for purely `Local` tools).
    pub route: Option<HubRoute>,
    /// The `local/*` name the Runner `ToolTransport` serves (`None` for Hub tools).
    pub local_alias: Option<&'static str>,
    pub annotations: ToolAnnotations,
    pub ordinary_approval: ApprovalPolicy,
    pub bot_home_approval: ApprovalPolicy,
    pub worker_approval: ApprovalPolicy,
    pub schema_fn: fn() -> Value,
}

impl ToolSpec {
    pub fn approval_for(&self, kind: SessionKind) -> ApprovalPolicy {
        match kind {
            SessionKind::Ordinary => self.ordinary_approval,
            SessionKind::BotHome => self.bot_home_approval,
            SessionKind::Worker => self.worker_approval,
        }
    }

    pub fn input_schema(&self) -> Value {
        (self.schema_fn)()
    }

    /// `"METHOD /path"` route metadata for Hub tools.
    pub fn scoped_route(&self) -> Option<String> {
        self.route.map(|r| r.scoped())
    }

    pub fn route_path(&self) -> Option<&'static str> {
        self.route.map(|r| r.path)
    }

    pub fn route_method(&self) -> Option<&'static str> {
        self.route.map(|r| r.method)
    }

    /// The name this tool is served as on the Runner Unix `ToolTransport`
    /// (`local/*` for Local tools, canonical name for Hub tools).
    pub fn transport_name(&self) -> &'static str {
        self.local_alias.unwrap_or(self.name)
    }

    /// Whether `name` refers to this tool on either wire (canonical name,
    /// declared `local/*` alias, or `local/<canonical>` for Local tools).
    pub fn matches_wire_name(&self, name: &str) -> bool {
        if name == self.name || self.local_alias == Some(name) {
            return true;
        }
        self.site == ExecutionSite::Local
            && name
                .strip_prefix("local/")
                .is_some_and(|short| short == self.name)
    }

    /// Render the MCP `tools/list` wire entry (identical across all 4 flavors).
    pub fn to_mcp_wire(&self) -> Value {
        json!({
            "name": self.name,
            "description": self.description,
            "inputSchema": self.input_schema(),
            "annotations": self.annotations,
        })
    }

    /// Render the MCP bridge `tools/list` entry (with short title).
    pub fn to_bridge_wire(&self) -> Value {
        json!({
            "name": self.name,
            "title": self.title,
            "description": self.description,
            "annotations": self.annotations,
            "inputSchema": self.input_schema(),
        })
    }
}

/// Tool-name constants shared by CLI, bridge, ToolTransport and Hub.
pub mod names {
    pub const CHANGE_TITLE: &str = "change_title";
    pub const NOTIFY: &str = "notify";
    pub const LIST_PEERS: &str = "list_peers";
    pub const INSPECT_PEER: &str = "inspect_peer";
    pub const PING_PEER: &str = "ping_peer";
    pub const SPAWN_PEER: &str = "spawn_peer";
    pub const ANSWER_PEER: &str = "answer_peer";
    pub const SESSION_JOB: &str = "session_job";
    pub const SESSION_TASK: &str = "session_task";
    pub const BOT_ITEM: &str = "bot_item";
    pub const BOT_TASK: &str = "bot_task";
    pub const LIST_MACHINES: &str = "list_machines";
    pub const SESSION_SEARCH: &str = "session_search";
    pub const GOAL: &str = "goal";
    pub const MACHINE_LOCAL_READ: &str = "machine_local_read";
    pub const SKILL_LOOKUP: &str = "skill_lookup";
    pub const SKILL_LIST: &str = "skill_list";
    pub const DISPLAY_IMAGE: &str = "display_image";
    pub const SEND_FILE: &str = "send_file";
    pub const FILE_PUT: &str = "file_put";
    pub const FILE_GET: &str = "file_get";
    pub const FILE_LS: &str = "file_ls";
    pub const ASK_USER_QUESTION: &str = "ask_user_question";
    pub const SEARCH_FILES: &str = "search_files";
    pub const SEARCH_CONTENT: &str = "search_content";
    pub const LOCAL_PING: &str = "local/ping";
}

/// Order the MCP bridge lists an ordinary session's tools (`session_tools`).
pub const SESSION_TOOL_ORDER: &[&str] = &[
    names::CHANGE_TITLE,
    names::LIST_PEERS,
    names::INSPECT_PEER,
    names::PING_PEER,
    names::SESSION_JOB,
    names::NOTIFY,
    names::SPAWN_PEER,
    names::SEND_FILE,
    names::FILE_PUT,
    names::FILE_GET,
    names::FILE_LS,
];

/// Order the MCP bridge lists a bot home chat's tools (`bot_tools`).
pub const BOT_TOOL_ORDER: &[&str] = &[
    names::BOT_ITEM,
    names::BOT_TASK,
    names::LIST_PEERS,
    names::INSPECT_PEER,
    names::PING_PEER,
    names::SPAWN_PEER,
    names::ANSWER_PEER,
    names::NOTIFY,
];

/// Local tools always exposed by the MCP bridge (no hub token needed).
pub const CORE_LOCAL_TOOL_ORDER: &[&str] =
    &[names::SKILL_LOOKUP, names::SKILL_LIST, names::DISPLAY_IMAGE];

/// Order the Runner `ToolTransport` lists `local/*` tools.
pub const LOCAL_TRANSPORT_TOOL_ORDER: &[&str] = &[
    names::LOCAL_PING,
    names::SKILL_LIST,
    names::SKILL_LOOKUP,
    names::SEARCH_FILES,
    names::SEARCH_CONTENT,
    names::DISPLAY_IMAGE,
    names::ASK_USER_QUESTION,
    names::SEND_FILE,
    names::FILE_PUT,
    names::FILE_GET,
    names::FILE_LS,
];

/// Peer tools gated by `BERRY_DISABLE_PEER_TOOLS` / `hub_settings.disablePeerTools`.
pub const PEER_TOOL_NAMES: &[&str] = &[
    names::LIST_PEERS,
    names::INSPECT_PEER,
    names::PING_PEER,
    names::SPAWN_PEER,
];

/// Client/admin route prefixes that MUST NEVER be exposed through the agent
/// MCP surface (enforced by unit tests below).
pub const INTENTIONALLY_UNEXPOSED_ROUTES: &[&str] = &[
    "/api/v1/auth",
    "/api/v1/devices",
    "/api/v1/model-catalog",
    "/api/v1/relay",
    "/api/v1/maintenance",
    "/api/v1/machines/{id}/upgrade-runner",
    "/api/v1/bots",
    "/api/v1/telemetry",
    "/ws/v1/terminal",
];

const READ_ONLY: ToolAnnotations = ToolAnnotations {
    read_only_hint: true,
    destructive_hint: false,
    idempotent_hint: true,
    open_world_hint: false,
};

const WRITE_SAFE: ToolAnnotations = ToolAnnotations {
    read_only_hint: false,
    destructive_hint: false,
    idempotent_hint: true,
    open_world_hint: false,
};

const WRITE_OPEN: ToolAnnotations = ToolAnnotations {
    read_only_hint: false,
    destructive_hint: false,
    idempotent_hint: false,
    open_world_hint: true,
};

macro_rules! hub_tool {
    ($name:expr, $title:expr, $desc:expr, $cap:expr, $method:expr, $path:expr,
     $ann:expr, $ordinary:expr, $bot:expr, $worker:expr, $schema:expr) => {
        ToolSpec {
            name: $name,
            title: $title,
            description: $desc,
            site: ExecutionSite::Hub,
            capability: $cap,
            route: Some(HubRoute::new($method, $path)),
            local_alias: None,
            annotations: $ann,
            ordinary_approval: $ordinary,
            bot_home_approval: $bot,
            worker_approval: $worker,
            schema_fn: $schema,
        }
    };
}

macro_rules! local_tool {
    ($name:expr, $alias:expr, $title:expr, $desc:expr, $cap:expr, $ann:expr, $approval:expr, $schema:expr) => {
        ToolSpec {
            name: $name,
            title: $title,
            description: $desc,
            site: ExecutionSite::Local,
            capability: $cap,
            route: None,
            local_alias: Some($alias),
            annotations: $ann,
            ordinary_approval: $approval,
            bot_home_approval: $approval,
            worker_approval: $approval,
            schema_fn: $schema,
        }
    };
}

static CATALOG: &[ToolSpec] = &[
    // ---- Hub: session / self tools --------------------------------------
    hub_tool!(
        names::CHANGE_TITLE,
        "Change Chat Title",
        d::CHANGE_TITLE,
        Capability::SelfTitle,
        "PUT",
        routes::SESSION_TITLE,
        WRITE_SAFE,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Auto,
        schema::change_title
    ),
    hub_tool!(
        names::NOTIFY,
        "Notify User",
        d::NOTIFY,
        Capability::SelfNotify,
        "POST",
        routes::SESSION_TOOL_NOTIFY,
        WRITE_OPEN,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Auto,
        schema::notify
    ),
    // ---- Hub: peer tools ------------------------------------------------
    hub_tool!(
        names::LIST_PEERS,
        "List Peer Sessions",
        d::LIST_PEERS,
        Capability::PeerList,
        "GET",
        routes::PEER_SESSIONS,
        READ_ONLY,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Auto,
        schema::list_peers
    ),
    hub_tool!(
        names::INSPECT_PEER,
        "Inspect Peer Session",
        d::INSPECT_PEER,
        Capability::PeerRead,
        "GET",
        routes::PEER_SESSION,
        READ_ONLY,
        // T1-4: cross-session read is a privacy/exfil boundary — never blindly auto for ordinary sessions.
        ApprovalPolicy::Prompt,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Deny,
        schema::inspect_peer
    ),
    hub_tool!(
        names::PING_PEER,
        "Ping Peer Session",
        d::PING_PEER,
        Capability::PeerMessage,
        "POST",
        routes::PEER_SESSION_MESSAGE,
        WRITE_OPEN,
        ApprovalPolicy::Prompt,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Deny,
        schema::ping_peer
    ),
    hub_tool!(
        names::SPAWN_PEER,
        "Spawn Peer Session",
        d::SPAWN_PEER,
        Capability::PeerSpawn,
        "POST",
        routes::PEER_SESSIONS,
        WRITE_OPEN,
        // T1-4: Hub-enforced approval closes ACP yolo/auto bypass.
        ApprovalPolicy::HubEnforcedPrompt,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Deny,
        schema::spawn_peer
    ),
    hub_tool!(
        names::ANSWER_PEER,
        "Answer Peer Request",
        d::ANSWER_PEER,
        Capability::PeerAnswer,
        "POST",
        routes::SESSION_PERMISSION,
        WRITE_OPEN,
        ApprovalPolicy::Deny,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Deny,
        schema::answer_peer
    ),
    // ---- Hub: session jobs / tasks / goal --------------------------------
    hub_tool!(
        names::SESSION_JOB,
        "List Session Jobs",
        d::SESSION_JOB,
        Capability::SelfRead,
        "GET",
        routes::SESSION_TOOL_JOBS,
        READ_ONLY,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Auto,
        schema::empty
    ),
    hub_tool!(
        names::SESSION_TASK,
        "Manage Session Tasks",
        d::SESSION_TASK,
        Capability::SelfTasks,
        "POST",
        routes::SESSION_TASKS,
        WRITE_OPEN,
        // T1-4: prevents prompt-injected ordinary sessions from planting persistent recurring tasks.
        ApprovalPolicy::Prompt,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Deny,
        schema::session_task
    ),
    hub_tool!(
        names::GOAL,
        "Session Goal",
        d::GOAL,
        Capability::SelfGoal,
        "POST",
        routes::SESSION_GOAL,
        WRITE_SAFE,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Deny,
        schema::goal
    ),
    // ---- Hub: bot ledger / schedules ------------------------------------
    hub_tool!(
        names::BOT_ITEM,
        "Bot Ledger",
        d::BOT_ITEM,
        Capability::BotLedger,
        "POST",
        routes::BOT_ITEMS,
        WRITE_OPEN,
        ApprovalPolicy::Deny,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Deny,
        schema::bot_item
    ),
    hub_tool!(
        names::BOT_TASK,
        "Bot Schedules",
        d::BOT_TASK,
        Capability::BotSchedule,
        "POST",
        routes::SESSION_TASKS,
        WRITE_OPEN,
        ApprovalPolicy::Deny,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Deny,
        schema::bot_task
    ),
    // ---- Hub: machines / search / local inspection ----------------------
    hub_tool!(
        names::LIST_MACHINES,
        "List Machines",
        d::LIST_MACHINES,
        Capability::MachinesList,
        "GET",
        routes::MACHINES,
        READ_ONLY,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Deny,
        schema::empty
    ),
    hub_tool!(
        names::SESSION_SEARCH,
        "Search Sessions",
        d::SESSION_SEARCH,
        Capability::SessionSearch,
        "GET",
        routes::SEARCH,
        READ_ONLY,
        ApprovalPolicy::Prompt,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Deny,
        schema::search
    ),
    hub_tool!(
        names::MACHINE_LOCAL_READ,
        "Inspect Local Files",
        d::MACHINE_LOCAL_READ,
        Capability::LocalFilesRead,
        "GET",
        routes::SESSION_DIRECTORY,
        READ_ONLY,
        ApprovalPolicy::Prompt,
        ApprovalPolicy::Auto,
        ApprovalPolicy::Deny,
        schema::local_read
    ),
    // ---- Local: skills / media / files / questions / search / ping ------
    local_tool!(
        names::SKILL_LOOKUP,
        "local/skill_lookup",
        "Look Up Skill",
        d::SKILL_LOOKUP,
        Capability::LocalSkills,
        READ_ONLY,
        ApprovalPolicy::Auto,
        schema::skill_lookup
    ),
    local_tool!(
        names::SKILL_LIST,
        "local/skill_list",
        "List Skills",
        d::SKILL_LIST,
        Capability::LocalSkills,
        READ_ONLY,
        ApprovalPolicy::Auto,
        schema::empty
    ),
    local_tool!(
        names::DISPLAY_IMAGE,
        "local/display_image",
        "Display Image",
        d::DISPLAY_IMAGE,
        Capability::LocalMedia,
        READ_ONLY,
        ApprovalPolicy::Prompt,
        schema::display_image
    ),
    local_tool!(
        names::SEND_FILE,
        "local/send_file",
        "Send File to User",
        d::SEND_FILE,
        Capability::LocalMedia,
        READ_ONLY,
        ApprovalPolicy::Auto,
        schema::send_file
    ),
    local_tool!(
        names::FILE_PUT,
        "local/file_put",
        "Upload Relay File",
        d::FILE_PUT,
        Capability::LocalMedia,
        READ_ONLY,
        ApprovalPolicy::Auto,
        schema::file_put
    ),
    local_tool!(
        names::FILE_GET,
        "local/file_get",
        "Download Relay File",
        d::FILE_GET,
        Capability::LocalMedia,
        READ_ONLY,
        ApprovalPolicy::Auto,
        schema::file_get
    ),
    local_tool!(
        names::FILE_LS,
        "local/file_ls",
        "List Relay Files",
        d::FILE_LS,
        Capability::LocalMedia,
        READ_ONLY,
        ApprovalPolicy::Auto,
        schema::file_ls
    ),
    local_tool!(
        names::ASK_USER_QUESTION,
        "local/ask_user_question",
        "Ask User",
        d::ASK_USER_QUESTION,
        Capability::SelfNotify,
        READ_ONLY,
        ApprovalPolicy::Auto,
        schema::ask_user_question
    ),
    local_tool!(
        names::SEARCH_FILES,
        "local/search_files",
        "Search Files",
        d::SEARCH_FILES,
        Capability::LocalFilesRead,
        READ_ONLY,
        ApprovalPolicy::Auto,
        schema::search_files
    ),
    local_tool!(
        names::SEARCH_CONTENT,
        "local/search_content",
        "Search Content",
        d::SEARCH_CONTENT,
        Capability::LocalFilesRead,
        READ_ONLY,
        ApprovalPolicy::Auto,
        schema::search
    ),
    local_tool!(
        names::LOCAL_PING,
        "local/ping",
        "Local Ping",
        d::LOCAL_PING,
        Capability::LocalHealth,
        READ_ONLY,
        ApprovalPolicy::Auto,
        schema::empty
    ),
];

pub fn catalog() -> &'static [ToolSpec] {
    CATALOG
}

pub fn lookup_tool(name: &str) -> Option<&'static ToolSpec> {
    CATALOG.iter().find(|spec| spec.matches_wire_name(name))
}

/// Look up a Local tool by canonical name or `local/*` wire alias.
pub fn local_lookup_tool(name: &str) -> Option<&'static ToolSpec> {
    CATALOG
        .iter()
        .find(|spec| spec.site == ExecutionSite::Local && spec.matches_wire_name(name))
}

/// Resolve a `ToolTransport` call name (`local/*`, `hub/*` or bare) to its
/// canonical spec (if registered).
pub fn lookup_transport_tool(name: &str) -> Option<&'static ToolSpec> {
    let trimmed = name.trim();
    if let Some(spec) = lookup_tool(trimmed) {
        return Some(spec);
    }
    trimmed
        .strip_prefix("hub/")
        .and_then(|bare| lookup_tool(bare))
}

/// Return all tools visible to a session given its kind and minted capabilities.
/// Identical schemas are produced across every agent flavor (`claude`/`codex`/`acp`/`pi`).
pub fn tools_for_session(kind: SessionKind, caps: &CapabilitySet) -> Vec<&'static ToolSpec> {
    CATALOG
        .iter()
        .filter(|spec| {
            caps.contains(spec.capability) && spec.approval_for(kind) != ApprovalPolicy::Deny
        })
        .collect()
}

/// Resolve an ordered list of tool names to specs (missing names skipped).
pub fn specs_in_order(order: &[&str]) -> Vec<&'static ToolSpec> {
    order
        .iter()
        .filter_map(|name| CATALOG.iter().find(|spec| spec.name == *name))
        .collect()
}

pub fn is_session_tool_name(name: &str) -> bool {
    SESSION_TOOL_ORDER.contains(&name)
}

pub fn is_bot_tool_name(name: &str) -> bool {
    BOT_TOOL_ORDER.contains(&name)
}

pub fn is_peer_tool_name(name: &str) -> bool {
    PEER_TOOL_NAMES.contains(&name)
}

pub fn is_local_tool_name(name: &str) -> bool {
    lookup_tool(name).is_some_and(|spec| spec.site == ExecutionSite::Local)
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn catalog_has_22_plus_unique_tools_valid_schemas_and_strict_routes() {
        assert!(
            catalog().len() >= 22,
            "W2-01 requires 22+ tools, got {}",
            catalog().len()
        );
        assert!(
            lookup_tool("bot_task").is_some(),
            "bot_task must be catalogued"
        );
        assert!(
            lookup_tool("local/ping").is_some(),
            "local/ping must be catalogued"
        );
        let mut names = HashSet::new();
        for spec in catalog() {
            assert!(names.insert(spec.name), "duplicate tool name {}", spec.name);
            assert!(!spec.description.trim().is_empty());
            assert!(!spec.title.trim().is_empty());
            let schema = spec.input_schema();
            assert_eq!(schema["type"], "object", "tool {} schema root", spec.name);
            match spec.site {
                ExecutionSite::Hub => {
                    let route = spec.route.expect("Hub tool must declare a route");
                    assert!(
                        route.path.starts_with("/api/v1/"),
                        "Hub tool {} route {} must be a versioned Hub REST path",
                        spec.name,
                        route.path
                    );
                    assert!(
                        matches!(route.method, "GET" | "POST" | "PUT" | "PATCH" | "DELETE"),
                        "tool {} has invalid method {}",
                        spec.name,
                        route.method
                    );
                    for forbidden in INTENTIONALLY_UNEXPOSED_ROUTES {
                        assert_ne!(
                            route.path, *forbidden,
                            "tool {} route {} matches unexposed route {}",
                            spec.name, route.path, forbidden
                        );
                    }
                    assert!(
                        spec.local_alias.is_none(),
                        "Hub tool {} must not claim a local transport alias",
                        spec.name
                    );
                }
                ExecutionSite::Local => {
                    assert!(
                        spec.route.is_none(),
                        "Local tool {} must not claim a Hub route",
                        spec.name
                    );
                    let alias = spec
                        .local_alias
                        .expect("Local tool must declare a local/* alias");
                    assert!(
                        alias.starts_with("local/"),
                        "tool {} alias {alias}",
                        spec.name
                    );
                    assert!(
                        spec.matches_wire_name(spec.name) && spec.matches_wire_name(alias),
                        "tool {} must accept both canonical and local wire names",
                        spec.name
                    );
                }
            }
        }
        for name in SESSION_TOOL_ORDER
            .iter()
            .chain(BOT_TOOL_ORDER)
            .chain(CORE_LOCAL_TOOL_ORDER)
            .chain(LOCAL_TRANSPORT_TOOL_ORDER)
        {
            assert!(
                lookup_tool(name).is_some(),
                "group references unknown tool {name}"
            );
        }
    }

    #[test]
    fn privilege_holes_are_closed_for_ordinary_sessions() {
        let inspect = lookup_tool("inspect_peer").unwrap();
        assert_eq!(
            inspect.approval_for(SessionKind::Ordinary),
            ApprovalPolicy::Prompt,
            "peer reads must not be blindly auto-allowed"
        );
        let search = lookup_tool("session_search").unwrap();
        assert_eq!(
            search.approval_for(SessionKind::Ordinary),
            ApprovalPolicy::Prompt
        );
        let task = lookup_tool("session_task").unwrap();
        assert_eq!(
            task.approval_for(SessionKind::Ordinary),
            ApprovalPolicy::Prompt,
            "self-scheduling must be gated for ordinary sessions"
        );
        let spawn = lookup_tool("spawn_peer").unwrap();
        assert_eq!(
            spawn.approval_for(SessionKind::Ordinary),
            ApprovalPolicy::HubEnforcedPrompt,
            "spawn approval must be Hub-enforced (closes ACP yolo gap)"
        );
        assert!(
            lookup_tool("session_waiting").is_none(),
            "dead TS latch session_waiting must stay removed"
        );
        let bot_task = lookup_tool("bot_task").unwrap();
        assert_eq!(
            bot_task.approval_for(SessionKind::BotHome),
            ApprovalPolicy::Auto,
            "bot_task is a BotHome tool"
        );
        assert_eq!(
            bot_task.approval_for(SessionKind::Ordinary),
            ApprovalPolicy::Deny
        );
    }

    #[test]
    fn worker_sessions_cannot_see_privileged_peer_or_bot_tools() {
        let caps = CapabilitySet::for_session_kind(SessionKind::Worker);
        let names: Vec<&str> = tools_for_session(SessionKind::Worker, &caps)
            .into_iter()
            .map(|t| t.name)
            .collect();
        for forbidden in [
            "spawn_peer",
            "inspect_peer",
            "ping_peer",
            "bot_item",
            "bot_task",
            "session_task",
        ] {
            assert!(
                !names.contains(&forbidden),
                "worker should not see {forbidden}: {names:?}"
            );
        }
        assert!(names.contains(&"change_title"));
        assert!(names.contains(&"skill_lookup"));
        assert!(names.contains(&"local/ping"));
    }

    #[test]
    fn bot_home_gets_ledger_schedule_and_answer_tools() {
        let caps = CapabilitySet::for_session_kind(SessionKind::BotHome);
        let names: Vec<&str> = tools_for_session(SessionKind::BotHome, &caps)
            .into_iter()
            .map(|t| t.name)
            .collect();
        for expected in [
            "bot_item",
            "bot_task",
            "answer_peer",
            "spawn_peer",
            "notify",
        ] {
            assert!(
                names.contains(&expected),
                "bot home missing {expected}: {names:?}"
            );
        }
    }

    #[test]
    fn ordinary_sessions_see_local_tools_and_transport_aliases_resolve() {
        let caps = CapabilitySet::for_session_kind(SessionKind::Ordinary);
        let names: Vec<&str> = tools_for_session(SessionKind::Ordinary, &caps)
            .into_iter()
            .map(|t| t.name)
            .collect();
        for expected in [
            "display_image",
            "send_file",
            "file_put",
            "file_get",
            "file_ls",
            "ask_user_question",
            "search_files",
            "search_content",
            "local/ping",
        ] {
            assert!(
                names.contains(&expected),
                "ordinary missing {expected}: {names:?}"
            );
        }
        assert_eq!(
            lookup_transport_tool("local/file_put").map(|s| s.name),
            Some("file_put")
        );
        assert_eq!(
            lookup_transport_tool("hub/list_peers").map(|s| s.name),
            Some("list_peers")
        );
        assert_eq!(
            local_lookup_tool("local/display_image").map(|s| s.name),
            Some("display_image")
        );
    }

    #[test]
    fn hub_routes_are_the_real_rest_paths() {
        let routes_by_name: Vec<(&str, &str)> = catalog()
            .iter()
            .filter_map(|spec| spec.route_path().map(|path| (spec.name, path)))
            .collect();
        for (name, expected) in [
            ("change_title", routes::SESSION_TITLE),
            ("notify", routes::SESSION_TOOL_NOTIFY),
            ("list_peers", routes::PEER_SESSIONS),
            ("inspect_peer", routes::PEER_SESSION),
            ("ping_peer", routes::PEER_SESSION_MESSAGE),
            ("spawn_peer", routes::PEER_SESSIONS),
            ("answer_peer", routes::SESSION_PERMISSION),
            ("bot_item", routes::BOT_ITEMS),
            ("bot_task", routes::SESSION_TASKS),
            ("session_task", routes::SESSION_TASKS),
            ("goal", routes::SESSION_GOAL),
            ("list_machines", routes::MACHINES),
            ("session_search", routes::SEARCH),
        ] {
            assert!(
                routes_by_name
                    .iter()
                    .any(|(n, p)| *n == name && *p == expected),
                "{name} route must be {expected}: {routes_by_name:?}"
            );
        }
    }
}
