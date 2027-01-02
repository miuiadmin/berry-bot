//! Deterministic test foundation for Berry 2.0 (Wave 0 / Definition of Done).
//!
//! Provides the pieces every crate's tests share instead of hand-rolling:
//!
//! * [`FakeClock`] — a manual, deterministic clock (no wall-clock reads);
//! * [`fault`] — event-stream fault injection (drop, duplicate, swap, seq gap)
//!   used by the replay / dedup / cursor-order gates;
//! * [`trace`] — the **one golden trace fixture** that berry-domain,
//!   berry-store, berry-client-kernel and berry-client-wasm all fold, and the
//!   [`GoldenSummary`] they must converge to (Constitution G1 / G2 / G5 / G7).
//!
//! This crate is a development-only dependency. It must never be linked by a
//! production binary.

pub mod all_events;
pub mod clock;
pub mod fault;
pub mod trace;

pub use all_events::{ALL_EVENTS_EPOCH, ALL_EVENTS_SESSION_ID, all_events_trace};
pub use clock::FakeClock;
pub use fault::{FaultControl, apply_faults};
pub use trace::{
    GOLDEN_EPOCH, GOLDEN_SESSION_ID, GoldenSummary, domain_summary, golden_content_revision,
    golden_summary, golden_trace, summarize_via_domain,
};
