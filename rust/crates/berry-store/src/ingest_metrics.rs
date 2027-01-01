//! In-process ingest-path histograms exposed by the hub's `/metrics`.
//!
//! These are bounded, lock-protected counters kept beside the append path so
//! `/metrics` never has to scan `session_events` for lag or transaction time.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

/// Fixed buckets (seconds) shared by ingest lag and append-transaction time.
pub const INGEST_BUCKETS: [f64; 12] = [
    0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 5.0, 10.0, 30.0, 60.0, 120.0, 300.0,
];
/// One extra slot for the implicit `+Inf` bucket.
pub const INGEST_BUCKET_COUNT: usize = INGEST_BUCKETS.len() + 1;

#[derive(Debug, Clone, Default)]
struct Histogram {
    buckets: [u64; INGEST_BUCKET_COUNT],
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
        let index = INGEST_BUCKETS
            .iter()
            .position(|bound| value <= *bound)
            .unwrap_or(INGEST_BUCKETS.len());
        self.buckets[index] += 1;
        self.count += 1;
        self.sum += value;
    }
}

#[derive(Debug, Default)]
struct IngestMetrics {
    lag: HashMap<String, Histogram>,
    append_tx: Histogram,
}

fn metrics() -> &'static Mutex<IngestMetrics> {
    static METRICS: OnceLock<Mutex<IngestMetrics>> = OnceLock::new();
    METRICS.get_or_init(|| Mutex::new(IngestMetrics::default()))
}

/// Record `ingested_at - timestamp` for one newly appended event.
pub fn observe_event_lag(origin: &str, seconds: f64) {
    let mut guard = metrics()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .lag
        .entry(origin.to_string())
        .or_default()
        .observe(seconds);
}

/// Record one `append_events_in_tx` execution duration.
pub fn observe_append_tx(seconds: f64) {
    let mut guard = metrics()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.append_tx.observe(seconds);
}

/// One Prometheus histogram snapshot for ingest lag (label: `origin`).
#[derive(Debug, Clone, PartialEq)]
pub struct IngestLagSnapshot {
    pub origin: String,
    /// Non-cumulative bucket counts; the final slot is `+Inf`.
    pub buckets: [u64; INGEST_BUCKET_COUNT],
    pub count: u64,
    pub sum: f64,
}

/// Snapshot of all ingest-lag histograms, sorted by origin.
pub fn ingest_lag_snapshots() -> Vec<IngestLagSnapshot> {
    let guard = metrics()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut rows: Vec<IngestLagSnapshot> = guard
        .lag
        .iter()
        .map(|(origin, histogram)| IngestLagSnapshot {
            origin: origin.clone(),
            buckets: histogram.buckets,
            count: histogram.count,
            sum: histogram.sum,
        })
        .collect();
    rows.sort_by(|left, right| left.origin.cmp(&right.origin));
    rows
}

/// Snapshot of the append-transaction duration histogram.
pub fn append_tx_snapshot() -> IngestLagSnapshot {
    let guard = metrics()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    IngestLagSnapshot {
        origin: String::new(),
        buckets: guard.append_tx.buckets,
        count: guard.append_tx.count,
        sum: guard.append_tx.sum,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn observes_bounded_buckets_without_overflow() {
        let mut histogram = Histogram::default();
        histogram.observe(-1.0);
        histogram.observe(0.01);
        histogram.observe(5.0);
        histogram.observe(f64::NAN);
        assert_eq!(histogram.count, 4);
        assert_eq!(histogram.buckets[0], 3); // <= 0.05 (clamped 0 for negative/NaN)
        assert_eq!(histogram.buckets[6], 1); // <= 5.0
        assert_eq!(histogram.buckets.iter().sum::<u64>(), 4);
        assert!(histogram.sum.is_finite());
    }
}
