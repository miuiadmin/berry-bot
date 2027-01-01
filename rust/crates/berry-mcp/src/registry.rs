//! Single authoritative Berry MCP tool catalog & `tool -> route -> capability`
//! enforcement matrix (Wave 4 / Track 1 T1-4).

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::capability::{ApprovalPolicy, Capability, CapabilitySet, ExecutionSite, SessionKind};

/// MCP tool behavioral annotations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolAnnotations {
    pub read_only_hint: bool,
    pub destructive_hint: bool,
    pub idempotent_hint: bool,
    pub open_world_hint: bool,
}

/// Complete specification of one Berry MCP tool.
#[derive(Debug, Clone)]
pub struct ToolSpec {
    pub name: &'static str,
    pub description: &'static str,
    pub site: ExecutionSite,
    pub capability: Capability,
    /// Scoped Hub route template (`None` for purely `Local` tools).
    pub scoped_route: Option<&'static str>,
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

    /// Render the MCP `tools/list` wire entry (identical across all 4 flavors).
    pub fn to_mcp_wire(&self) -> Value {
        json!({
            "name": self.name,
            "description": self.description,
            "inputSchema": self.input_schema(),
            "annotations": self.annotations,
        })
    }
}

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

fn schema_change_title() -> Value {
    json!({
        "type": "object",
        "properties": { "title": { "type": "string", "minLength": 1, "maxLength": 200 } },
        "required": ["title"]
    })
}

fn schema_notify() -> Value {
    json!({
        "type": "object",
        "properties": {
            "title": { "type": "string" },
            "message": { "type": "string", "minLength": 1 }
        },
        "required": ["message"]
    })
}

fn schema_list_peers() -> Value {
    json!({
        "type": "object",
        "properties": { "limit": { "type": "integer", "minimum": 1, "maximum": 100 } }
    })
}

fn schema_inspect_peer() -> Value {
    json!({
        "type": "object",
        "properties": {
            "sessionIdPrefix": { "type": "string", "minLength": 1 },
            "messageLimit": { "type": "integer", "minimum": 1, "maximum": 100 }
        },
        "required": ["sessionIdPrefix"]
    })
}

fn schema_ping_peer() -> Value {
    json!({
        "type": "object",
        "properties": {
            "sessionIdPrefix": { "type": "string", "minLength": 1 },
            "message": { "type": "string", "minLength": 1 },
            "waitForReply": { "type": "boolean" }
        },
        "required": ["sessionIdPrefix", "message"]
    })
}

fn schema_spawn_peer() -> Value {
    json!({
        "type": "object",
        "properties": {
            "message": { "type": "string", "minLength": 1 },
            "name": { "type": "string" },
            "agent": { "type": "string" },
            "model": { "type": "string" },
            "cwd": { "type": "string" },
            "machine": { "type": "string" }
        },
        "required": ["message"]
    })
}

fn schema_answer_peer() -> Value {
    json!({
        "type": "object",
        "properties": {
            "sessionIdPrefix": { "type": "string", "minLength": 1 },
            "requestId": { "type": "string", "minLength": 1 },
            "decision": { "type": "string" },
            "answers": { "type": "object" }
        },
        "required": ["sessionIdPrefix", "requestId"]
    })
}

fn schema_empty() -> Value {
    json!({ "type": "object", "properties": {} })
}

fn schema_session_task() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": { "type": "string", "enum": ["list", "create", "pause", "resume", "delete", "run_now"] },
            "taskId": { "type": "string" },
            "prompt": { "type": "string" },
            "schedule": { "type": "string" }
        },
        "required": ["action"]
    })
}

fn schema_bot_item() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": { "type": "string", "enum": ["add", "set", "ask", "comment", "list", "show", "done"] },
            "itemId": { "type": "string" },
            "title": { "type": "string" },
            "body": { "type": "string" }
        },
        "required": ["action"]
    })
}

fn schema_skill_lookup() -> Value {
    json!({
        "type": "object",
        "properties": { "name": { "type": "string", "minLength": 1 } },
        "required": ["name"]
    })
}

fn schema_display_image() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": { "type": "string", "minLength": 1 },
            "title": { "type": "string" }
        },
        "required": ["path"]
    })
}

fn schema_send_file() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": { "type": "string", "minLength": 1 },
            "title": { "type": "string" },
            "caption": { "type": "string" },
            "filename": { "type": "string" },
            "ttlSeconds": { "type": "integer", "minimum": 0 }
        },
        "required": ["path"]
    })
}

fn schema_file_put() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": { "type": "string", "minLength": 1 },
            "filename": { "type": "string" },
            "title": { "type": "string" },
            "ttlSeconds": { "type": "integer", "minimum": 0 }
        },
        "required": ["path"]
    })
}

fn schema_file_get() -> Value {
    json!({
        "type": "object",
        "properties": {
            "fileId": { "type": "string", "minLength": 1 },
            "out": { "type": "string" }
        },
        "required": ["fileId"]
    })
}

fn schema_file_ls() -> Value {
    json!({
        "type": "object",
        "properties": {
            "sessionId": { "type": "string" },
            "purpose": { "type": "string" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
        }
    })
}

fn schema_ask_user_question() -> Value {
    json!({
        "type": "object",
        "properties": {
            "prompt": { "type": "string", "minLength": 1 },
            "title": { "type": "string" },
            "options": {
                "type": "array",
                "items": { "type": "string" }
            },
            "multiSelect": { "type": "boolean" }
        },
        "required": ["prompt"]
    })
}

fn schema_search() -> Value {
    json!({
        "type": "object",
        "properties": {
            "query": { "type": "string", "minLength": 1 },
            "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
        },
        "required": ["query"]
    })
}

fn schema_goal() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": { "type": "string", "enum": ["show", "set", "pause", "resume", "clear"] },
            "objective": { "type": "string" }
        },
        "required": ["action"]
    })
}

fn schema_local_read() -> Value {
    json!({
        "type": "object",
        "properties": {
            "sessionIdPrefix": { "type": "string" },
            "kind": { "type": "string", "enum": ["directory", "files", "git_diff"] },
            "path": { "type": "string" }
        },
        "required": ["kind"]
    })
}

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

static CATALOG: &[ToolSpec] = &[
    ToolSpec {
        name: "change_title",
        description: "Rename the current Berry session (respects hub title lock; max 200 chars).",
        site: ExecutionSite::Hub,
        capability: Capability::SelfTitle,
        scoped_route: Some("PUT /api/v1/session-tools/title"),
        annotations: WRITE_SAFE,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_change_title,
    },
    ToolSpec {
        name: "notify",
        description: "Send the owner an out-of-band notification via configured Hub channels.",
        site: ExecutionSite::Hub,
        capability: Capability::SelfNotify,
        scoped_route: Some("POST /api/v1/session-tools/notify"),
        annotations: WRITE_OPEN,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_notify,
    },
    ToolSpec {
        name: "list_peers",
        description: "List peer Berry sessions of the same owner (newest first).",
        site: ExecutionSite::Hub,
        capability: Capability::PeerList,
        scoped_route: Some("GET /api/v1/peer/sessions"),
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_list_peers,
    },
    ToolSpec {
        name: "inspect_peer",
        description: "Read a peer session's summary and recent snippets (privacy-gated for ordinary sessions).",
        site: ExecutionSite::Hub,
        capability: Capability::PeerRead,
        scoped_route: Some("GET /api/v1/peer/sessions/{prefix}"),
        annotations: READ_ONLY,
        // T1-4: cross-session read is a privacy/exfil boundary — never blindly auto for ordinary sessions.
        ordinary_approval: ApprovalPolicy::Prompt,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Deny,
        schema_fn: schema_inspect_peer,
    },
    ToolSpec {
        name: "ping_peer",
        description: "Deliver a prompt message to a peer session of the same owner.",
        site: ExecutionSite::Hub,
        capability: Capability::PeerMessage,
        scoped_route: Some("POST /api/v1/peer/sessions/{prefix}/message"),
        annotations: WRITE_OPEN,
        ordinary_approval: ApprovalPolicy::Prompt,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Deny,
        schema_fn: schema_ping_peer,
    },
    ToolSpec {
        name: "spawn_peer",
        description: "Create a new peer session of the same owner with an initial task remit.",
        site: ExecutionSite::Hub,
        capability: Capability::PeerSpawn,
        scoped_route: Some("POST /api/v1/peer/sessions"),
        annotations: WRITE_OPEN,
        // T1-4: Hub-enforced approval closes ACP yolo/auto bypass.
        ordinary_approval: ApprovalPolicy::HubEnforcedPrompt,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Deny,
        schema_fn: schema_spawn_peer,
    },
    ToolSpec {
        name: "answer_peer",
        description: "Answer a registered worker session's pending non-destructive question/permission.",
        site: ExecutionSite::Hub,
        capability: Capability::PeerAnswer,
        scoped_route: Some("POST /api/v1/sessions/{peer}/permissions/{requestId}"),
        annotations: WRITE_OPEN,
        ordinary_approval: ApprovalPolicy::Deny,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Deny,
        schema_fn: schema_answer_peer,
    },
    ToolSpec {
        name: "session_job",
        description: "List this session's own scheduled tasks/jobs (read-only).",
        site: ExecutionSite::Hub,
        capability: Capability::SelfRead,
        scoped_route: Some("GET /api/v1/sessions/{self}/tasks"),
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_empty,
    },
    ToolSpec {
        name: "session_task",
        description: "Manage scheduled tasks for this session (prompt-gated for ordinary sessions).",
        site: ExecutionSite::Hub,
        capability: Capability::SelfTasks,
        scoped_route: Some("POST /api/v1/sessions/{self}/tasks"),
        annotations: WRITE_OPEN,
        // T1-4: prevents prompt-injected ordinary sessions from planting persistent recurring tasks.
        ordinary_approval: ApprovalPolicy::Prompt,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Deny,
        schema_fn: schema_session_task,
    },
    ToolSpec {
        name: "bot_item",
        description: "Manage items in a bot's durable ledger (bot home chats only).",
        site: ExecutionSite::Hub,
        capability: Capability::BotLedger,
        scoped_route: Some("POST /api/v1/bots/{botId}/items"),
        annotations: WRITE_OPEN,
        ordinary_approval: ApprovalPolicy::Deny,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Deny,
        schema_fn: schema_bot_item,
    },
    ToolSpec {
        name: "list_machines",
        description: "List owner machines available for peer spawning.",
        site: ExecutionSite::Hub,
        capability: Capability::MachinesList,
        scoped_route: Some("GET /api/v1/machines"),
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Deny,
        schema_fn: schema_empty,
    },
    ToolSpec {
        name: "session_search",
        description: "Full-text search across owner sessions (privacy-gated for ordinary sessions).",
        site: ExecutionSite::Hub,
        capability: Capability::SessionSearch,
        scoped_route: Some("GET /api/v1/search"),
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Prompt,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Deny,
        schema_fn: schema_search,
    },
    ToolSpec {
        name: "goal",
        description: "Inspect or control this session's long-running goal.",
        site: ExecutionSite::Hub,
        capability: Capability::SelfGoal,
        scoped_route: Some("POST /api/v1/sessions/{self}/goal"),
        annotations: WRITE_SAFE,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Deny,
        schema_fn: schema_goal,
    },
    ToolSpec {
        name: "machine_local_read",
        description: "Read-only inspection of a session's directory listing, files, or git diff.",
        site: ExecutionSite::Hub,
        capability: Capability::LocalFilesRead,
        scoped_route: Some("GET /api/v1/machines/{id}/local"),
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Prompt,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Deny,
        schema_fn: schema_local_read,
    },
    ToolSpec {
        name: "skill_lookup",
        description: "Load a Berry skill by exact name ($name trigger; flavor-aware skill roots).",
        site: ExecutionSite::Local,
        capability: Capability::LocalSkills,
        scoped_route: None,
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_skill_lookup,
    },
    ToolSpec {
        name: "skill_list",
        description: "List available Berry skills for the active agent flavor.",
        site: ExecutionSite::Local,
        capability: Capability::LocalSkills,
        scoped_route: None,
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_empty,
    },
    ToolSpec {
        name: "display_image",
        description: "Display a local image file to the human user in Berry Bot.",
        site: ExecutionSite::Local,
        capability: Capability::LocalMedia,
        scoped_route: None,
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Prompt,
        bot_home_approval: ApprovalPolicy::Prompt,
        worker_approval: ApprovalPolicy::Prompt,
        schema_fn: schema_display_image,
    },
    ToolSpec {
        name: "send_file",
        description: "Upload a local file (PDF, Excel, ZIP, binary, etc.) and deliver it as a downloadable file card in the Berry Bot chat.",
        site: ExecutionSite::Local,
        capability: Capability::LocalMedia,
        scoped_route: None,
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_send_file,
    },
    ToolSpec {
        name: "file_put",
        description: "Upload a local file to Berry Hub as a cross-runtime / cross-machine relay blob and return its fileId.",
        site: ExecutionSite::Local,
        capability: Capability::LocalMedia,
        scoped_route: None,
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_file_put,
    },
    ToolSpec {
        name: "file_get",
        description: "Download a relayed or shared file from Berry Hub by fileId to local disk with SHA-256 verification.",
        site: ExecutionSite::Local,
        capability: Capability::LocalMedia,
        scoped_route: None,
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_file_get,
    },
    ToolSpec {
        name: "file_ls",
        description: "List available relayed and delivered files in this session's namespace on Berry Hub.",
        site: ExecutionSite::Local,
        capability: Capability::LocalMedia,
        scoped_route: None,
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_file_ls,
    },
    ToolSpec {
        name: "ask_user_question",
        description: "Ask the human user a structured question via the Runner QuestionBroker (`berry ask`).",
        site: ExecutionSite::Local,
        capability: Capability::SelfNotify,
        scoped_route: None,
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_ask_user_question,
    },
    ToolSpec {
        name: "search_files",
        description: "Search workspace file paths locally on the Runner with zero Hub round-trip (`berry find`).",
        site: ExecutionSite::Local,
        capability: Capability::LocalFilesRead,
        scoped_route: None,
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_search,
    },
    ToolSpec {
        name: "search_content",
        description: "Bounded local workspace content search on the Runner (`berry grep`, <=200 files, <=1 MiB/file, <=50 hits).",
        site: ExecutionSite::Local,
        capability: Capability::LocalFilesRead,
        scoped_route: None,
        annotations: READ_ONLY,
        ordinary_approval: ApprovalPolicy::Auto,
        bot_home_approval: ApprovalPolicy::Auto,
        worker_approval: ApprovalPolicy::Auto,
        schema_fn: schema_search,
    },
];

pub fn catalog() -> &'static [ToolSpec] {
    CATALOG
}

pub fn lookup_tool(name: &str) -> Option<&'static ToolSpec> {
    CATALOG.iter().find(|spec| spec.name == name)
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

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn catalog_has_unique_names_valid_schemas_and_strict_scoped_routes() {
        let mut names = HashSet::new();
        for spec in catalog() {
            assert!(names.insert(spec.name), "duplicate tool name {}", spec.name);
            assert!(!spec.description.trim().is_empty());
            let schema = spec.input_schema();
            assert_eq!(schema["type"], "object", "tool {} schema root", spec.name);
            match spec.site {
                ExecutionSite::Hub => {
                    let route = spec
                        .scoped_route
                        .expect("Hub tool must declare a scoped_route");
                    assert!(
                        route.contains("/api/v1/"),
                        "Hub tool {} route {} must be a versioned Hub REST path",
                        spec.name,
                        route
                    );
                    let route_path = route.split_whitespace().nth(1).unwrap_or(route);
                    for forbidden in INTENTIONALLY_UNEXPOSED_ROUTES {
                        assert_ne!(
                            route_path, *forbidden,
                            "tool {} route {} matches unexposed route {}",
                            spec.name, route, forbidden
                        );
                    }
                }
                ExecutionSite::Local => {
                    assert!(
                        spec.scoped_route.is_none(),
                        "Local tool {} must not claim a Hub route",
                        spec.name
                    );
                }
            }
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
            "session_task",
        ] {
            assert!(
                !names.contains(&forbidden),
                "worker should not see {forbidden}: {names:?}"
            );
        }
        assert!(names.contains(&"change_title"));
        assert!(names.contains(&"skill_lookup"));
    }
}
