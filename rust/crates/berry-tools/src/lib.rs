//! Berry 2.2 `berry-tools` — the single authoritative tool source shared by
//! the Hub MCP gateway / `/api/v1/tools/*`, the Runner MCP bridge and
//! `BERRY_TOOL_SOCK` ToolTransport, the `berry` CLI, and protocol tests.
//!
//! Zero SQL and zero I/O: only names, descriptions, JSON schemas, capability
//! requirements, per-session-kind approval policy, Hub route metadata, and
//! Runner-local `local/*` transport aliases.

pub mod capability;
pub mod catalog;
pub mod descriptions;
pub mod routes;
pub mod schema;

/// Compatibility alias for the old `berry-mcp` module name.
pub mod registry {
    pub use super::catalog::*;
}

pub use capability::{ApprovalPolicy, Capability, CapabilitySet, ExecutionSite, SessionKind};
pub use catalog::{
    BOT_TOOL_ORDER, CORE_LOCAL_TOOL_ORDER, HubRoute, INTENTIONALLY_UNEXPOSED_ROUTES,
    LOCAL_TRANSPORT_TOOL_ORDER, PEER_TOOL_NAMES, SESSION_TOOL_ORDER, ToolAnnotations, ToolSpec,
    catalog, is_bot_tool_name, is_local_tool_name, is_peer_tool_name, is_session_tool_name,
    local_lookup_tool, lookup_tool, lookup_transport_tool, names, specs_in_order,
    tools_for_session,
};
pub use routes::{
    BOT_ITEMS, FILES, MACHINES, MCP, MCP_APPROVALS, MCP_CATALOG, PEER_SESSION,
    PEER_SESSION_MESSAGE, PEER_SESSIONS, SEARCH, SESSION_DIRECTORY, SESSION_GOAL,
    SESSION_PERMISSION, SESSION_QUESTION, SESSION_TASK, SESSION_TASK_RUN, SESSION_TASKS,
    SESSION_TITLE, SESSION_TOOL_FILE_GRANT, SESSION_TOOL_FILES, SESSION_TOOL_FILES_DELIVER,
    SESSION_TOOL_JOBS, SESSION_TOOL_NOTIFY, TOOLS_CALL, TOOLS_CATALOG, fill_path,
};
