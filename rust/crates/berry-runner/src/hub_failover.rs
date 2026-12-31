//! Multi-Hub failover & automatic primary failback state machine
//! (Berry 2.1 `2.1-W3-05` / `RC-M10`).
//!
//! Replaces naïve single-failure URL rotation with:
//! - Consecutive failure threshold (`DEFAULT_FAILOVER_THRESHOLD = 3`) before
//!   switching away from the active Hub entry;
//! - Anti-flap switch cooldown (`SWITCH_COOLDOWN = 30s`);
//! - Active `/health` probing of the primary entry (`urls[0]`) when running on
//!   a backup entry, failing back automatically after 2 consecutive healthy
//!   probes.

use std::time::{Duration, Instant};

pub const DEFAULT_FAILOVER_THRESHOLD: u32 = 3;
pub const SWITCH_COOLDOWN: Duration = Duration::from_secs(30);
pub const PRIMARY_FAILBACK_STREAK: u32 = 2;

#[derive(Debug, Clone)]
pub struct HubFailoverManager {
    urls: Vec<String>,
    active_idx: usize,
    consecutive_failures: u32,
    failover_threshold: u32,
    last_switch_at: Option<Instant>,
    primary_healthy_streak: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FailoverDecision {
    Stay,
    Switched { from_idx: usize, to_idx: usize },
}

impl HubFailoverManager {
    pub fn new(urls: Vec<String>) -> Self {
        Self::with_threshold(urls, DEFAULT_FAILOVER_THRESHOLD)
    }

    pub fn with_threshold(urls: Vec<String>, threshold: u32) -> Self {
        Self {
            urls,
            active_idx: 0,
            consecutive_failures: 0,
            failover_threshold: threshold.max(1),
            last_switch_at: None,
            primary_healthy_streak: 0,
        }
    }

    pub fn active_url(&self) -> Option<&str> {
        self.urls.get(self.active_idx).map(String::as_str)
    }

    pub fn active_index(&self) -> usize {
        self.active_idx
    }

    pub fn total(&self) -> usize {
        self.urls.len()
    }

    pub fn on_backup(&self) -> bool {
        self.urls.len() > 1 && self.active_idx > 0
    }

    pub fn primary_url(&self) -> Option<&str> {
        self.urls.first().map(String::as_str)
    }

    /// Record the outcome of a connection attempt and decide whether to switch
    /// to the next Hub URL.
    pub fn record_attempt(
        &mut self,
        elapsed: Duration,
        stable_threshold: Duration,
        hub_closed: bool,
        now: Instant,
    ) -> FailoverDecision {
        if hub_closed || elapsed >= stable_threshold {
            self.consecutive_failures = 0;
            return FailoverDecision::Stay;
        }
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        if self.urls.len() <= 1 || self.consecutive_failures < self.failover_threshold {
            return FailoverDecision::Stay;
        }
        if let Some(last) = self.last_switch_at
            && now.saturating_duration_since(last) < SWITCH_COOLDOWN
        {
            return FailoverDecision::Stay;
        }
        let from_idx = self.active_idx;
        self.active_idx = (self.active_idx + 1) % self.urls.len();
        self.consecutive_failures = 0;
        self.primary_healthy_streak = 0;
        self.last_switch_at = Some(now);
        FailoverDecision::Switched {
            from_idx,
            to_idx: self.active_idx,
        }
    }

    /// Record one primary `/health` probe result when currently on a backup
    /// Hub URL. Returns `Switched` back to index `0` once the primary passes
    /// `PRIMARY_FAILBACK_STREAK` consecutive probes and cooldown has elapsed.
    pub fn record_primary_probe(&mut self, healthy: bool, now: Instant) -> FailoverDecision {
        if !self.on_backup() {
            self.primary_healthy_streak = 0;
            return FailoverDecision::Stay;
        }
        if !healthy {
            self.primary_healthy_streak = 0;
            return FailoverDecision::Stay;
        }
        self.primary_healthy_streak = self.primary_healthy_streak.saturating_add(1);
        if self.primary_healthy_streak < PRIMARY_FAILBACK_STREAK {
            return FailoverDecision::Stay;
        }
        if let Some(last) = self.last_switch_at
            && now.saturating_duration_since(last) < SWITCH_COOLDOWN
        {
            return FailoverDecision::Stay;
        }
        let from_idx = self.active_idx;
        self.active_idx = 0;
        self.consecutive_failures = 0;
        self.primary_healthy_streak = 0;
        self.last_switch_at = Some(now);
        FailoverDecision::Switched {
            from_idx,
            to_idx: 0,
        }
    }

    /// Lightweight HTTP `/health` check against the primary Hub URL (`urls[0]`).
    pub async fn probe_primary_health(&self) -> bool {
        let Some(primary) = self.primary_url() else {
            return false;
        };
        let health_url = format!("{}/health", primary.trim_end_matches('/'));
        let Ok(client) = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .build()
        else {
            return false;
        };
        matches!(client.get(&health_url).send().await, Ok(resp) if resp.status().is_success())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_threshold_and_respects_anti_flap_cooldown() {
        let mut mgr = HubFailoverManager::new(vec![
            "https://primary.example".into(),
            "https://backup.example".into(),
        ]);
        let t0 = Instant::now();
        let stable = Duration::from_secs(15);

        assert_eq!(
            mgr.record_attempt(Duration::from_secs(1), stable, false, t0),
            FailoverDecision::Stay
        );
        assert_eq!(
            mgr.record_attempt(Duration::from_secs(1), stable, false, t0),
            FailoverDecision::Stay
        );
        assert_eq!(
            mgr.record_attempt(Duration::from_secs(1), stable, false, t0),
            FailoverDecision::Switched {
                from_idx: 0,
                to_idx: 1
            }
        );
        assert_eq!(mgr.active_url(), Some("https://backup.example"));

        // Immediate rapid failures inside 30s cooldown must not flap back.
        for _ in 0..4 {
            assert_eq!(
                mgr.record_attempt(
                    Duration::from_secs(1),
                    stable,
                    false,
                    t0 + Duration::from_secs(5)
                ),
                FailoverDecision::Stay
            );
        }
    }

    #[test]
    fn fails_back_to_primary_after_consecutive_healthy_probes() {
        let mut mgr = HubFailoverManager::with_threshold(
            vec![
                "https://primary.example".into(),
                "https://backup.example".into(),
            ],
            1,
        );
        let t0 = Instant::now();
        assert_eq!(
            mgr.record_attempt(Duration::from_secs(1), Duration::from_secs(15), false, t0),
            FailoverDecision::Switched {
                from_idx: 0,
                to_idx: 1
            }
        );
        let t1 = t0 + SWITCH_COOLDOWN + Duration::from_secs(1);
        assert_eq!(mgr.record_primary_probe(true, t1), FailoverDecision::Stay);
        assert_eq!(
            mgr.record_primary_probe(true, t1),
            FailoverDecision::Switched {
                from_idx: 1,
                to_idx: 0
            }
        );
        assert_eq!(mgr.active_index(), 0);
    }
}
