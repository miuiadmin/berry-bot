//! Machine registry DTOs for `GET /api/v1/machines` (`2.2-W0-11`).
//!
//! The hub's `MachineDto` carries the live runner's host-health snapshot
//! (`health`), the build it is on (`runnerBuild`), its A/B runtime slot
//! (`slot` / `generation` / `role`) and the drain lease (`draining` /
//! `drainingUntil`). Everything is optional with serde defaults so older hubs
//! and older runners stay readable; an absent health snapshot stays `null`
//! and is never replaced by fabricated zeroes.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Runner host-health snapshot (`capabilities.hostHealth`, `MachineDto.health`).
///
/// Accepts both the canonical `MachineHealth` field names and the legacy
/// runner fields (`capturedAt`, `cpuCores`, `load1`).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineHealthDto {
    #[serde(default, alias = "capturedAt")]
    pub collected_at: Option<i64>,
    #[serde(default, alias = "cpuCores")]
    pub cpu_count: Option<u32>,
    #[serde(default, alias = "load1")]
    pub load1m: Option<f64>,
    #[serde(default)]
    pub cpu_percent: Option<f64>,
    #[serde(default)]
    pub memory_percent: Option<f64>,
    #[serde(default)]
    pub uptime_seconds: Option<f64>,
    #[serde(default)]
    pub disk_total_bytes: Option<u64>,
    #[serde(default)]
    pub disk_used_bytes: Option<u64>,
    #[serde(default)]
    pub disk_available_bytes: Option<u64>,
}

/// The build a connected runner reported (`runnerBuild`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineBuildDto {
    pub id: String,
    #[serde(default)]
    pub platform: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub sha256: String,
}

/// One runner machine returned by `GET /api/v1/machines` (and
/// `GET /api/v1/machines/:id`). Mirrors the hub's `MachineDto` (camelCase):
/// `{id, namespace, name, runnerVersion, capabilities, onlineState,
/// lastSeenAt, createdAt, updatedAt, health, runnerBuild, metadata, draining,
/// drainingUntil, slot, generation, role}`. Unknown fields are ignored and
/// absent optional fields default so older/newer hubs stay compatible.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineDto {
    pub id: String,
    #[serde(default)]
    pub namespace: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub runner_version: Option<String>,
    #[serde(default)]
    pub capabilities: Option<Value>,
    /// `"online"` | `"offline"` (hub `onlineState`).
    #[serde(default)]
    pub online_state: String,
    #[serde(default)]
    pub last_seen_at: Option<i64>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    /// Runner host health (`2.2-W0-11`); serialized as `null` when absent.
    #[serde(default)]
    pub health: Option<MachineHealthDto>,
    /// Build identity of the connected runner, when the hub resolved one.
    #[serde(default)]
    pub runner_build: Option<MachineBuildDto>,
    /// Static runner metadata (`host`, `platform`, `happyCliVersion`, ...).
    #[serde(default)]
    pub metadata: Option<Value>,
    /// A `drain` upgrade currently holds this machine's new prompts.
    #[serde(default)]
    pub draining: bool,
    /// Drain lease deadline (hub-clock ms) while `draining` is set.
    #[serde(default)]
    pub draining_until: Option<i64>,
    /// A/B runtime slot the active runner announced (`a` | `b`).
    #[serde(default)]
    pub slot: Option<String>,
    /// A/B generation of the active runner.
    #[serde(default)]
    pub generation: Option<u64>,
    /// Runtime role (`active` | `candidate` | `draining`).
    #[serde(default)]
    pub role: Option<String>,
}

impl MachineDto {
    /// True when the hub reports the runner as online (`onlineState == "online"`).
    pub fn is_online(&self) -> bool {
        self.online_state == "online"
    }
}

/// `GET /api/v1/machines` response: `{machines: [MachineDto]}`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MachineListResponse {
    #[serde(default)]
    pub machines: Vec<MachineDto>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn health_and_build_roundtrip_with_legacy_aliases() {
        let dto: MachineDto = serde_json::from_value(json!({
            "id": "m1",
            "namespace": "default",
            "name": "host",
            "onlineState": "online",
            "health": {
                "capturedAt": 42,
                "cpuCores": 8,
                "load1": 2.5,
                "cpuPercent": 18.0,
                "memoryPercent": 64.0,
                "uptimeSeconds": 3600,
                "diskTotalBytes": 1000,
                "diskUsedBytes": 750,
                "diskAvailableBytes": 250
            },
            "runnerBuild": {
                "id": "b1",
                "platform": "darwin",
                "version": "0.2.87",
                "sha256": "abc"
            },
            "draining": true,
            "drainingUntil": 9999,
            "slot": "b",
            "generation": 2,
            "role": "active"
        }))
        .unwrap();
        let health = dto.health.as_ref().unwrap();
        assert_eq!(health.collected_at, Some(42));
        assert_eq!(health.cpu_count, Some(8));
        assert_eq!(health.load1m, Some(2.5));
        assert_eq!(health.disk_used_bytes, Some(750));
        assert_eq!(dto.runner_build.as_ref().unwrap().sha256, "abc");
        assert_eq!(dto.slot.as_deref(), Some("b"));
        assert_eq!(dto.generation, Some(2));
        assert_eq!(dto.role.as_deref(), Some("active"));
        assert!(dto.draining);
        assert_eq!(dto.draining_until, Some(9999));

        let encoded = serde_json::to_value(&dto).unwrap();
        assert_eq!(encoded["health"]["collectedAt"], 42);
        assert_eq!(encoded["slot"], "b");
    }

    #[test]
    fn missing_health_serializes_as_null_not_zeroes() {
        let dto: MachineDto = serde_json::from_value(json!({
            "id": "m2",
            "onlineState": "offline"
        }))
        .unwrap();
        assert!(dto.health.is_none());
        let encoded = serde_json::to_value(&dto).unwrap();
        assert!(encoded.as_object().unwrap().contains_key("health"));
        assert!(encoded["health"].is_null());
        assert_eq!(encoded["draining"], false);
    }
}
