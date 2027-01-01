//! In-process SQL query latency histograms exposed by the hub's `/metrics`.
//!
//! Query labels are `&'static str` chosen at the callsite from a small fixed
//! set, so metric cardinality is bounded by construction. Timers are RAII so
//! early returns and errors are still observed.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

/// Fixed buckets (seconds) for one store query / transaction.
pub const SQL_BUCKETS: [f64; 14] = [
    0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0,
];
pub const SQL_BUCKET_COUNT: usize = SQL_BUCKETS.len() + 1;

#[derive(Debug, Clone, Default)]
struct Histogram {
    buckets: [u64; SQL_BUCKET_COUNT],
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
        let index = SQL_BUCKETS
            .iter()
            .position(|bound| value <= *bound)
            .unwrap_or(SQL_BUCKETS.len());
        self.buckets[index] += 1;
        self.count += 1;
        self.sum += value;
    }
}

fn metrics() -> &'static Mutex<HashMap<&'static str, Histogram>> {
    static METRICS: OnceLock<Mutex<HashMap<&'static str, Histogram>>> = OnceLock::new();
    METRICS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Records one SQL query duration when dropped (unless disarmed).
pub struct QueryTimer {
    label: &'static str,
    started: Instant,
}

impl QueryTimer {
    pub fn start(label: &'static str) -> Self {
        Self {
            label,
            started: Instant::now(),
        }
    }
}

impl Drop for QueryTimer {
    fn drop(&mut self) {
        observe(self.label, self.started.elapsed().as_secs_f64());
    }
}

/// Record one SQL query duration under a bounded static label.
pub fn observe(label: &'static str, seconds: f64) {
    metrics()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .entry(label)
        .or_default()
        .observe(seconds);
}

#[derive(Debug, Clone, PartialEq)]
pub struct SqlQuerySnapshot {
    pub query: String,
    pub buckets: [u64; SQL_BUCKET_COUNT],
    pub count: u64,
    pub sum: f64,
}

pub fn sql_query_snapshots() -> Vec<SqlQuerySnapshot> {
    let guard = metrics()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut rows: Vec<SqlQuerySnapshot> = guard
        .iter()
        .map(|(query, histogram)| SqlQuerySnapshot {
            query: (*query).to_string(),
            buckets: histogram.buckets,
            count: histogram.count,
            sum: histogram.sum,
        })
        .collect();
    rows.sort_by(|left, right| left.query.cmp(&right.query));
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn observes_bounded_buckets_and_raii_timer_records() {
        let mut histogram = Histogram::default();
        histogram.observe(-1.0);
        histogram.observe(0.0005);
        histogram.observe(0.02);
        histogram.observe(100.0);
        assert_eq!(histogram.count, 4);
        assert_eq!(histogram.buckets.iter().sum::<u64>(), 4);
        {
            let _timer = QueryTimer::start("test.timer");
        }
        assert!(
            sql_query_snapshots()
                .iter()
                .any(|row| row.query == "test.timer" && row.count >= 1)
        );
    }
}
