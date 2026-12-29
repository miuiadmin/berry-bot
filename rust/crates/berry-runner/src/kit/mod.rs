//! Berry 2.0 Runner Kit facade (`crate::kit`, Wave 3).
//!
//! Groups the flavor-agnostic runtime primitives — the `AgentAdapter` trait
//! and its turn-context/event types (`kit::adapter`), outbound durable spool,
//! bounded `clientMessageId` deduplication, Drop-safe stream coalescing,
//! commutative turn-end notices, permission/question brokers, and child
//! process supervision — behind one clean boundary separate from the four
//! agent adapters (`crate::adapters::{claude, codex, acp, pi}`).

pub mod adapter;

pub use crate::permission;
pub use crate::permission_rules;
pub use crate::process;
pub use crate::prompt_dedup;
pub use crate::question;
pub use crate::sensitive_paths;
pub use crate::spool;
pub use crate::stream_hold;
pub use crate::turn_notices;
pub use adapter::*;
