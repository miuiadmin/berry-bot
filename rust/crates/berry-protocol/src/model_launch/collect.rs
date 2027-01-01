//! Machine setup collection shapes (`hub.collect` / `hub.probe`), split out
//! of `model_launch` to keep each file within the architecture line budget.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::ProbeResult;

// ---------------------------------------------------------------------------
// Reading a machine's setup (hub → runner request; the answer carries the
// machine's keys to the hub, never the other way)
// ---------------------------------------------------------------------------

/// `hub.collect`: read the agent setups and the named keys on this machine.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CollectModelSetupRequest {
    /// Read Claude Code's setup (`~/.claude/settings.json`).
    #[serde(default)]
    pub claude: bool,
    /// Environment variables to read the values of (the catalog knows their
    /// names from the machine's own dsh routes).
    #[serde(default)]
    pub key_env_names: Vec<String>,
}

/// `hub.probe`: try gateways from this machine with its own keys, which the
/// request does not carry. A gateway the machine holds no key for is
/// `skipped`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProbeModelSourcesRequest {
    pub sources: Vec<ProbeSource>,
}

/// One gateway to try.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSource {
    pub id: String,
    pub base_url: String,
    /// The protocol dsh uses with the gateway; it decides how the gateway
    /// is asked. Absent means `anthropic-messages`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    /// A model of the gateway, for the one-token request used when the
    /// gateway lists nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probe_model: Option<String>,
    /// The variable the machine's own dsh route reads this gateway's key
    /// from, when the catalog knows it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh_key_env: Option<String>,
}

/// What a machine's probes came to.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProbeModelSourcesResponse {
    pub results: Vec<ProbeSourceResults>,
}

/// A gateway's two results.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSourceResults {
    pub id: String,
    pub claude: ProbeResult,
    pub dsh: ProbeResult,
}

/// Claude Code's setup as read on a machine.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CollectedClaudeSetup {
    /// `managed` (address and key read) | `legacy` | `unconfigured`.
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_env_name: Option<String>,
    /// The key, when one was read. Only ever sent to the hub.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    /// The seat values the machine's settings resolve.
    #[serde(default)]
    pub seats: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// One gateway (channel) a supported agent platform on a machine is
/// configured with — collected from the platform's own configuration and
/// reported up to the hub by `hub.collect` (2.2-W1-08 / P10).
///
/// The models are exactly the ones the platform config declares; nothing is
/// discovered from the gateway's `/v1/models` listing.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CollectedGateway {
    /// Platform the channel comes from: `claude` | `codex` | `dsh` | an ACP
    /// flavor id (`pi`, `cursor`, `opencode`, `copilot`, `agy`, ...).
    pub platform: String,
    /// Channel / route / provider name as the platform's config names it.
    #[serde(default)]
    pub channel: String,
    /// What the platform shows for the channel (display name), when it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// Upstream protocol: `anthropic-messages` | `openai-responses` |
    /// `openai-completions` | `google-generative-ai`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    /// The key / token the platform is configured with. Only ever sent up to
    /// the hub (which seals it and dispatches it back to the bound runtime).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Environment variable the platform reads the key from, when it names one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_env: Option<String>,
    /// Models the platform config declares for this channel.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
    /// The model a new session on the platform starts with, when configured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    /// Extra platform facts kept as they were.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

/// `hub.collect` answer.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CollectModelSetupResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude: Option<CollectedClaudeSetup>,
    /// Every credential the machine's dsh holds, by environment variable
    /// name (its credentials file's `refs`), as far as it was read.
    #[serde(default)]
    pub key_refs: BTreeMap<String, String>,
    /// Every gateway the machine's supported platforms are configured with
    /// (2.2-W1-08 / P10). Absent on older runners — the hub keeps working
    /// from `claude` alone then.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub gateways: Vec<CollectedGateway>,
}
