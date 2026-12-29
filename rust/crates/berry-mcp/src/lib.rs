//! Unified Berry MCP Registry & Capability Enforcement Contract (Wave 4).
//!
//! Enforced by `rust/scripts/check-architecture.sh` (A1): this crate MUST NOT
//! depend on `sqlx` or `berry-store`. It owns:
//! - One authoritative [`ToolSpec`] catalog shared across all 4 agent flavors
//!   (`claude`, `codex`, `acp`, `pi`);
//! - Explicit [`ExecutionSite`] (`Hub` vs `Local`) — strictly separated from
//!   native human interaction brokers (`Permission`/`Question`/`Plan`);
//! - Fine-grained [`Capability`] & [`ApprovalPolicy`] closing the 4 privilege
//!   holes identified in the MCP adversarial audit (Track 1 T1-4).

pub mod capability;
pub mod registry;

pub use capability::{ApprovalPolicy, Capability, CapabilitySet, ExecutionSite, SessionKind};
pub use registry::{
    INTENTIONALLY_UNEXPOSED_ROUTES, ToolAnnotations, ToolSpec, catalog, lookup_tool,
    tools_for_session,
};
