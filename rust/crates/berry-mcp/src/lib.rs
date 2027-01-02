//! Unified Berry MCP Registry & Capability Enforcement Contract (Wave 4).
//!
//! Berry 2.2 `2.2-W2-01`: the authoritative catalog now lives in the
//! `berry-tools` crate; this crate is a thin compatibility facade re-exporting
//! it so existing `berry_mcp::*` imports keep resolving to one single source.

pub mod capability {
    pub use berry_tools::capability::*;
}

pub mod registry {
    pub use berry_tools::catalog::*;
}

pub use berry_tools::{
    ApprovalPolicy, Capability, CapabilitySet, ExecutionSite, INTENTIONALLY_UNEXPOSED_ROUTES,
    SessionKind, ToolAnnotations, ToolSpec, catalog, lookup_tool, tools_for_session,
};
