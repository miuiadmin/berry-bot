//! Hub → Runtime push of the embedded model gateway's routes (2.2-W1-08 /
//! P10). Every channel bound to a runtime (`servingRuntimeId`) is dispatched
//! to that runtime with its gateway key; upstream connections are only ever
//! made from the serving runtime's own embedded gateway.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// One model route for a runtime's embedded gateway.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GatewayRouteConfig {
    /// Exact model id the gateway answers to.
    pub model: String,
    /// The catalog source (channel) this route belongs to.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_id: String,
    /// Channel / route name the platform config gave it.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub channel: String,
    /// Upstream protocol: `anthropic-messages` | `openai-responses` |
    /// `openai-completions` | `google-generative-ai`.
    pub upstream_protocol: String,
    /// Upstream gateway root. Only sent for a route this runtime serves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// The upstream key, sealed at rest in the hub and only ever sent to the
    /// runtime that serves the channel. Never logged or shown back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Model name to send upstream when it differs from the inbound one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_model: Option<String>,
    /// This channel is served by another runtime: the local gateway forwards
    /// the call to the hub relay with the agent's session token instead of
    /// dialing an upstream itself (`2.2-W1-08` / P10).
    #[serde(default, skip_serializing_if = "is_false")]
    pub relay_via_hub: bool,
    /// The agent facet the hub relay path uses for this channel (`claude` |
    /// `dsh` | `codex`), for a `relay_via_hub` route.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_agent: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// `hub.gateway.configure` params: the full route table of one runtime's
/// embedded gateway at `revision`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GatewayConfigureParams {
    pub runtime_id: String,
    #[serde(default)]
    pub revision: i64,
    /// A hub-derived token this runtime's gateway accepts from the hub's
    /// relay (`x-berry-source-id` selects the channel). Never shown back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_token: Option<String>,
    /// `<hub>/api/v1/relay`: where this runtime's gateway forwards a call for
    /// a channel served by another runtime.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_base_url: Option<String>,
    #[serde(default)]
    pub routes: Vec<GatewayRouteConfig>,
}

/// `hub.gateway.configure` answer.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GatewayConfigureResponse {
    pub runtime_id: String,
    pub revision: i64,
    pub applied: usize,
}
