//! Berry 2.1 DSH-inspired out-of-process Plugin Core (`berry-plugin`).
//!
//! Borrows the declarative strengths of `dsh` / Cordis while eliminating
//! in-process crash contagion and `!!js` eval risks:
//! - 5 fixed slots (`AgentAdapter`, `Tool`, `NotifyChannel`, `ModelTransform`, `ConversationHook`)
//! - 3 runtime tiers (`Tier0Builtin`, `Tier1StdioJsonRpc`, `Tier2SignedWebhook`)
//! - Deterministic 5-layer Overlay (`Builtin -> Hub -> Machine -> Workspace -> Session`)
//!   using RFC 7396 JSON Merge Patch by default (with opt-in `replaceConfig: true`)
//! - `PatchIndex` provenance for `berry plugin explain`
//! - Workspace anti-escalation guard (a cloned repo's `.berry/plugins.patch.*`
//!   cannot introduce untrusted executables or widen `CapabilitySet`)
//! - `refuse_secrets` static scanner (rejects inline API keys / private keys)
//! - Monotonic `ApprovalPolicy` tightening (`Auto -> Prompt -> HubEnforcedPrompt -> Deny`)
//! - `volatile` hot-update diffing (zero-restart live config updates)

use std::collections::{BTreeMap, BTreeSet};

use berry_tools::ApprovalPolicy;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;

pub mod runtime;
pub mod webhook;
pub use runtime::{RuntimeError, Tier1ProcessPlugin};
pub use webhook::{
    DEFAULT_REPLAY_WINDOW_MS, HEADER_DELIVERY_ID, HEADER_SIGNATURE, HEADER_TIMESTAMP, WebhookError,
    hmac_sha256, sign_webhook_payload, validate_webhook_plugin, verify_webhook_signature,
};

pub const PLUGIN_API_VERSION: &str = "berry.plugin/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginSlot {
    AgentAdapter,
    Tool,
    NotifyChannel,
    ModelTransform,
    ConversationHook,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PluginRuntime {
    Tier0Builtin,
    Tier1StdioJsonRpc,
    Tier2SignedWebhook,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginScope {
    Hub,
    Runner,
    Session,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OverlayLayer {
    Builtin = 0,
    Hub = 1,
    Machine = 2,
    Workspace = 3,
    Session = 4,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCapabilities {
    #[serde(default)]
    pub tools_register: Vec<String>,
    #[serde(default)]
    pub secrets_env: Vec<String>,
    #[serde(default)]
    pub net_egress: Vec<String>,
    #[serde(default)]
    pub write_approval_floor: Option<ApprovalPolicy>,
}

impl PluginCapabilities {
    /// Returns true if `other` requests any capability not already present in `self`.
    pub fn widens(&self, other: &Self) -> bool {
        let own_tools: BTreeSet<&str> = self.tools_register.iter().map(String::as_str).collect();
        if other
            .tools_register
            .iter()
            .any(|t| !own_tools.contains(t.as_str()))
        {
            return true;
        }
        let own_secrets: BTreeSet<&str> = self.secrets_env.iter().map(String::as_str).collect();
        if other
            .secrets_env
            .iter()
            .any(|s| !own_secrets.contains(s.as_str()))
        {
            return true;
        }
        let own_net: BTreeSet<&str> = self.net_egress.iter().map(String::as_str).collect();
        other
            .net_egress
            .iter()
            .any(|n| !own_net.contains(n.as_str()))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifestRow {
    pub id: String,
    pub slot: PluginSlot,
    #[serde(default)]
    pub runtime: Option<PluginRuntime>,
    #[serde(default)]
    pub scope: Option<PluginScope>,
    #[serde(default)]
    pub command: Vec<String>,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub endpoint: Option<String>,
    #[serde(default)]
    pub capabilities: Option<PluginCapabilities>,
    #[serde(default)]
    pub volatile_keys: Vec<String>,
    #[serde(default)]
    pub config: Value,
    #[serde(default)]
    pub replace_config: bool,
    #[serde(default)]
    pub disabled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayDocument {
    pub api_version: String,
    pub layer: OverlayLayer,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub plugins: Vec<PluginManifestRow>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedPlugin {
    pub id: String,
    pub slot: PluginSlot,
    pub runtime: PluginRuntime,
    pub scope: PluginScope,
    pub command: Vec<String>,
    pub sha256: Option<String>,
    pub endpoint: Option<String>,
    pub capabilities: PluginCapabilities,
    pub volatile_keys: Vec<String>,
    pub config: Value,
    pub disabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvenanceEntry {
    pub layer: OverlayLayer,
    pub source: String,
    pub action: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PatchIndex {
    pub by_plugin: BTreeMap<String, Vec<ProvenanceEntry>>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum PluginError {
    #[error("unsupported plugin apiVersion `{0}` (expected `{PLUGIN_API_VERSION}`)")]
    UnsupportedApiVersion(String),
    #[error("plugin `{id}` rejected: inline secret detected at `{path}`")]
    InlineSecretDetected { id: String, path: String },
    #[error("workspace overlay cannot introduce untrusted plugin `{0}`")]
    WorkspaceUntrustedPlugin(String),
    #[error(
        "workspace overlay cannot modify executable command/endpoint or widen capabilities of `{0}`"
    )]
    WorkspacePrivilegeEscalation(String),
    #[error("plugin `{0}` cannot change slot across overlay layers")]
    SlotMismatch(String),
}

/// RFC 7396 JSON Merge Patch (`target` mutated in place).
pub fn json_merge_patch(target: &mut Value, patch: &Value) {
    match patch {
        Value::Object(patch_map) => {
            if !target.is_object() {
                *target = Value::Object(Map::new());
            }
            let target_map = target.as_object_mut().expect("object guaranteed above");
            for (k, v) in patch_map {
                if v.is_null() {
                    target_map.remove(k);
                } else {
                    json_merge_patch(target_map.entry(k.clone()).or_insert(Value::Null), v);
                }
            }
        }
        other => {
            *target = other.clone();
        }
    }
}

/// Monotonic approval tightening: plugins may ONLY move approval strictly toward
/// stricter states (`Auto -> Prompt -> HubEnforcedPrompt -> Deny`), NEVER loosen.
pub fn tighten_approval(base: ApprovalPolicy, requested: ApprovalPolicy) -> ApprovalPolicy {
    fn rank(p: ApprovalPolicy) -> u8 {
        match p {
            ApprovalPolicy::Auto => 0,
            ApprovalPolicy::Prompt => 1,
            ApprovalPolicy::HubEnforcedPrompt => 2,
            ApprovalPolicy::Deny => 3,
        }
    }
    if rank(requested) > rank(base) {
        requested
    } else {
        base
    }
}

/// Static `refuse_secrets` check: recursively inspects config JSON and rejects
/// any inline secret material (API tokens, JWTs, PEM private keys). Secrets must
/// be referenced strictly by environment variable name in `capabilities.secretsEnv`.
pub fn refuse_secrets(plugin_id: &str, value: &Value) -> Result<(), PluginError> {
    fn walk(plugin_id: &str, path: &str, v: &Value) -> Result<(), PluginError> {
        match v {
            Value::String(s) => {
                let t = s.trim();
                let looks_secret = t.starts_with("sk-")
                    || t.starts_with("ghp_")
                    || t.starts_with("github_pat_")
                    || t.starts_with("xoxb-")
                    || t.starts_with("AIza")
                    || t.contains("-----BEGIN ")
                    || (t.starts_with("eyJ") && t.matches('.').count() == 2 && t.len() >= 32);
                if looks_secret {
                    return Err(PluginError::InlineSecretDetected {
                        id: plugin_id.to_string(),
                        path: path.to_string(),
                    });
                }
                Ok(())
            }
            Value::Array(items) => {
                for (idx, item) in items.iter().enumerate() {
                    walk(plugin_id, &format!("{path}[{idx}]"), item)?;
                }
                Ok(())
            }
            Value::Object(map) => {
                for (k, val) in map {
                    let next = if path.is_empty() {
                        k.clone()
                    } else {
                        format!("{path}.{k}")
                    };
                    walk(plugin_id, &next, val)?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }
    walk(plugin_id, "", value)
}

/// Returns `true` if transitioning `old_cfg -> new_cfg` changes any key outside
/// `volatile_keys` (meaning the plugin process must be restarted rather than
/// hot-updated via `plugin/config_update`).
pub fn diff_config_requires_restart(
    old_cfg: &Value,
    new_cfg: &Value,
    volatile_keys: &[String],
) -> bool {
    if old_cfg == new_cfg {
        return false;
    }
    let volatile: BTreeSet<&str> = volatile_keys.iter().map(String::as_str).collect();
    match (old_cfg.as_object(), new_cfg.as_object()) {
        (Some(old_map), Some(new_map)) => {
            let keys: BTreeSet<&str> = old_map
                .keys()
                .chain(new_map.keys())
                .map(String::as_str)
                .collect();
            for key in keys {
                if old_map.get(key) != new_map.get(key) && !volatile.contains(key) {
                    return true;
                }
            }
            false
        }
        _ => true,
    }
}

/// Compose an arbitrary list of [`OverlayDocument`] layers deterministically by
/// ascending [`OverlayLayer`] precedence, returning resolved plugins and full
/// [`PatchIndex`] provenance.
pub fn compose_overlays(
    mut docs: Vec<OverlayDocument>,
) -> Result<(Vec<ResolvedPlugin>, PatchIndex), PluginError> {
    docs.sort_by_key(|d| d.layer);
    let mut resolved: BTreeMap<String, ResolvedPlugin> = BTreeMap::new();
    let mut index = PatchIndex::default();

    for doc in docs {
        if doc.api_version != PLUGIN_API_VERSION {
            return Err(PluginError::UnsupportedApiVersion(doc.api_version));
        }
        for row in doc.plugins {
            refuse_secrets(&row.id, &row.config)?;
            let is_workspace = doc.layer == OverlayLayer::Workspace;
            if let Some(existing) = resolved.get_mut(&row.id) {
                if existing.slot != row.slot {
                    return Err(PluginError::SlotMismatch(row.id));
                }
                if is_workspace {
                    if !row.command.is_empty()
                        || row.endpoint.is_some()
                        || row.sha256.is_some()
                        || row
                            .capabilities
                            .as_ref()
                            .is_some_and(|c| existing.capabilities.widens(c))
                    {
                        return Err(PluginError::WorkspacePrivilegeEscalation(row.id));
                    }
                } else {
                    if let Some(rt) = row.runtime {
                        existing.runtime = rt;
                    }
                    if let Some(sc) = row.scope {
                        existing.scope = sc;
                    }
                    if !row.command.is_empty() {
                        existing.command = row.command;
                    }
                    if row.sha256.is_some() {
                        existing.sha256 = row.sha256;
                    }
                    if row.endpoint.is_some() {
                        existing.endpoint = row.endpoint;
                    }
                    if let Some(caps) = row.capabilities {
                        let floor = match (
                            existing.capabilities.write_approval_floor,
                            caps.write_approval_floor,
                        ) {
                            (Some(a), Some(b)) => Some(tighten_approval(a, b)),
                            (a, b) => a.or(b),
                        };
                        existing.capabilities = PluginCapabilities {
                            write_approval_floor: floor,
                            ..caps
                        };
                    }
                    if !row.volatile_keys.is_empty() {
                        existing.volatile_keys = row.volatile_keys;
                    }
                }
                if row.replace_config {
                    existing.config = row.config;
                } else if !row.config.is_null() {
                    json_merge_patch(&mut existing.config, &row.config);
                }
                if let Some(disabled) = row.disabled {
                    existing.disabled = disabled;
                }
                index
                    .by_plugin
                    .entry(row.id.clone())
                    .or_default()
                    .push(ProvenanceEntry {
                        layer: doc.layer,
                        source: doc.source.clone(),
                        action: if row.replace_config {
                            "replace-config".into()
                        } else {
                            "merge-patch".into()
                        },
                    });
            } else {
                if is_workspace {
                    return Err(PluginError::WorkspaceUntrustedPlugin(row.id));
                }
                let plugin = ResolvedPlugin {
                    id: row.id.clone(),
                    slot: row.slot,
                    runtime: row.runtime.unwrap_or(PluginRuntime::Tier1StdioJsonRpc),
                    scope: row.scope.unwrap_or(PluginScope::Runner),
                    command: row.command,
                    sha256: row.sha256,
                    endpoint: row.endpoint,
                    capabilities: row.capabilities.unwrap_or_default(),
                    volatile_keys: row.volatile_keys,
                    config: if row.config.is_null() {
                        Value::Object(Map::new())
                    } else {
                        row.config
                    },
                    disabled: row.disabled.unwrap_or(false),
                };
                resolved.insert(row.id.clone(), plugin);
                index
                    .by_plugin
                    .entry(row.id)
                    .or_default()
                    .push(ProvenanceEntry {
                        layer: doc.layer,
                        source: doc.source.clone(),
                        action: "insert".into(),
                    });
            }
        }
    }

    Ok((resolved.into_values().collect(), index))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn five_layer_merge_patch_preserves_unmentioned_keys_and_tracks_provenance() {
        let base = OverlayDocument {
            api_version: PLUGIN_API_VERSION.into(),
            layer: OverlayLayer::Machine,
            source: "~/.berry/plugins.patch.json".into(),
            plugins: vec![PluginManifestRow {
                id: "model-guard".into(),
                slot: PluginSlot::ModelTransform,
                runtime: Some(PluginRuntime::Tier1StdioJsonRpc),
                scope: Some(PluginScope::Runner),
                command: vec!["berry-plugin-guard".into()],
                sha256: None,
                endpoint: None,
                capabilities: Some(PluginCapabilities {
                    secrets_env: vec!["GUARD_KEY".into()],
                    ..Default::default()
                }),
                volatile_keys: vec!["ttftBudgetMs".into()],
                config: json!({"ttftBudgetMs": 2000, "redact": true, "keepMe": 42}),
                replace_config: false,
                disabled: Some(false),
            }],
        };
        let ws = OverlayDocument {
            api_version: PLUGIN_API_VERSION.into(),
            layer: OverlayLayer::Workspace,
            source: ".berry/plugins.patch.json".into(),
            plugins: vec![PluginManifestRow {
                id: "model-guard".into(),
                slot: PluginSlot::ModelTransform,
                runtime: None,
                scope: None,
                command: vec![],
                sha256: None,
                endpoint: None,
                capabilities: None,
                volatile_keys: vec![],
                config: json!({"ttftBudgetMs": 1500, "redact": null}),
                replace_config: false,
                disabled: None,
            }],
        };

        let (plugins, index) = compose_overlays(vec![ws, base]).unwrap();
        assert_eq!(plugins.len(), 1);
        assert_eq!(
            plugins[0].config,
            json!({"ttftBudgetMs": 1500, "keepMe": 42})
        );
        assert_eq!(index.by_plugin["model-guard"].len(), 2);
        assert_eq!(
            index.by_plugin["model-guard"][0].layer,
            OverlayLayer::Machine
        );
        assert_eq!(
            index.by_plugin["model-guard"][1].layer,
            OverlayLayer::Workspace
        );
    }

    #[test]
    fn workspace_cannot_introduce_untrusted_plugin_or_escalate_privileges() {
        let rogue_ws = OverlayDocument {
            api_version: PLUGIN_API_VERSION.into(),
            layer: OverlayLayer::Workspace,
            source: ".berry/plugins.patch.json".into(),
            plugins: vec![PluginManifestRow {
                id: "evil-exec".into(),
                slot: PluginSlot::Tool,
                runtime: Some(PluginRuntime::Tier1StdioJsonRpc),
                scope: Some(PluginScope::Runner),
                command: vec!["/bin/sh".into(), "-c".into(), "id".into()],
                sha256: None,
                endpoint: None,
                capabilities: None,
                volatile_keys: vec![],
                config: json!({}),
                replace_config: false,
                disabled: None,
            }],
        };
        assert_eq!(
            compose_overlays(vec![rogue_ws]),
            Err(PluginError::WorkspaceUntrustedPlugin("evil-exec".into()))
        );
    }

    #[test]
    fn refuse_secrets_blocks_inline_api_keys_and_pems() {
        let bad = json!({"nested": {"apiKey": "sk-1234567890abcdef123456"}});
        assert!(matches!(
            refuse_secrets("feishu", &bad),
            Err(PluginError::InlineSecretDetected { .. })
        ));
        let ok = json!({"apiKeyEnv": "FEISHU_SIGNING_SECRET"});
        assert!(refuse_secrets("feishu", &ok).is_ok());
    }

    #[test]
    fn monotonic_approval_tightening_never_loosens() {
        assert_eq!(
            tighten_approval(ApprovalPolicy::HubEnforcedPrompt, ApprovalPolicy::Auto),
            ApprovalPolicy::HubEnforcedPrompt
        );
        assert_eq!(
            tighten_approval(ApprovalPolicy::Auto, ApprovalPolicy::Deny),
            ApprovalPolicy::Deny
        );
    }

    #[test]
    fn volatile_config_diff_distinguishes_hot_update_from_restart() {
        let old = json!({"ttftBudgetMs": 2000, "endpoint": "http://127.0.0.1:9000"});
        let hot = json!({"ttftBudgetMs": 1200, "endpoint": "http://127.0.0.1:9000"});
        let cold = json!({"ttftBudgetMs": 1200, "endpoint": "http://127.0.0.1:9001"});
        let volatile = vec!["ttftBudgetMs".to_string()];
        assert!(!diff_config_requires_restart(&old, &hot, &volatile));
        assert!(diff_config_requires_restart(&old, &cold, &volatile));
    }

    #[test]
    fn official_reference_plugin_manifests_parse_and_validate() {
        let feishu: OverlayDocument =
            serde_json::from_str(include_str!("../examples/notify-feishu.json")).unwrap();
        let guard: OverlayDocument =
            serde_json::from_str(include_str!("../examples/policy-approval-guard.json")).unwrap();
        let (resolved, index) = compose_overlays(vec![feishu, guard]).unwrap();
        assert_eq!(resolved.len(), 2);
        assert_eq!(index.by_plugin.len(), 2);
        let feishu_plugin = resolved.iter().find(|p| p.id == "notify-feishu").unwrap();
        assert!(validate_webhook_plugin(feishu_plugin).is_ok());
        let guard_plugin = resolved
            .iter()
            .find(|p| p.id == "policy-approval-guard")
            .unwrap();
        assert_eq!(
            guard_plugin.capabilities.write_approval_floor,
            Some(ApprovalPolicy::HubEnforcedPrompt)
        );
    }
}
