//! Unified build identity (`BuildStamp`) and API version metadata (`2.2-W0-10` / P9).
//!
//! Pure data types only — this crate intentionally has NO `build.rs` so changing
//! `BERRY_BUILD_*` never invalidates the Cargo cache for `berry-protocol` or its
//! 10+ downstream crates. Leaf artifact crates (`berry-hub`, `berry-runner`,
//! `berry-cli`, `berry-client-wasm`, `berry-client-uniffi`) stamp themselves in
//! their own leaf `build.rs` scripts and construct `BuildStamp` via
//! [`BuildStamp::from_compile_fields`].

use serde::{Deserialize, Serialize};

use crate::protocol::{API_VERSION, PROTOCOL_VERSION};

/// Current event schema generation (matches `BerryEvent` wire envelope v1).
pub const EVENT_SCHEMA_VERSION: u16 = 1;

/// Structured build identity stamped at compile time by every Berry artifact
/// (Hub, Agent Runtime, CLI, Web frontend, Wasm core, Mobile).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildStamp {
    /// Semantic version from root `VERSION` / Cargo workspace (e.g. `"0.2.87"`).
    pub version: String,
    /// Monotonically increasing build number (`git rev-list --count HEAD`).
    /// `None` only in bare local dev builds without stamp env vars.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_number: Option<u64>,
    /// Short commit hash (e.g. `"e4bcec73"`), suffixed `-dirty` if built from
    /// an uncommitted working tree.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub git_sha: String,
    /// RFC 3339 UTC build timestamp (e.g. `"2027-01-01T04:10:00Z"`).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub built_at: String,
    /// Release channel (`"prod"`, `"canary"`, or `"dev"`).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub channel: String,
    /// Target platform triple or label (e.g. `"darwin-arm64"`, `"linux-x64"`, `"web"`).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub target: String,
}

impl BuildStamp {
    /// Build a [`BuildStamp`] from compile-time strings written into `OUT_DIR`
    /// by a leaf crate's `build.rs`.
    pub fn from_compile_fields(
        version: &str,
        build_number_raw: &str,
        git_sha_raw: &str,
        build_label_fallback: &str,
        built_at_raw: &str,
        channel_raw: &str,
        target_raw: &str,
    ) -> Self {
        let build_number = build_number_raw
            .trim()
            .parse::<u64>()
            .ok()
            .filter(|&n| n > 0);
        let sha = git_sha_raw.trim();
        let fallback = build_label_fallback.trim();
        let git_sha = if !sha.is_empty() {
            sha.to_string()
        } else if !fallback.is_empty() && fallback != "unknown" {
            fallback.to_string()
        } else {
            String::new()
        };
        let built_at = built_at_raw.trim().to_string();
        let ch = channel_raw.trim();
        let channel = if ch.is_empty() {
            if build_number.is_some() || !git_sha.is_empty() {
                "prod".to_string()
            } else {
                "dev".to_string()
            }
        } else {
            ch.to_string()
        };
        Self {
            version: version.trim().to_string(),
            build_number,
            git_sha,
            built_at,
            channel,
            target: target_raw.trim().to_string(),
        }
    }

    /// Returns `true` when this artifact was built from a dirty working tree.
    pub fn is_dirty(&self) -> bool {
        self.git_sha.ends_with("-dirty")
    }

    /// Human-readable one-line stamp: `v0.2.87+#4812 (e4bcec73 · 2027-01-01T04:10:00Z)`.
    pub fn display_label(&self) -> String {
        let mut head = format!("v{}", self.version);
        if let Some(num) = self.build_number {
            head.push_str(&format!("+#{num}"));
        }
        let mut meta = Vec::new();
        if !self.git_sha.is_empty() {
            meta.push(self.git_sha.as_str());
        }
        if !self.built_at.is_empty() {
            meta.push(self.built_at.as_str());
        }
        if meta.is_empty() {
            head
        } else {
            format!("{head} ({})", meta.join(" · "))
        }
    }
}

/// Wire & API contract version numbers served by the Hub.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiVersionInfo {
    pub api_version: u16,
    pub protocol_version: u16,
    pub event_schema_version: u16,
}

impl Default for ApiVersionInfo {
    fn default() -> Self {
        Self {
            api_version: API_VERSION,
            protocol_version: PROTOCOL_VERSION,
            event_schema_version: EVENT_SCHEMA_VERSION,
        }
    }
}

/// Response body for `GET /api/v1/version`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionResponse {
    pub hub: BuildStamp,
    pub api: ApiVersionInfo,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_stamp_parses_compile_fields_and_formats_display_label() {
        let stamp = BuildStamp::from_compile_fields(
            "0.2.87",
            "4812",
            "e4bcec73",
            "fallback",
            "2027-01-01T04:10:00Z",
            "prod",
            "linux-x64",
        );
        assert_eq!(stamp.build_number, Some(4812));
        assert_eq!(stamp.git_sha, "e4bcec73");
        assert!(!stamp.is_dirty());
        assert_eq!(
            stamp.display_label(),
            "v0.2.87+#4812 (e4bcec73 · 2027-01-01T04:10:00Z)"
        );
    }

    #[test]
    fn build_stamp_falls_back_to_build_label_and_flags_dirty() {
        let stamp = BuildStamp::from_compile_fields(
            "0.2.87",
            "",
            "",
            "deadbeef-dirty",
            "",
            "",
            "darwin-arm64",
        );
        assert_eq!(stamp.build_number, None);
        assert_eq!(stamp.git_sha, "deadbeef-dirty");
        assert!(stamp.is_dirty());
        assert_eq!(stamp.channel, "prod");
        assert_eq!(stamp.display_label(), "v0.2.87 (deadbeef-dirty)");
    }

    #[test]
    fn dev_build_stamp_omits_empty_optional_fields_in_json() {
        let stamp = BuildStamp::from_compile_fields("0.2.87", "", "", "", "", "", "");
        assert_eq!(stamp.channel, "dev");
        assert_eq!(stamp.display_label(), "v0.2.87");
        let json = serde_json::to_value(&stamp).unwrap();
        assert!(json.get("buildNumber").is_none());
        assert!(json.get("gitSha").is_none());
        assert!(json.get("builtAt").is_none());
        assert_eq!(json["version"], "0.2.87");
        assert_eq!(json["channel"], "dev");
    }
}
