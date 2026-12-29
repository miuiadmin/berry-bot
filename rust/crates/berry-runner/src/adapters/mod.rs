//! Berry Agent Runtime built-in adapters (Berry 2.0 Wave 3 / Constitution G6).
//!
//! Each flavor lives in its own module directory — `adapters/<flavor>/` —
//! with the flavor-agnostic runtime primitives shared behind `crate::kit`
//! (outbound spool, prompt dedup, stream coalescing, permission/question
//! brokers, process supervision). Root-level re-exports in `lib.rs` keep the
//! historical `berry_runner::{acp,claude,codex,pi}` paths stable for tests and
//! helpers.

pub mod acp;
pub mod claude;
pub mod codex;
pub mod pi;
