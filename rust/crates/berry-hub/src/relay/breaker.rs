//! Track 3-D: per-source provider circuit breaker. A derived, in-memory
//! state machine (not an authority): consecutive provider failures open the
//! breaker for a cooldown, one half-open probe is allowed after it, and a
//! success closes it again. Client-shaped 4xx answers never count.

use std::collections::HashMap;
use std::sync::Mutex;

use berry_protocol::ModelSourceHealth;

#[derive(Debug, Clone, Default)]
struct Entry {
    consecutive_failures: u32,
    /// `0` = closed; otherwise the instant the open cooldown ends.
    open_until: i64,
    half_open: bool,
    last_error_code: Option<String>,
    last_error_at: Option<i64>,
}

#[derive(Debug)]
pub struct RelayBreaker {
    failures_threshold: u64,
    cooldown_ms: i64,
    entries: Mutex<HashMap<String, Entry>>,
}

impl RelayBreaker {
    pub fn new(failures_threshold: u64, cooldown_ms: u64) -> Self {
        Self {
            failures_threshold,
            cooldown_ms: i64::try_from(cooldown_ms).unwrap_or(30_000).max(1_000),
            entries: Mutex::new(HashMap::new()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Entry>> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// `Err(retry_after_seconds)` while the breaker is open. When the open
    /// cooldown has elapsed, one call is let through as the half-open probe.
    pub fn check_at(&self, source: &str, now: i64) -> Result<(), u64> {
        if self.failures_threshold == 0 {
            return Ok(());
        }
        let mut entries = self.lock();
        let Some(entry) = entries.get_mut(source) else {
            return Ok(());
        };
        if entry.half_open {
            return Err(1);
        }
        if entry.open_until == 0 {
            return Ok(());
        }
        if entry.open_until > now {
            let seconds = ((entry.open_until - now + 999) / 1000).max(1);
            return Err(seconds as u64);
        }
        entry.half_open = true;
        Ok(())
    }

    pub fn record_success(&self, source: &str) {
        if self.failures_threshold == 0 {
            return;
        }
        self.lock().remove(source);
    }

    pub fn record_failure(&self, source: &str, code: &str, now: i64) {
        if self.failures_threshold == 0 {
            return;
        }
        let mut entries = self.lock();
        let entry = entries.entry(source.to_string()).or_default();
        entry.last_error_code = Some(code.to_string());
        entry.last_error_at = Some(now);
        if entry.half_open {
            entry.half_open = false;
            entry.open_until = now + self.cooldown_ms;
            return;
        }
        entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
        if u64::from(entry.consecutive_failures) >= self.failures_threshold {
            entry.open_until = now + self.cooldown_ms;
        }
    }

    /// A cancelled call says nothing about the provider: release a half-open
    /// probe so a later call can try.
    pub fn record_neutral(&self, source: &str) {
        if let Some(entry) = self.lock().get_mut(source) {
            entry.half_open = false;
        }
    }

    /// Whether `check_at` would let a call through right now, without taking
    /// the half-open probe (`2.2-W1-04` failover selection peeks at the
    /// backup before giving up the primary's answer).
    pub fn would_allow(&self, source: &str, now: i64) -> bool {
        if self.failures_threshold == 0 {
            return true;
        }
        let entries = self.lock();
        match entries.get(source) {
            None => true,
            Some(entry) => !entry.half_open && (entry.open_until == 0 || entry.open_until <= now),
        }
    }

    /// Health of every given source, in order (closed for ones never seen).
    pub fn snapshot(&self, sources: &[String]) -> Vec<ModelSourceHealth> {
        let entries = self.lock();
        sources
            .iter()
            .map(|source| match entries.get(source) {
                None => ModelSourceHealth {
                    source_id: source.clone(),
                    state: "closed".to_string(),
                    consecutive_failures: 0,
                    open_until_ms: None,
                    last_error_code: None,
                    last_error_at: None,
                },
                Some(entry) => {
                    let state = if entry.half_open {
                        "half_open"
                    } else if entry.open_until != 0 {
                        "open"
                    } else {
                        "closed"
                    };
                    ModelSourceHealth {
                        source_id: source.clone(),
                        state: state.to_string(),
                        consecutive_failures: entry.consecutive_failures,
                        open_until_ms: (entry.open_until != 0).then_some(entry.open_until),
                        last_error_code: entry.last_error_code.clone(),
                        last_error_at: entry.last_error_at,
                    }
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn breaker_opens_after_threshold_half_opens_and_closes_on_success() {
        let breaker = RelayBreaker::new(2, 1_000);
        assert!(breaker.check_at("src_a", 0).is_ok());
        breaker.record_failure("src_a", "gateway-unreachable", 100);
        assert!(breaker.check_at("src_a", 100).is_ok());
        breaker.record_failure("src_a", "gateway-first-byte-timeout", 200);
        // Open until 1200.
        assert_eq!(breaker.check_at("src_a", 300), Err(1));
        assert_eq!(breaker.check_at("src_a", 1199), Err(1));
        // Cooldown elapsed: one half-open probe is let through, a second is refused.
        assert!(breaker.check_at("src_a", 1200).is_ok());
        assert!(breaker.check_at("src_a", 1200).is_err());
        breaker.record_failure("src_a", "gateway-unreachable", 1250);
        assert_eq!(breaker.check_at("src_a", 1300), Err(1));
        assert!(breaker.check_at("src_a", 2250).is_ok());
        breaker.record_success("src_a");
        assert!(breaker.check_at("src_a", 2250).is_ok());
        assert!(breaker.check_at("src_a", 2250).is_ok());
        let snap = breaker.snapshot(&["src_a".to_string()]);
        assert_eq!(snap[0].state, "closed");
    }

    #[test]
    fn a_cancelled_half_open_probe_is_released_and_zero_disables() {
        let breaker = RelayBreaker::new(1, 10_000);
        breaker.record_failure("src_a", "gateway-stream-failed", 0);
        assert!(breaker.check_at("src_a", 10_000).is_ok());
        assert!(breaker.check_at("src_a", 10_000).is_err());
        breaker.record_neutral("src_a");
        assert!(breaker.check_at("src_a", 10_001).is_ok());

        let disabled = RelayBreaker::new(0, 10_000);
        for _ in 0..10 {
            disabled.record_failure("src_a", "gateway-unreachable", 0);
        }
        assert!(disabled.check_at("src_a", 0).is_ok());
    }

    #[test]
    fn would_allow_peeks_without_taking_the_half_open_probe() {
        let breaker = RelayBreaker::new(1, 1_000);
        assert!(breaker.would_allow("src_a", 0));
        breaker.record_failure("src_a", "gateway-503", 100);
        assert!(!breaker.would_allow("src_a", 200));
        assert!(breaker.would_allow("src_a", 1_100));
        // The peek did not flip the breaker into half-open.
        assert!(breaker.check_at("src_a", 1_100).is_ok());
        assert!(!breaker.would_allow("src_a", 1_100));
        assert!(breaker.check_at("src_a", 1_100).is_err());
        assert!(RelayBreaker::new(0, 1_000).would_allow("src_a", 0));
    }
}
