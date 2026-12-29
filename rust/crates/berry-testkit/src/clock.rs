//! Manual deterministic clock for tests (Constitution G3: time is an
//! explicit input, never read from the environment inside a state machine).

use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

/// A cloneable fake clock in milliseconds since the Unix epoch.
#[derive(Debug, Clone)]
pub struct FakeClock {
    now_ms: Arc<AtomicI64>,
}

impl Default for FakeClock {
    fn default() -> Self {
        Self::new(0)
    }
}

impl FakeClock {
    /// Start the clock at `start_ms`.
    pub fn new(start_ms: i64) -> Self {
        Self {
            now_ms: Arc::new(AtomicI64::new(start_ms)),
        }
    }

    /// Read the current fake time.
    pub fn now_ms(&self) -> i64 {
        self.now_ms.load(Ordering::SeqCst)
    }

    /// Advance by `delta_ms` (negative values move backwards; tests do not).
    pub fn advance(&self, delta_ms: i64) -> i64 {
        self.now_ms.fetch_add(delta_ms, Ordering::SeqCst) + delta_ms
    }

    /// Set the current fake time.
    pub fn set(&self, ms: i64) {
        self.now_ms.store(ms, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fake_clock_is_manual_and_shared_across_clones() {
        let clock = FakeClock::new(1_000);
        let handle = clock.clone();
        assert_eq!(handle.now_ms(), 1_000);
        assert_eq!(clock.advance(250), 1_250);
        assert_eq!(handle.now_ms(), 1_250);
        handle.set(42);
        assert_eq!(clock.now_ms(), 42);
    }
}
