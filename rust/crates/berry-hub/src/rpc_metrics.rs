//! In-process Hub -> Runner RPC latency histograms for `/metrics` (2.2-W1-06).
//!
//! Method and outcome labels are bounded to a fixed allowlist so callers cannot
//! grow metric cardinality.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

/// Fixed buckets (seconds) for one runner RPC round trip.
pub const RPC_BUCKETS: [f64; 11] = [
    0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 30.0, 180.0,
];
pub const RPC_BUCKET_COUNT: usize = RPC_BUCKETS.len() + 1;

#[derive(Debug, Clone, Default)]
struct Histogram {
    buckets: [u64; RPC_BUCKET_COUNT],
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
        let index = RPC_BUCKETS
            .iter()
            .position(|bound| value <= *bound)
            .unwrap_or(RPC_BUCKETS.len());
        self.buckets[index] += 1;
        self.count += 1;
        self.sum += value;
    }
}

fn metrics() -> &'static Mutex<HashMap<(String, String), Histogram>> {
    static METRICS: OnceLock<Mutex<HashMap<(String, String), Histogram>>> = OnceLock::new();
    METRICS.get_or_init(|| Mutex::new(HashMap::new()))
}

static PING_RTT_METRICS: OnceLock<Mutex<Histogram>> = OnceLock::new();
static PING_SEND_METRICS: OnceLock<Mutex<Histogram>> = OnceLock::new();
static PING_SEND_DROPS: AtomicU64 = AtomicU64::new(0);

fn ping_snapshot(slot: &'static OnceLock<Mutex<Histogram>>, outcome: &str) -> RpcHistogramSnapshot {
    let histogram = slot
        .get_or_init(|| Mutex::new(Histogram::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    RpcHistogramSnapshot {
        method: "hub.ping".to_string(),
        outcome: outcome.to_string(),
        buckets: histogram.buckets,
        count: histogram.count,
        sum: histogram.sum,
    }
}

/// Record the round trip from sending `hub.ping` to receiving `hub.pong`.
pub fn observe_ping_rtt(seconds: f64) {
    PING_RTT_METRICS
        .get_or_init(|| Mutex::new(Histogram::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .observe(seconds);
}

/// Hub-side wait from queuing `hub.ping` to the writer putting it on the socket.
pub fn observe_ping_send_wait(seconds: f64) {
    PING_SEND_METRICS
        .get_or_init(|| Mutex::new(Histogram::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .observe(seconds);
}

/// A ping that could not even be queued because the control-frame channel was full.
pub fn record_ping_send_dropped() {
    PING_SEND_DROPS.fetch_add(1, Ordering::Relaxed);
}

/// Total hub.ping frames dropped before reaching the writer queue.
pub fn ping_send_dropped_total() -> u64 {
    PING_SEND_DROPS.load(Ordering::Relaxed)
}

/// Snapshot of the hub.ping -> hub.pong round-trip histogram.
pub fn ping_rtt_snapshot() -> RpcHistogramSnapshot {
    ping_snapshot(&PING_RTT_METRICS, "pong")
}

/// Snapshot of the hub-side hub.ping control-frame send-wait histogram.
pub fn ping_send_wait_snapshot() -> RpcHistogramSnapshot {
    ping_snapshot(&PING_SEND_METRICS, "send")
}

fn normalize_method(method: &str) -> &'static str {
    match method {
        "hub.command.prompt" => "hub.command.prompt",
        "hub.command.cancel" => "hub.command.cancel",
        "hub.collect" => "hub.collect",
        "hub.relay_open" => "hub.relay_open",
        "hub.relay_req_chunk" => "hub.relay_req_chunk",
        "hub.relay_abort" => "hub.relay_abort",
        "hub.relay_pause" | "hub.relay_resume" => "hub.relay_hold",
        "hub.steer" => "hub.steer",
        "hub.probe" => "hub.probe",
        "hub.local" => "hub.local",
        "hub.ping" => "hub.ping",
        "terminal.open" | "terminal.close" => "terminal",
        "runner.upgrade" => "runner.upgrade",
        _ => "other",
    }
}

fn normalize_outcome(outcome: &str) -> &'static str {
    match outcome {
        "ok" => "ok",
        "timeout" => "timeout",
        "unreachable" => "unreachable",
        "disconnected" => "disconnected",
        _ => "error",
    }
}

/// Record one finished `runner_request` round trip.
pub fn observe(method: &str, outcome: &str, duration_secs: f64) {
    let key = (
        normalize_method(method).to_string(),
        normalize_outcome(outcome).to_string(),
    );
    metrics()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .entry(key)
        .or_default()
        .observe(duration_secs);
}

#[derive(Debug, Clone, PartialEq)]
pub struct RpcHistogramSnapshot {
    pub method: String,
    pub outcome: String,
    pub buckets: [u64; RPC_BUCKET_COUNT],
    pub count: u64,
    pub sum: f64,
}

pub fn snapshots() -> Vec<RpcHistogramSnapshot> {
    let guard = metrics()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut rows: Vec<RpcHistogramSnapshot> = guard
        .iter()
        .map(|((method, outcome), histogram)| RpcHistogramSnapshot {
            method: method.clone(),
            outcome: outcome.clone(),
            buckets: histogram.buckets,
            count: histogram.count,
            sum: histogram.sum,
        })
        .collect();
    rows.sort_by(|left, right| (&left.method, &left.outcome).cmp(&(&right.method, &right.outcome)));
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_are_bounded_and_buckets_count_every_observation() {
        assert_eq!(normalize_method("hub.unknown.thing"), "other");
        assert_eq!(normalize_outcome("weird"), "error");
        let mut histogram = Histogram::default();
        histogram.observe(-1.0);
        histogram.observe(0.02);
        histogram.observe(10.0);
        assert_eq!(histogram.count, 3);
        assert_eq!(histogram.buckets.iter().sum::<u64>(), 3);
        observe_ping_rtt(0.02);
        observe_ping_send_wait(0.001);
        record_ping_send_dropped();
        let ping = ping_rtt_snapshot();
        assert_eq!(ping.method, "hub.ping");
        assert!(ping.count >= 1);
        assert!(ping_send_wait_snapshot().count >= 1);
        assert!(ping_send_dropped_total() >= 1);
    }
}
