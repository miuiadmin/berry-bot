//! In-process model-relay latency histograms for `/metrics`.
//!
//! Labels are bounded to known agent families and outcomes so a caller cannot
//! grow the metric cardinality; no session/user identifiers are recorded.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

/// Fixed buckets (seconds) for relay call duration and first-byte latency.
pub const RELAY_BUCKETS: [f64; 12] = [
    0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 120.0, 300.0,
];
pub const RELAY_BUCKET_COUNT: usize = RELAY_BUCKETS.len() + 1;

#[derive(Debug, Clone, Default)]
struct Histogram {
    buckets: [u64; RELAY_BUCKET_COUNT],
    count: u64,
    sum: f64,
}

impl Histogram {
    fn observe(&mut self, seconds: f64) {
        let value = if seconds.is_finite() && seconds >= 0.0 {
            seconds
        } else {
            0.0
        };
        let index = RELAY_BUCKETS
            .iter()
            .position(|bound| value <= *bound)
            .unwrap_or(RELAY_BUCKETS.len());
        self.buckets[index] += 1;
        self.count += 1;
        self.sum += value;
    }
}

#[derive(Debug, Default)]
struct RelayMetrics {
    calls: HashMap<(String, String), Histogram>,
    first_byte: HashMap<String, Histogram>,
}

fn metrics() -> &'static Mutex<RelayMetrics> {
    static METRICS: OnceLock<Mutex<RelayMetrics>> = OnceLock::new();
    METRICS.get_or_init(|| Mutex::new(RelayMetrics::default()))
}

fn normalize_agent(agent: &str) -> &'static str {
    match agent.trim().to_ascii_lowercase().as_str() {
        "claude" => "claude",
        "codex" => "codex",
        "dsh" => "dsh",
        "pi" => "pi",
        "gemini" => "gemini",
        "openai" => "openai",
        "cursor" => "cursor",
        "berry" => "berry",
        "copilot" => "copilot",
        "agy" => "agy",
        "zcode" => "zcode",
        "" => "unknown",
        _ => "other",
    }
}

fn normalize_outcome(outcome: &str) -> &'static str {
    match outcome {
        "ok" => "ok",
        "error" => "error",
        "cancelled" => "cancelled",
        "refused" => "refused",
        _ => "other",
    }
}

/// Record one finished relay call.
pub fn observe_call(agent: &str, outcome: &str, duration_secs: f64, first_byte_secs: Option<f64>) {
    let agent = normalize_agent(agent);
    let outcome = normalize_outcome(outcome);
    let mut guard = metrics()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .calls
        .entry((agent.to_string(), outcome.to_string()))
        .or_default()
        .observe(duration_secs);
    if let Some(first_byte) = first_byte_secs {
        guard
            .first_byte
            .entry(agent.to_string())
            .or_default()
            .observe(first_byte);
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RelayHistogramSnapshot {
    pub agent: String,
    pub outcome: Option<String>,
    pub buckets: [u64; RELAY_BUCKET_COUNT],
    pub count: u64,
    pub sum: f64,
}

/// Sorted snapshots of finished-call duration histograms (`outcome` present).
pub fn call_snapshots() -> Vec<RelayHistogramSnapshot> {
    let guard = metrics()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut rows: Vec<RelayHistogramSnapshot> = guard
        .calls
        .iter()
        .map(|((agent, outcome), histogram)| RelayHistogramSnapshot {
            agent: agent.clone(),
            outcome: Some(outcome.clone()),
            buckets: histogram.buckets,
            count: histogram.count,
            sum: histogram.sum,
        })
        .collect();
    rows.sort_by(|left, right| (&left.agent, &left.outcome).cmp(&(&right.agent, &right.outcome)));
    rows
}

/// Sorted snapshots of first-byte histograms (`outcome` absent).
pub fn first_byte_snapshots() -> Vec<RelayHistogramSnapshot> {
    let guard = metrics()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut rows: Vec<RelayHistogramSnapshot> = guard
        .first_byte
        .iter()
        .map(|(agent, histogram)| RelayHistogramSnapshot {
            agent: agent.clone(),
            outcome: None,
            buckets: histogram.buckets,
            count: histogram.count,
            sum: histogram.sum,
        })
        .collect();
    rows.sort_by(|left, right| left.agent.cmp(&right.agent));
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_unbounded_labels_and_buckets() {
        assert_eq!(normalize_agent("Claude"), "claude");
        assert_eq!(normalize_agent("user-supplied"), "other");
        assert_eq!(normalize_outcome("weird"), "other");
        let mut histogram = Histogram::default();
        histogram.observe(-1.0);
        histogram.observe(0.01);
        histogram.observe(5.0);
        assert_eq!(histogram.count, 3);
        assert_eq!(histogram.buckets.iter().sum::<u64>(), 3);
    }
}
