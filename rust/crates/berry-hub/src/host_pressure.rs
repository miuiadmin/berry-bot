//! Host-pressure-aware turn slot capacity (`2.2-W1-03`).
//!
//! Runners report `capabilities.hostHealth` in `runner.hello` and refresh it
//! on every `runner.heartbeat` (normally 15s). While the host is genuinely
//! overloaded the hub keeps fewer turn slots open so it stops stacking more
//! work onto a machine that is already saturated. The policy is pure and
//! deterministic: the same snapshot and clock always produce the same slot
//! count, and an absent, stale or unparseable snapshot never lowers capacity.
//!
//! Freshness is measured against the hub clock at the moment the snapshot was
//! received, not the runner's own `capturedAt`: the two hosts' clocks may
//! drift, and a runner that stopped heartbeating must not pin capacity down
//! forever.

use serde_json::Value;

/// How long a host-health snapshot stays fresh, in hub-clock milliseconds.
pub const HOST_HEALTH_STALE_MS: i64 = 120_000;

const CPU_HIGH_PERCENT: f64 = 90.0;
const CPU_SEVERE_PERCENT: f64 = 97.0;
const MEMORY_HIGH_PERCENT: f64 = 92.0;
const MEMORY_SEVERE_PERCENT: f64 = 96.0;
const LOAD_HIGH_FACTOR: f64 = 1.5;
const LOAD_SEVERE_FACTOR: f64 = 2.0;

/// A parsed host-health snapshot, held on the live runner handle.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HostHealthSnapshot {
    /// Hub-clock ms when the hello/heartbeat carrying this snapshot arrived.
    pub received_at_ms: i64,
    pub cpu_percent: Option<f64>,
    pub memory_percent: Option<f64>,
    pub load1: Option<f64>,
    pub cpu_cores: Option<u32>,
}

/// How loaded the host looks right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostPressureLevel {
    Normal,
    High,
    Severe,
}

impl HostHealthSnapshot {
    /// Parse a `hostHealth` JSON object as the runner sends it (see
    /// `berry_runner::host_health::HostHealth::to_json`). Returns `None` when
    /// the value carries no usable metric, so an empty or malformed report is
    /// treated as absent rather than as pressure.
    pub fn from_json(value: &Value, received_at_ms: i64) -> Option<Self> {
        let object = value.as_object()?;
        let number = |keys: &[&str]| -> Option<f64> {
            keys.iter()
                .find_map(|key| object.get(*key))
                .and_then(Value::as_f64)
                .filter(|metric| metric.is_finite())
        };
        let cpu_percent = number(&["cpuPercent", "cpu_percent"]);
        let memory_percent = number(&["memoryPercent", "memory_percent"]);
        let load1 = number(&["load1", "load1m"]);
        let cpu_cores = object
            .get("cpuCores")
            .or_else(|| object.get("cpuCount"))
            .and_then(Value::as_u64)
            .and_then(|cores| u32::try_from(cores).ok())
            .filter(|cores| *cores > 0);
        if cpu_percent.is_none()
            && memory_percent.is_none()
            && load1.is_none()
            && cpu_cores.is_none()
        {
            return None;
        }
        Some(Self {
            received_at_ms,
            cpu_percent,
            memory_percent,
            load1,
            cpu_cores,
        })
    }

    /// Whether the hub received this snapshot recently enough to trust it.
    pub fn is_fresh(&self, now_ms: i64) -> bool {
        now_ms.saturating_sub(self.received_at_ms) <= HOST_HEALTH_STALE_MS
    }

    /// Classify the snapshot from the metrics it actually carries.
    pub fn level(&self) -> HostPressureLevel {
        let load_ratio = match (self.load1, self.cpu_cores) {
            (Some(load), Some(cores)) => Some(load / f64::from(cores)),
            _ => None,
        };
        let severe = self.cpu_percent.is_some_and(|v| v >= CPU_SEVERE_PERCENT)
            || self
                .memory_percent
                .is_some_and(|v| v >= MEMORY_SEVERE_PERCENT)
            || load_ratio.is_some_and(|ratio| ratio >= LOAD_SEVERE_FACTOR);
        if severe {
            return HostPressureLevel::Severe;
        }
        let high = self.cpu_percent.is_some_and(|v| v >= CPU_HIGH_PERCENT)
            || self
                .memory_percent
                .is_some_and(|v| v >= MEMORY_HIGH_PERCENT)
            || load_ratio.is_some_and(|ratio| ratio >= LOAD_HIGH_FACTOR);
        if high {
            HostPressureLevel::High
        } else {
            HostPressureLevel::Normal
        }
    }
}

/// Effective turn slots for a runner that advertised `base` capacity.
///
/// A fresh high-pressure snapshot trims one slot; a severe snapshot halves
/// the capacity (rounding down). Capacity never drops below 1: a connected
/// runner always gets to run a turn when idle, so a single long interactive
/// session cannot deadlock behind the pressure guard. An absent or stale
/// snapshot, or an older runner that reported no health, leaves `base`
/// unchanged.
pub fn effective_capacity(base: u32, snapshot: Option<&HostHealthSnapshot>, now_ms: i64) -> u32 {
    if base == 0 {
        return 0;
    }
    let Some(snapshot) = snapshot.filter(|health| health.is_fresh(now_ms)) else {
        return base;
    };
    match snapshot.level() {
        HostPressureLevel::Normal => base,
        HostPressureLevel::High => base.saturating_sub(1).max(1),
        HostPressureLevel::Severe => (base / 2).max(1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn health(cpu: Option<f64>, memory: Option<f64>, load1: Option<f64>, cores: u32) -> Value {
        let mut object = serde_json::Map::new();
        if let Some(cpu) = cpu {
            object.insert("cpuPercent".into(), json!(cpu));
        }
        if let Some(memory) = memory {
            object.insert("memoryPercent".into(), json!(memory));
        }
        if let Some(load1) = load1 {
            object.insert("load1".into(), json!(load1));
        }
        object.insert("cpuCores".into(), json!(cores));
        Value::Object(object)
    }

    #[test]
    fn parses_canonical_and_legacy_field_names() {
        let parsed = HostHealthSnapshot::from_json(
            &json!({"cpuPercent": 12.5, "memoryPercent": 40.0, "load1m": 0.5, "cpuCount": 8}),
            1000,
        )
        .unwrap();
        assert_eq!(parsed.cpu_percent, Some(12.5));
        assert_eq!(parsed.memory_percent, Some(40.0));
        assert_eq!(parsed.load1, Some(0.5));
        assert_eq!(parsed.cpu_cores, Some(8));
        assert_eq!(parsed.received_at_ms, 1000);
        assert!(HostHealthSnapshot::from_json(&json!({}), 1000).is_none());
        assert!(HostHealthSnapshot::from_json(&json!({"cpuPercent": "bad"}), 1000).is_none());
    }

    #[test]
    fn normal_health_keeps_advertised_capacity() {
        let snapshot =
            HostHealthSnapshot::from_json(&health(Some(40.0), Some(50.0), Some(2.0), 8), 10)
                .unwrap();
        assert_eq!(snapshot.level(), HostPressureLevel::Normal);
        assert_eq!(effective_capacity(8, Some(&snapshot), 100), 8);
        assert_eq!(effective_capacity(8, None, 100), 8);
    }

    #[test]
    fn high_pressure_trims_one_slot_and_severe_halves() {
        let high =
            HostHealthSnapshot::from_json(&health(Some(90.0), Some(50.0), None, 8), 10).unwrap();
        assert_eq!(high.level(), HostPressureLevel::High);
        assert_eq!(effective_capacity(8, Some(&high), 100), 7);
        assert_eq!(effective_capacity(1, Some(&high), 100), 1);

        let severe = HostHealthSnapshot::from_json(&health(Some(97.0), None, None, 8), 10).unwrap();
        assert_eq!(severe.level(), HostPressureLevel::Severe);
        assert_eq!(effective_capacity(8, Some(&severe), 100), 4);
        assert_eq!(effective_capacity(1, Some(&severe), 100), 1);

        let mem = HostHealthSnapshot::from_json(&health(None, Some(96.0), None, 8), 10).unwrap();
        assert_eq!(mem.level(), HostPressureLevel::Severe);
        let load = HostHealthSnapshot::from_json(&health(None, None, Some(12.0), 8), 10).unwrap();
        assert_eq!(load.level(), HostPressureLevel::High);
        assert_eq!(effective_capacity(8, Some(&load), 100), 7);
        let load_severe =
            HostHealthSnapshot::from_json(&health(None, None, Some(16.0), 8), 10).unwrap();
        assert_eq!(load_severe.level(), HostPressureLevel::Severe);
        // Without a core count the load cannot be normalized: no pressure.
        let no_cores = HostHealthSnapshot::from_json(&json!({"load1": 100.0}), 10).unwrap();
        assert_eq!(no_cores.level(), HostPressureLevel::Normal);
    }

    #[test]
    fn stale_snapshot_does_not_hold_capacity_down() {
        let severe = HostHealthSnapshot::from_json(&health(Some(99.0), None, None, 8), 10).unwrap();
        assert_eq!(
            effective_capacity(8, Some(&severe), 10 + HOST_HEALTH_STALE_MS),
            4
        );
        assert_eq!(
            effective_capacity(8, Some(&severe), 10 + HOST_HEALTH_STALE_MS + 1),
            8
        );
    }
}
