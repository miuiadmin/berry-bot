//! Zero-I/O pure domain kernel for Berry 2.0.
//!
//! Enforced by `rust/scripts/check-architecture.sh` (A1): this crate MUST NOT
//! depend on `tokio`, `sqlx`, `axum`, `reqwest`, `rusqlite`, or any wall-clock
//! I/O. All timestamps are passed explicitly as parameters so every state
//! machine is 100% deterministic and replayable across Hub, Store, Runner,
//! Native Client, and Wasm.

pub mod admission;
pub mod effects;
pub mod handshake;
pub mod notice;
pub mod notice_policy;
pub mod projection;
pub mod status;
pub mod turn;

pub use admission::{
    apply_steer_supersede, apply_turn_job, expire_lease_on_timeout, lease_expired, queued_blocker,
};
pub use effects::{DomainEffect, OutboxIntent, SessionCheckpoint, fold_delta};
pub use handshake::{
    HandshakeAction, HandshakeEvent, HandshakeState, ResumePromptRef, transition_handshake,
};
pub use notice::NoticeState;
pub use projection::{ProjectionChange, SessionProjection, SessionStateProjection, status_summary};
pub use status::{SessionStatusState, background_phase, is_mirrored_background};
pub use turn::{
    CommutativeTurnEndReading, TurnActivityAxes, TurnLifecycle, TurnOutcome, TurnPhase,
};
