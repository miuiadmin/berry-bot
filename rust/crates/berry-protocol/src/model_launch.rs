//! Model catalog, model launch and the hub's model relay (Parity E-07,
//! E-08, H-12).
//!
//! A session runs on a *gateway* (an OpenAI-, Anthropic- or Google-compatible
//! endpoint) and on one of its *models*. The hub keeps the catalog of
//! gateways and models, holds the gateways' keys, and states with every
//! prompt how the session's agent is to reach its model for that turn: a
//! [`ModelLaunchPlan`], which carries no key. An agent on a machine reaches a
//! gateway through the hub's relay with the session's [`RelayGrant`] — a
//! short-lived token for exactly the gateways the plan names — unless the
//! gateway is on the machine's own loopback address, which only that machine
//! can reach (`key_here`).
//!
//! The wire shapes follow the legacy TypeScript hub's (`shared/src/
//! modelCatalog.ts`) so the old web shell's settings page and pickers map onto
//! them unchanged.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

/// The agents whose model calls can go through the hub's relay.
pub const RELAY_AGENTS: &[&str] = &["claude", "dsh", "codex"];
pub const CODEX_DEFAULT_PROTOCOL: &str = "openai-responses";
/// The protocols dsh talks to a gateway with.
pub const DSH_PROTOCOLS: &[&str] = &[
    "anthropic-messages",
    "openai-responses",
    "openai-completions",
    "google-generative-ai",
];
/// The protocol a gateway without one is spoken to with.
pub const DSH_DEFAULT_PROTOCOL: &str = "anthropic-messages";
/// The name of the machine's own fixed dsh route (its `llm-deepseek` plugin).
pub const DSH_OWN_ROUTE: &str = "deepseek-official";
/// Key environment variable of a catalog route: `BERRY_DSH_KEY_<8 hex>`.
pub const DSH_KEY_ENV_PREFIX: &str = "BERRY_DSH_KEY_";
/// Key environment variable of the pointed fixed route.
pub const DSH_FIXED_KEY_ENV: &str = "BERRY_DSH_KEY_FIXED";
/// The environment keys a launch plan may set for Claude Code (including
/// empty-string blankers for conflicting user settings).
pub const CLAUDE_LAUNCH_ENV_KEYS: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_GATEWAY",
    "CLAUDE_CODE_USE_MANTLE",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS",
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
];

/// Keys blanked with `""` so conflicting settings of the machine's own Claude
/// Code installation do not leak across gateways.
pub const CLAUDE_LAUNCH_BLANK_ENV_KEYS: &[&str] = &[
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_GATEWAY",
    "CLAUDE_CODE_USE_MANTLE",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS",
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
];

/// Idle lifetime of a session's relay token.
pub const RELAY_TOKEN_IDLE_MS: i64 = 12 * 60 * 60 * 1000;
/// How long the hub keeps the record of the calls that went through it.
pub const RELAY_AUDIT_DAYS: u32 = 7;

/// The route name a gateway is mounted under in dsh: `berry-<id>`.
pub fn catalog_route_name(source_id: &str) -> String {
    format!("berry-{}", source_id.trim_start_matches("src_"))
}

/// The key environment variable a catalog route reads: `BERRY_DSH_KEY_<id>`.
pub fn catalog_key_env_name(source_id: &str) -> String {
    format!(
        "{DSH_KEY_ENV_PREFIX}{}",
        source_id.trim_start_matches("src_")
    )
}

/// A dsh picker value: the JSON pair `["<route>","<model>"]`, opaque on the
/// ACP wire. `None` when `value` is not one.
pub fn parse_dsh_model_value(value: &str) -> Option<(String, String)> {
    let trimmed = value.trim();
    if !trimmed.starts_with('[') {
        return None;
    }
    let pair: Vec<Value> = serde_json::from_str(trimmed).ok()?;
    match (pair.first(), pair.get(1)) {
        (Some(Value::String(route)), Some(Value::String(model))) if !route.is_empty() => {
            Some((route.clone(), model.clone()))
        }
        _ => None,
    }
}

/// A dsh picker value for `route` and `model`.
pub fn dsh_model_value(route: &str, model: &str) -> String {
    Value::Array(vec![
        Value::String(route.to_string()),
        Value::String(model.to_string()),
    ])
    .to_string()
}

/// The model value as a session of an agent that names models by their pair
/// (dsh) is to store it. dsh knows a model by the pair exactly as it writes
/// it — `["route","model"]`, no spaces — and answers `unknown model option`
/// to the same pair spelled any other way; a picker that sends it spaced is
/// put right. Anything that is not a pair of two strings stays as it is.
pub fn canonical_model_value(text: &str) -> String {
    let trimmed = text.trim();
    match serde_json::from_str::<Vec<Value>>(trimmed) {
        Ok(parts) if parts.len() == 2 => match (parts[0].as_str(), parts[1].as_str()) {
            (Some(route), Some(model)) => dsh_model_value(route.trim(), model.trim()),
            _ => trimmed.to_string(),
        },
        _ => trimmed.to_string(),
    }
}

/// The gateway a catalog route name stands for: `berry-<id>`, or `hapi-<id>`
/// — the name the catalog's routes went by before the rename. A session
/// started then still names its gateway that way, and dsh opens it on that
/// name or not at all.
pub fn source_id_of_catalog_route(route: &str) -> Option<String> {
    let id = route
        .strip_prefix("berry-")
        .or_else(|| route.strip_prefix("hapi-"))?;
    (id.len() == 8
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()))
    .then(|| format!("src_{id}"))
}

/// Strip the `[1m]` / `[1M]` suffix of a Claude Code model string.
pub fn strip_claude_1m_suffix(model: &str) -> &str {
    let trimmed = model.trim_end();
    for suffix in ["[1m]", "[1M]"] {
        if let Some(stripped) = trimmed.strip_suffix(suffix) {
            return stripped;
        }
    }
    trimmed
}

/// A model string with its `[1M]` suffix spelled `[1m]`.
pub fn normalize_claude_1m_suffix(model: &str) -> String {
    let bare = strip_claude_1m_suffix(model);
    if bare.len() == model.trim_end().len() {
        model.to_string()
    } else {
        format!("{bare}[1m]")
    }
}

/// `src_<id>:<model>`: the catalog's picker value for a Claude Code model.
pub fn claude_catalog_value(source_id: &str, claude_model: &str) -> String {
    format!("{source_id}:{claude_model}")
}

/// Split a Claude Code picker value that names a gateway.
pub fn parse_claude_catalog_value(value: &str) -> Option<(String, String)> {
    parse_catalog_value(value)
}

/// `src_<id>:<model>`: the catalog's picker value for a Codex CLI model
/// (Track 3-A2 — same shape as Claude Code's, validated rather than split on
/// the first colon).
pub fn codex_catalog_value(source_id: &str, model: &str) -> String {
    format!("{source_id}:{model}")
}

/// Split a Codex CLI picker value that names a gateway.
pub fn parse_codex_catalog_value(value: &str) -> Option<(String, String)> {
    parse_catalog_value(value)
}

fn parse_catalog_value(value: &str) -> Option<(String, String)> {
    let (source, model) = value.trim().split_once(':')?;
    let gateway = source.len() == 12
        && source.starts_with("src_")
        && source[4..]
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    (gateway && !model.trim().is_empty()).then(|| (source.to_string(), model.trim().to_string()))
}

/// One address written the ways people and tools write it, as one string:
/// trimmed, without a trailing slash, the host in lower case, without the
/// default port of its scheme, `localhost` as `127.0.0.1`. The path stays as
/// it is, and `http` stays apart from `https`. What is not an http(s) URL is
/// only trimmed and stripped of its trailing slashes. The hub merges gateways
/// by this.
pub fn normalize_gateway_url(url: &str) -> String {
    let trimmed = url.trim();
    let bare = trimmed.trim_end_matches('/');
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return bare.to_string();
    };
    let scheme = format!("{scheme}:").to_ascii_lowercase();
    if scheme != "http:" && scheme != "https:" {
        return bare.to_string();
    }
    // authority ends at the first `/`, `?` or `#`; an IPv6 host is bracketed.
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let tail = &rest[authority_end..];
    let (host, port) = split_host_port(authority);
    let host = if host.contains(':') {
        format!("[{}]", host.to_ascii_lowercase())
    } else if host == "localhost" {
        "127.0.0.1".to_string()
    } else {
        host.to_ascii_lowercase()
    };
    let default_port = if scheme == "https:" { "443" } else { "80" };
    let port = port
        .filter(|port| !port.is_empty() && *port != default_port)
        .map(|port| format!(":{port}"))
        .unwrap_or_default();
    let tail = tail.split('#').next().unwrap_or(tail);
    let (path, query) = tail.split_once('?').unwrap_or((tail, ""));
    let path = path.trim_end_matches('/');
    let query = if query.is_empty() {
        String::new()
    } else {
        format!("?{query}")
    };
    format!("{scheme}//{host}{port}{path}{query}")
}

/// `host[:port]` of an URL authority (`[::1]:8080` included).
fn split_host_port(authority: &str) -> (&str, Option<&str>) {
    if let Some(bracketed) = authority.strip_prefix('[') {
        let (host, rest) = bracketed.split_once(']').unwrap_or((bracketed, ""));
        return (host, rest.strip_prefix(':'));
    }
    match authority.rsplit_once(':') {
        Some((host, port)) if port.chars().all(|c| c.is_ascii_digit()) => (host, Some(port)),
        _ => (authority, None),
    }
}

/// Whether a gateway address is the machine's own: `127.0.0.0/8`, `::1` or
/// `localhost`. Anything that does not parse as an URL is not.
pub fn is_loopback_gateway(url: &str) -> bool {
    let trimmed = url.trim();
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return false;
    };
    if scheme != "http" && scheme != "https" {
        return false;
    }
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (host, _) = split_host_port(&rest[..authority_end]);
    if host == "localhost" || host == "::1" {
        return true;
    }
    let mut octets = host.split('.');
    let first = octets.next();
    let is_ipv4 = matches!(first, Some("127"))
        && octets.by_ref().take(3).all(|octet| {
            !octet.is_empty() && octet.len() <= 3 && octet.chars().all(|c| c.is_ascii_digit())
        });
    is_ipv4 && octets.next().is_none()
}

/// The address a gateway is spoken to at for a protocol: the one the catalog
/// has, minus a trailing `/v1` for `anthropic-messages` (the incoming path
/// already begins with `/v1/`).
pub fn dsh_route_address(base_url: &str, protocol: Option<&str>) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if protocol.unwrap_or(DSH_DEFAULT_PROTOCOL) == "anthropic-messages" {
        base.strip_suffix("/v1")
            .unwrap_or(base)
            .trim_end_matches('/')
            .to_string()
    } else {
        base.to_string()
    }
}

/// The address a dsh route of the catalog is given: the gateway's as written.
pub fn dsh_route_base_url(source: &ModelCatalogSource) -> String {
    source.base_url.clone()
}

// ---------------------------------------------------------------------------
// Catalog records (stored; the settings page reads them)
// ---------------------------------------------------------------------------

/// A gateway, as the catalog keeps it. Which machines hold a key for it is
/// not written here: that follows from the machine records.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogSource {
    pub id: String,
    pub name: String,
    pub base_url: String,
    /// Set for a gateway on a loopback address: the machine that reported it.
    /// Only that machine can reach it; every other one would go through the
    /// hub like for any other gateway, which the hub cannot do for a loopback
    /// address of another machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    /// A gateway the hub reaches through one machine's runner for **every**
    /// caller — a model gateway on that machine's loopback (the embedded
    /// model gateway) offered to sessions on other machines. Unlike
    /// `machine_id` (that machine only, called directly), this one is
    /// hub-relayed for everyone: the hub calls the machine's runner over
    /// `hub.relay_open` even when the call comes from another machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_machine_id: Option<String>,
    /// Ids of gateways merged into this one (the same address, spelled
    /// another way): their models, sessions and tokens are this gateway's.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub former_ids: Vec<String>,
    /// Ids whose Claude Code side was filed under this one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub claude_former_ids: Vec<String>,
    /// Ids whose dsh side was filed under this one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dsh_former_ids: Vec<String>,
    /// The route of the machine that filed this gateway, when the machine
    /// reaches it through one of its own dsh routes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh_route: Option<String>,
    /// Set once a machine was read that holds a Claude Code key for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude: Option<CatalogSourceClaude>,
    /// Set once a machine was read that holds a dsh key for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh: Option<CatalogSourceDsh>,
    /// Track 3-A: Codex CLI side of a gateway (default protocol: `openai-responses`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex: Option<CatalogSourceCodex>,
    /// Track 3-C: a disabled gateway stays in the catalog (its key, models
    /// and history remain readable) but serves no picker, plan, probe or
    /// relay call until it is enabled again.
    #[serde(default, skip_serializing_if = "is_false")]
    pub disabled: bool,
    #[serde(default)]
    pub discovered_at: Option<i64>,
    /// Whether the hub holds this gateway's key (never the key itself).
    #[serde(default)]
    pub has_key: bool,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl ModelCatalogSource {
    /// Whether the gateway is spoken to for `agent`.
    pub fn serves(&self, agent: &str) -> bool {
        match agent {
            "claude" => self.claude.is_some(),
            "dsh" => self.dsh.is_some(),
            "codex" => self.codex.is_some(),
            _ => false,
        }
    }

    /// The protocol dsh talks to this gateway with.
    pub fn dsh_protocol(&self) -> &str {
        self.dsh
            .as_ref()
            .and_then(|dsh| dsh.protocol.as_deref())
            .unwrap_or(DSH_DEFAULT_PROTOCOL)
    }

    /// The protocol Codex talks to this gateway with (`openai-responses` by default).
    pub fn codex_protocol(&self) -> &str {
        self.codex
            .as_ref()
            .and_then(|c| c.protocol.as_deref())
            .unwrap_or(CODEX_DEFAULT_PROTOCOL)
    }

    /// Whether `id` is this gateway's or one merged into it.
    pub fn covers(&self, id: &str, agent: &str) -> bool {
        self.id == id
            || match agent {
                "claude" => self.claude_former_ids.iter().any(|former| former == id),
                "dsh" => self.dsh_former_ids.iter().any(|former| former == id),
                _ => false,
            }
            || self.former_ids.iter().any(|former| former == id)
    }
}

/// The Claude Code side of a gateway.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSourceClaude {
    /// Which environment variable Claude Code reads the key from.
    pub auth_env_name: String,
    /// The model Claude Code's small background work runs on (its "haiku" seat).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast_model: Option<String>,
    /// Append `[1m]` to the model names Claude Code is started with.
    #[serde(default)]
    pub context_1m: bool,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// The dsh side of a gateway.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSourceDsh {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    /// What the route that filed this gateway said besides its address, key
    /// and models (for example `reasoning`), kept as it was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<Value>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// The Codex CLI side of a gateway (Track 3-A).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSourceCodex {
    /// Wire protocol (`openai-responses` by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// A model of a gateway.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogModel {
    pub id: String,
    pub source_id: String,
    /// The gateway's own model id.
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// What Claude Code is started with when it differs from `model`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_model: Option<String>,
    /// The model as a dsh route of its gateway defines it, kept as it was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh_model: Option<Value>,
    /// Which agents' keys can reach this model on this gateway.
    pub agents: Vec<String>,
    pub shown_in_picker: bool,
    /// The owner ticked or unticked this model themselves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tick_chosen: Option<bool>,
    /// The gateway no longer lists this model, but the owner ticked it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl ModelCatalogModel {
    /// The string Claude Code is started with on `source`: what the catalog
    /// says for Claude Code when it differs from the gateway's id, else the
    /// gateway's id with `[1m]` when the gateway is a 1M-context one.
    pub fn claude_model_string(&self, source: &ModelCatalogSource) -> String {
        if let Some(claude_model) = &self.claude_model {
            return normalize_claude_1m_suffix(claude_model);
        }
        let bare = strip_claude_1m_suffix(&self.model);
        if source
            .claude
            .as_ref()
            .is_some_and(|claude| claude.context_1m)
        {
            format!("{bare}[1m]")
        } else {
            self.model.clone()
        }
    }

    /// What the pickers call it: the name the owner gave it, else what its
    /// dsh definition says, else its id.
    pub fn dsh_label(&self) -> String {
        if let Some(name) = self
            .name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
        {
            return name.to_string();
        }
        self.dsh_model
            .as_ref()
            .and_then(|dsh| dsh.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(&self.model)
            .to_string()
    }
}

/// A machine's last read that did not succeed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MachineReadError {
    pub at: i64,
    pub code: String,
}

/// What one machine uses for Claude Code, as read from the machine.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MachineClaude {
    /// `managed` | `routes` | `legacy` | `unconfigured` | `unsupported`.
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// The catalog gateway Claude Code uses on this machine — named only when
    /// the machine's runner read a key for it there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own_source_id: Option<String>,
    /// The seat values Claude Code resolves on this machine (environment key
    /// to model), for naming models of sessions that predate the catalog.
    #[serde(default)]
    pub seats: BTreeMap<String, String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// What one machine uses for dsh, as read from the machine.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MachineDsh {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own_source_id: Option<String>,
    /// The model a new dsh session on this machine starts with.
    #[serde(default)]
    pub default_model_id: Option<String>,
    /// The machine's own `llm-pi-ai` routes as its picker lists them.
    #[serde(default)]
    pub own_routes: Vec<MachineDshRoute>,
    /// The machine's own `llm-deepseek` configuration as dsh composes it,
    /// without anything secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own_llm_config: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub own_models: Vec<Value>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// One of a machine's own dsh routes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MachineDshRoute {
    pub route_id: String,
    #[serde(default)]
    pub display_name: String,
    /// The catalog gateway the route was filed under, when its key was read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    pub models: Vec<DshModelEntry>,
    /// The route's definition as the machine has it, models included; nothing
    /// secret is in it (`apiKeyEnv` names the variable the key lives in).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<Value>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// The catalog's record of one machine: what it uses for each agent.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogMachine {
    pub name: String,
    pub collected_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_with: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_read_error: Option<MachineReadError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude: Option<MachineClaude>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh: Option<MachineDsh>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl ModelCatalogMachine {
    /// The gateways this machine holds a key for, for `agent`.
    pub fn held_here(&self, agent: &str) -> Vec<String> {
        let mut ids = Vec::new();
        match agent {
            "claude" => {
                if let Some(own) = self
                    .claude
                    .as_ref()
                    .and_then(|claude| claude.own_source_id.clone())
                {
                    ids.push(own);
                }
            }
            "dsh" => {
                if let Some(dsh) = self.dsh.as_ref() {
                    if let Some(own) = dsh.own_source_id.clone() {
                        ids.push(own);
                    }
                    for route in &dsh.own_routes {
                        if let Some(source) = route.source_id.clone()
                            && !ids.contains(&source)
                        {
                            ids.push(source);
                        }
                    }
                }
            }
            _ => {}
        }
        ids
    }

    /// Whether the catalog answers for `agent` on this machine: its setup is
    /// the hub's to fill (`managed`), dsh routes of its own that another tool
    /// wrote (`routes`), or nothing configured yet (`unconfigured`).
    pub fn is_active_for(&self, agent: &str) -> bool {
        let status = match agent {
            "claude" => self.claude.as_ref().map(|claude| claude.status.as_str()),
            "dsh" => self.dsh.as_ref().map(|dsh| dsh.status.as_str()),
            _ => None,
        };
        matches!(status, Some("managed" | "routes" | "unconfigured"))
    }
}

// ---------------------------------------------------------------------------
// Launch plan (hub → runner, with every prompt; no key in it)
// ---------------------------------------------------------------------------

/// How the session's agent reaches its model for a turn.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelLaunchPlan {
    pub catalog_revision: i64,
    /// The model string native to the agent the session is started with;
    /// `None` keeps what the session has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude: Option<ClaudeLaunch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh: Option<DshLaunch>,
    /// Track 3-A: Codex CLI relay/gateway launch plan.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex: Option<CodexLaunch>,
}

/// Codex CLI: per-turn provider override & relay env key (never writes `~/.codex`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CodexLaunch {
    pub source_id: String,
    pub base_url: String,
    pub model: String,
    /// Ephemeral provider id injected into `thread/start|resume` `modelProvider`.
    pub provider_id: String,
    /// Per-turn environment variable name carrying the session relay token.
    pub env_key: String,
    /// True when the machine reaches the gateway directly with its own key.
    pub key_here: bool,
}

/// Claude Code: the gateway to point the CLI at, and the model seats.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLaunch {
    pub source_id: String,
    /// The gateway's address as the catalog has it.
    pub base_url: String,
    /// The model string Claude Code is started with; empty means default.
    pub model: String,
    /// Seat environment variables (no key values); empty strings blank a
    /// variable the machine's own settings would otherwise set.
    pub env: BTreeMap<String, String>,
    /// The machine reaches the gateway itself: it is on its own loopback
    /// address, or the machine holds the key and the hub does not. The runner
    /// points the CLI at `base_url` with the machine's own key.
    pub key_here: bool,
}

/// A model as a launch plan may carry it. The fields past the id are what a
/// model row may say of itself; dsh validates them when it composes its
/// configuration, so an invalid one is reported there.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DshModelEntry {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_pixel_budget: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_max_bytes: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt_update: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_update: Option<String>,
    /// What the model takes (`text`, `image`): the `llm-deepseek` row keeps
    /// them as they are, a `llm-pi-ai` row writes them as `input`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_modalities: Option<Vec<String>>,
}

/// A gateway mounted as a route of the session's dsh.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DshRoute {
    /// `berry-<id>`, or a name a session gives its gateway.
    pub route: String,
    pub display_name: String,
    pub source_id: String,
    pub base_url: String,
    /// `BERRY_DSH_KEY_<id>`: the variable the session's token (or, when
    /// `key_here`, the machine's own key) is handed to dsh in.
    pub api_key_env: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<Value>,
    pub models: Vec<DshModelEntry>,
    /// The gateway's own definitions of the models, kept as they were.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_models: Option<BTreeMap<String, Value>>,
    pub key_here: bool,
}

/// One model under the pointed fixed route.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DshFixedModel {
    pub source_id: String,
    pub model: DshModelEntry,
}

/// The fixed route of a machine whose own dsh routes another tool wrote,
/// pointed at the relay with the models of the gateways reached through it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DshFixedRoute {
    /// The route's own configuration minus what this plan replaces.
    pub original: Value,
    /// The address the route is pointed at.
    pub base_url: String,
    /// `BERRY_DSH_KEY_FIXED`, or the machine's own key variable when the
    /// route keeps the machine's own gateway and the hub does not hold it.
    pub api_key_env: String,
    pub models: Vec<DshFixedModel>,
}

/// The machine's own fixed route, with the catalog's models of its gateway.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DshOwnRoute {
    pub config: Value,
    pub models: Vec<DshModelEntry>,
}

/// A model the machine's own route lists, as the plan writes it back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DshOwnRouteModel {
    pub model: DshModelEntry,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<Value>,
}

/// One of the machine's own dsh routes, written back beside the catalog's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DshOwnRouteRow {
    pub route: String,
    /// The route as the machine has it, its address as its protocol asks.
    pub config: Value,
    pub models: Vec<DshOwnRouteModel>,
}

/// dsh: the routes of the catalog and the machine's own, as the session's
/// overlay defines them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DshLaunch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own: Option<DshOwnRoute>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixed: Option<DshFixedRoute>,
    #[serde(default)]
    pub routes: Vec<DshRoute>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub own_routes: Vec<DshOwnRouteRow>,
}

/// The session's grant to call gateways through the hub's relay: a token for
/// exactly the gateways the plan reaches through the hub, idle-expiring.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RelayGrant {
    /// `<hub public url>/api/v1/relay`.
    pub url_base: String,
    pub token: String,
    /// `claude:src_…` / `dsh:src_…`.
    pub sources: Vec<String>,
    pub expires_at: i64,
}

/// Whether a configuration key could hold a secret — `…_KEY`, `…TOKEN`,
/// `…AUTH`… A key that only names where a secret lives (`apiKeyEnv`) is not
/// a secret itself.
pub fn is_secret_value_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    let looks_like_one = ["KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL", "AUTH"]
        .iter()
        .any(|word| upper.contains(word));
    let names_a_place = ["ENV", "VAR", "REF", "NAME", "PATH", "FILE"]
        .iter()
        .any(|suffix| upper.ends_with(suffix));
    looks_like_one && !names_a_place
}

/// A configuration entry that could hold a secret: a secret-looking name
/// with a string (or a missing) value. A number or a flag under such a name is
/// a setting, not a key — `llm-deepseek`'s `maxTokens` is one.
pub fn is_secret_config_entry(key: &str, value: &Value) -> bool {
    is_secret_value_key(key) && (value.is_null() || value.is_string())
}

/// A credential written into a plain configuration tree: the dotted path of
/// the first entry whose name looks like a secret and whose value is a
/// string, or `None` when there is none. A machine's dsh routes are asked
/// this before anything repeats them; a route with one in it is a route
/// nobody writes anywhere.
pub fn find_inline_secret(value: &Value) -> Option<String> {
    fn walk(value: &Value, path: &mut Vec<String>) -> Option<String> {
        match value {
            Value::Array(items) => items.iter().find_map(|item| walk(item, path)),
            Value::Object(map) => map.iter().find_map(|(key, inner)| {
                if is_secret_config_entry(key, inner) {
                    return Some(
                        path.iter()
                            .chain([key])
                            .cloned()
                            .collect::<Vec<_>>()
                            .join("."),
                    );
                }
                path.push(key.clone());
                let found = walk(inner, path);
                path.pop();
                found
            }),
            _ => None,
        }
    }
    walk(value, &mut Vec::new())
}

/// Deserialize an optional nullable field, keeping "absent" apart from
/// "null": `None` = absent, `Some(None)` = null, `Some(Some(v))` = a value.
pub fn double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    match value {
        None | Some(Value::Null) => Ok(Some(None)),
        Some(value) => T::deserialize(value)
            .map(|inner| Some(Some(inner)))
            .map_err(serde::de::Error::custom),
    }
}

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
}

// ---------------------------------------------------------------------------
// Settings page (management REST)
// ---------------------------------------------------------------------------

/// The catalog as the settings page reads it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogView {
    pub revision: i64,
    pub updated_at: i64,
    pub sources: Vec<ModelCatalogSource>,
    pub models: Vec<ModelCatalogModel>,
}

/// How a machine's agent setup looks from the page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MachineAgentView {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// What one request to a gateway came to (a probe). Never a key, never a
/// body: a state, the words for it, and the model list when it gave one.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    /// `reachable` | `unauthorized` | `unreachable` | `skipped`.
    pub state: String,
    /// `ok`, `bad-response`, `http-<status>`, `network`, `timeout` — or,
    /// for one skipped, why: `no-key`, `machine-offline`, `machine-local`.
    pub reason_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<i64>,
    /// The gateway's model list, when it gives one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listed_model_ids: Option<Vec<String>>,
}

/// A gateway as last probed from a machine: once per agent its key can
/// reach it on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReachabilityView {
    #[serde(default)]
    pub claude: ProbeResult,
    #[serde(default)]
    pub dsh: ProbeResult,
    /// Track 3-A2: Codex's side of the gateway (only probed when the gateway
    /// declares a Codex facet; absent for old records and claude/dsh-only
    /// gateways).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex: Option<ProbeResult>,
    #[serde(default)]
    pub checked_at: Option<i64>,
}

/// The gateways a machine holds a key for, as it was read.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MachineHolds {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude: Option<String>,
    #[serde(default)]
    pub dsh: Vec<String>,
}

/// One machine's record as the settings page shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogMachineStatus {
    pub machine_id: String,
    pub name: String,
    pub online: bool,
    /// The runner can read its setup and start sessions from a launch plan.
    pub capable: bool,
    pub collected_at: Option<i64>,
    pub last_read_error: Option<MachineReadError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gone: Option<bool>,
    pub relay_connected: bool,
    pub claude: MachineAgentView,
    pub dsh: MachineAgentView,
    #[serde(default)]
    pub reachability: BTreeMap<String, ReachabilityView>,
    pub holds: MachineHolds,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub groups: Option<Vec<ModelCatalogGroupView>>,
}

/// One group of a machine: a gateway and the agents this machine uses it for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogGroupView {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    pub name: String,
    pub agents: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh: Option<Value>,
    /// How many models the catalog holds for this group, for these agents.
    pub models: usize,
}

/// `GET /api/v1/model-catalog`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogStatusResponse {
    pub disabled: Option<bool>,
    pub broken: Option<String>,
    pub unreadable: bool,
    pub catalog: Option<ModelCatalogView>,
    pub machines: Vec<ModelCatalogMachineStatus>,
}

/// One call (or refusal) that went through the relay. Never a key, a token,
/// or anything that was said.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCallAuditRow {
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// The machine whose session asked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller: Option<String>,
    /// The machine that made the call: `hub`, or a machine that made it on
    /// the hub's behalf (a gateway the hub cannot reach).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub gateway: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// `ok` | `cancelled` | `error` | `refused`.
    #[serde(rename = "end")]
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub reason_code: String,
    /// What the gateway answered; `None` when refused or it never answered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<i64>,
    pub bytes_in: i64,
    pub bytes_out: i64,
    pub ms: i64,
    /// How long the call waited for the gateway's first byte — the first
    /// token on a stream; `None` when no byte came.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_byte_ms: Option<i64>,
    /// Track 3-D: token usage read from the provider's stream (or none).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<i64>,
    /// Estimated cost in micro-USD (integer, so no float drift in billing).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd_micros: Option<i64>,
    /// `provider` (read from the stream) | `none` (no usage came).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_source: Option<String>,
}

/// `GET /api/v1/model-catalog/calls`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCallAuditResponse {
    pub retained_days: u32,
    pub calls: Vec<ModelCallAuditRow>,
}

/// Token counts of one model call (Track 3-D), canonical over the four
/// wire protocols the relay watches.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelTokenUsage {
    #[serde(default)]
    pub input_tokens: i64,
    #[serde(default)]
    pub output_tokens: i64,
    #[serde(default)]
    pub cache_read_tokens: i64,
    #[serde(default)]
    pub cache_write_tokens: i64,
    #[serde(default)]
    pub reasoning_tokens: i64,
}

impl ModelTokenUsage {
    pub fn total(&self) -> i64 {
        self.input_tokens + self.output_tokens + self.cache_read_tokens + self.cache_write_tokens
    }
}

/// One day's aggregated usage, by scope (session for budgets, source/model
/// for reports).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageDailyRow {
    pub day: String,
    pub namespace: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub agent: String,
    pub source_id: String,
    pub model: String,
    pub calls: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
    pub cost_usd_micros: i64,
    pub updated_at: i64,
}

/// `GET /api/v1/model-catalog/usage?days=N`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageResponse {
    pub days: u32,
    pub rows: Vec<ModelUsageDailyRow>,
}

/// A budget row (Track 3-D): at most one per (scope, window).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelBudgetRow {
    pub id: String,
    /// `session` | `namespace` | `source` | `model` | `agent`.
    pub scope_kind: String,
    pub scope_id: String,
    /// `day` | `month` (UTC).
    pub window_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub soft_usd_micros: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hard_usd_micros: Option<i64>,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// `GET /api/v1/model-catalog/budgets`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelBudgetListResponse {
    pub budgets: Vec<ModelBudgetRow>,
}

/// `PUT /api/v1/model-catalog/budgets`: upsert by (scopeKind, scopeId,
/// windowKind). At least one of soft/hard must be given.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpsertModelBudgetRequest {
    pub scope_kind: String,
    #[serde(default)]
    pub scope_id: String,
    pub window_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub soft_usd_micros: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hard_usd_micros: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

/// The circuit breaker state of one source (`GET /api/v1/model-catalog/health`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelSourceHealth {
    pub source_id: String,
    /// `closed` | `open` | `half_open`.
    pub state: String,
    pub consecutive_failures: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_until_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error_at: Option<i64>,
}

/// `GET /api/v1/model-catalog/health`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelHealthResponse {
    pub sources: Vec<ModelSourceHealth>,
}

/// `POST /api/v1/model-catalog/sources` (Track 3-C): create a gateway from
/// the owner's tooling (or an external conversion engine), without waiting
/// for a machine read. A source needs at least one agent facet; a write-only
/// `key` is sealed by the hub (never read back).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateModelCatalogSourceRequest {
    pub name: String,
    pub base_url: String,
    /// Pin this source's relay to one machine (for a shared engine on that
    /// machine's loopback); every caller's calls go through that runner.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude: Option<CatalogSourceClaude>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh: Option<CatalogSourceDsh>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex: Option<CatalogSourceCodex>,
    /// Models to add to the picker right away (`shownInPicker` + ticked).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub disabled: bool,
}

/// `PATCH /api/v1/model-catalog/sources/{id}`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateModelCatalogSourceRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "double_option"
    )]
    pub relay_machine_id: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "double_option"
    )]
    pub fast_model: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_1m: Option<bool>,
    /// Track 3-C: single-source enable/disable (the whole catalog's kill
    /// switch is `DELETE /api/v1/model-catalog`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled: Option<bool>,
    /// Facet replacement: absent = unchanged, `null` = clear the facet,
    /// object = set/replace it. A source must keep at least one facet.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "double_option"
    )]
    pub claude: Option<Option<CatalogSourceClaude>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "double_option"
    )]
    pub dsh: Option<Option<CatalogSourceDsh>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "double_option"
    )]
    pub codex: Option<Option<CatalogSourceCodex>>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// `PUT /api/v1/model-catalog/sources/{id}/key`: a gateway's key, for the
/// hub to keep sealed — for a gateway no machine on this hub holds a key for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetModelCatalogSourceKeyRequest {
    /// The gateway's key, as the machine that holds it sends it.
    pub key: String,
}

/// Answer of `PUT` and `DELETE /api/v1/model-catalog/sources/{id}/key`. The
/// key itself is never in it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogSourceKeyResponse {
    pub ok: bool,
    pub source_id: String,
    /// Whether the hub held a key for the gateway before.
    pub had_key: bool,
    /// Whether it holds one now.
    pub has_key: bool,
}

/// `POST /api/v1/model-catalog/models`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AddModelCatalogModelRequest {
    pub source_id: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_model: Option<String>,
}

/// `PATCH /api/v1/model-catalog/models/{id}`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateModelCatalogModelRequest {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "double_option"
    )]
    pub name: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "double_option"
    )]
    pub claude_model: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shown_in_picker: Option<bool>,
}

/// `POST /api/v1/model-catalog/models/shown`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetModelsShownRequest {
    pub ids: Vec<String>,
    pub shown: bool,
}

/// `POST /api/v1/sessions/{id}/model`: the model as the pickers give it
/// (a Claude Code catalog value, dsh's JSON pair, or a plain model id), or
/// `null` for "default"; an effort applied together with it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionModelRequest {
    #[serde(default)]
    pub model: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "double_option"
    )]
    pub effort: Option<Option<String>>,
}

/// Answer of `POST /api/v1/sessions/{id}/model`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionModelResponse {
    pub ok: bool,
    /// The model as the session now stores it.
    pub model: Option<String>,
    /// The gateway the session will run on, when it is one of the catalog's.
    pub source_id: Option<String>,
    /// The gateway of the picked model is out of reach from this machine and
    /// another model was chosen instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback: Option<FallbackView>,
}

/// A model the session could not use, and what it runs on instead.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FallbackView {
    pub from: String,
    pub to: String,
    pub reason_code: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_model_pair_is_stored_as_dsh_writes_it() {
        let canonical = dsh_model_value("hapi-cf3c0a55", "glm-5.4");
        assert_eq!(canonical, r#"["hapi-cf3c0a55","glm-5.4"]"#);
        assert_eq!(
            canonical_model_value(r#"["hapi-cf3c0a55", "glm-5.4"]"#),
            canonical
        );
        assert_eq!(
            canonical_model_value(r#" [ "hapi-cf3c0a55" , "glm-5.4" ] "#),
            canonical
        );
        // Not a pair: a plain id, Claude Code's long-context value, a pair
        // of other things, a longer list — each stays as it came, trimmed.
        assert_eq!(canonical_model_value(" glm-5.4 "), "glm-5.4");
        assert_eq!(
            canonical_model_value("[1m]claude-opus-5-5"),
            "[1m]claude-opus-5-5"
        );
        assert_eq!(canonical_model_value(r#"["a",1]"#), r#"["a",1]"#);
        assert_eq!(
            canonical_model_value(r#"["a","b","c"]"#),
            r#"["a","b","c"]"#
        );
    }

    #[test]
    fn model_values_round_trip() {
        assert_eq!(catalog_route_name("src_2a4de0c9"), "berry-2a4de0c9");
        assert_eq!(
            catalog_key_env_name("src_2a4de0c9"),
            "BERRY_DSH_KEY_2a4de0c9"
        );
        let value = dsh_model_value("super", "glm-5.4");
        assert_eq!(value, r#"["super","glm-5.4"]"#);
        assert_eq!(
            parse_dsh_model_value(&value),
            Some(("super".into(), "glm-5.4".into()))
        );
        assert_eq!(
            parse_dsh_model_value(r#"["deepseek-official","deepseek-v4-flash-aipm"]"#),
            Some(("deepseek-official".into(), "deepseek-v4-flash-aipm".into()))
        );
        assert_eq!(parse_dsh_model_value("glm-5.4"), None);
        assert_eq!(parse_dsh_model_value(r#"["a"]"#), None);
    }

    #[test]
    fn claude_values() {
        assert_eq!(
            strip_claude_1m_suffix("deepseek-v4-flash-aipm[1M]"),
            "deepseek-v4-flash-aipm"
        );
        assert_eq!(strip_claude_1m_suffix("glm-5.4"), "glm-5.4");
        assert_eq!(normalize_claude_1m_suffix("sonnet[1M]"), "sonnet[1m]");
        assert_eq!(normalize_claude_1m_suffix("glm-5.4"), "glm-5.4");
        assert_eq!(
            parse_claude_catalog_value("src_2a4de0c9:glm-5.4[1m]"),
            Some(("src_2a4de0c9".into(), "glm-5.4[1m]".into()))
        );
        assert_eq!(parse_claude_catalog_value("sonnet[1m]"), None);
        assert_eq!(
            claude_catalog_value("src_2a4de0c9", "glm-5.4"),
            "src_2a4de0c9:glm-5.4"
        );
    }

    #[test]
    fn gateway_addresses() {
        assert_eq!(
            normalize_gateway_url("HTTPS://LLM.Supertoken.lol/"),
            "https://llm.supertoken.lol"
        );
        assert_eq!(
            normalize_gateway_url("http://localhost:18789/v1"),
            "http://127.0.0.1:18789/v1"
        );
        assert_eq!(
            normalize_gateway_url("https://gw.example.com:443/v1"),
            "https://gw.example.com/v1"
        );
        assert_eq!(
            normalize_gateway_url("https://gw.example.com/v1/?beta=true#frag"),
            "https://gw.example.com/v1?beta=true"
        );
        assert_eq!(
            normalize_gateway_url("api.deepseek.com/anthropic/"),
            "api.deepseek.com/anthropic"
        );
        assert_eq!(
            normalize_gateway_url("ftp://gw.example.com/"),
            "ftp://gw.example.com"
        );
        assert_eq!(
            normalize_gateway_url("http://[::1]:80/v1"),
            "http://[::1]/v1"
        );
        assert!(is_loopback_gateway("http://127.0.0.1:18789"));
        assert!(is_loopback_gateway("http://localhost:18789/x"));
        assert!(is_loopback_gateway("http://127.9.8.7"));
        assert!(!is_loopback_gateway("https://llm.supertoken.lol"));
        assert!(!is_loopback_gateway("http://0.0.0.0:18789"));
        assert!(!is_loopback_gateway("not a url"));
        assert_eq!(
            source_id_of_catalog_route("berry-2a4de0c9").as_deref(),
            Some("src_2a4de0c9")
        );
        // The name the routes went by before the rename.
        assert_eq!(
            source_id_of_catalog_route("hapi-2a4de0c9").as_deref(),
            Some("src_2a4de0c9")
        );
        assert_eq!(source_id_of_catalog_route("super"), None);
        assert_eq!(source_id_of_catalog_route("berry-2A4DE0C9"), None);
        assert_eq!(source_id_of_catalog_route("hapi-"), None);
        assert_eq!(
            dsh_route_address("https://gw.example.com/v1/", None),
            "https://gw.example.com"
        );
        assert_eq!(
            dsh_route_address("https://gw.example.com/v1", Some("openai-responses")),
            "https://gw.example.com/v1"
        );
        assert_eq!(
            dsh_route_address("https://api.deepseek.com/anthropic", None),
            "https://api.deepseek.com/anthropic"
        );
    }

    #[test]
    fn double_option_keeps_absent_apart_from_null() {
        #[derive(Deserialize, Debug, PartialEq)]
        #[serde(rename_all = "camelCase")]
        struct Req {
            #[serde(default, deserialize_with = "double_option")]
            fast_model: Option<Option<String>>,
        }
        assert_eq!(
            serde_json::from_str::<Req>(r#"{}"#).unwrap().fast_model,
            None
        );
        assert_eq!(
            serde_json::from_str::<Req>(r#"{"fastModel":null}"#)
                .unwrap()
                .fast_model,
            Some(None)
        );
        assert_eq!(
            serde_json::from_str::<Req>(r#"{"fastModel":"glm-5.3-flash"}"#)
                .unwrap()
                .fast_model,
            Some(Some("glm-5.3-flash".into()))
        );
    }

    #[test]
    fn catalog_source_shape_matches_the_legacy_settings_file() {
        let raw = r#"{
            "id": "src_c12b178c", "name": "模型网关-gpt", "baseUrl": "https://gateway.example.internal/v1",
            "formerIds": ["src_5d1ac292"], "dshRoute": "gateway", "dshFormerIds": ["src_5d1ac292"],
            "dsh": {"routeName": "模型网关-gpt", "protocol": "openai-responses",
                    "provider": {"retryPolicy": {"mode": "normal", "maxRetries": 5}}},
            "discoveredAt": 1798320552681
        }"#;
        let source: ModelCatalogSource = serde_json::from_str(raw).unwrap();
        assert_eq!(source.id, "src_c12b178c");
        assert!(!source.has_key);
        assert!(source.serves("dsh") && !source.serves("claude"));
        assert_eq!(source.dsh_protocol(), "openai-responses");
        // An id merged into a gateway is that gateway's for every agent —
        // which agents it is spoken to for is `serves`.
        assert!(source.covers("src_5d1ac292", "dsh"));
        assert!(source.covers("src_5d1ac292", "claude"));
        assert!(!source.covers("src_other123", "dsh"));
        let value = serde_json::to_value(&source).unwrap();
        assert_eq!(value["dsh"]["provider"]["retryPolicy"]["maxRetries"], 5);
        assert!(value.get("hasKey").is_some());
    }

    #[test]
    fn machine_record_reads_the_legacy_shape() {
        let raw = r#"{
            "name": "主机 A", "collectedAt": 1798320548123, "readWith": 3,
            "setupFingerprint": "9e656428c29b6f94fed208cd8769d0da2098cd570019394316f5fb4086ca2290",
            "claude": {"status": "managed", "ownSourceId": "src_2a4de0c9", "seats": {"ANTHROPIC_SMALL_FAST_MODEL": "glm-5.3-flash"}},
            "dsh": {"status": "routes", "ownSourceId": "src_2a4de0c9", "defaultModelId": "deepseek-v4-flash",
                    "ownLlmConfig": {"baseURL": "https://llm.supertoken.lol", "models": [{"id": "deepseek-v4-flash"}]},
                    "ownModels": [{"id": "deepseek-v4-flash", "contextWindow": 1048576}],
                    "ownRoutes": [{"routeId": "super", "displayName": "super", "sourceId": "src_cf3c0a55",
                                   "models": [{"id": "glm-5.4"}, {"id": "glm-5.3-flash"}],
                                   "config": {"displayName": "super", "apiKeyEnv": "CC_SWITCH_DSH_SUPER", "api": "anthropic-messages", "baseURL": "https://llm.supertoken.lol"}}]}
        }"#;
        let machine: ModelCatalogMachine = serde_json::from_str(raw).unwrap();
        assert_eq!(
            machine.held_here("dsh"),
            vec!["src_2a4de0c9", "src_cf3c0a55"]
        );
        assert_eq!(machine.held_here("claude"), vec!["src_2a4de0c9"]);
        assert!(machine.is_active_for("dsh") && machine.is_active_for("claude"));
        assert_eq!(machine.dsh.as_ref().unwrap().own_routes[0].models.len(), 2);
        assert_eq!(
            machine.dsh.as_ref().unwrap().own_routes[0]
                .config
                .as_ref()
                .unwrap()["apiKeyEnv"],
            "CC_SWITCH_DSH_SUPER"
        );
    }

    #[test]
    fn launch_plan_wire_shape() {
        let plan = ModelLaunchPlan {
            catalog_revision: 42,
            model: Some("glm-5.4[1m]".into()),
            claude: Some(ClaudeLaunch {
                source_id: "src_2a4de0c9".into(),
                base_url: "https://llm.supertoken.lol".into(),
                model: "glm-5.4[1m]".into(),
                env: BTreeMap::from([("ANTHROPIC_MODEL".to_string(), "glm-5.4[1m]".to_string())]),
                key_here: false,
            }),
            dsh: None,
            codex: None,
        };
        let value = serde_json::to_value(&plan).unwrap();
        assert_eq!(value["catalogRevision"], 42);
        assert_eq!(value["claude"]["keyHere"], false);
        assert!(value.get("dsh").is_none());
        let back: ModelLaunchPlan = serde_json::from_value(value).unwrap();
        assert_eq!(back, plan);
    }

    #[test]
    fn a_credential_in_a_configuration_tree_is_found_and_a_key_variable_is_not_one() {
        use serde_json::json;
        assert!(is_secret_value_key("apiKey"));
        assert!(is_secret_value_key("authToken"));
        assert!(is_secret_value_key("PASSWORD"));
        assert!(is_secret_value_key("client_credential"));
        assert!(!is_secret_value_key("apiKeyEnv"), "names where a key lives");
        assert!(!is_secret_value_key("tokenRef"));
        assert!(!is_secret_value_key("baseURL"));
        // A number or a flag under a secret-looking name is a setting.
        assert!(!is_secret_config_entry("maxTokens", &json!(4096)));
        assert!(is_secret_config_entry("apiKey", &serde_json::Value::Null));

        assert_eq!(
            find_inline_secret(&json!({"displayName": "x", "apiKey": "sk-1"})),
            Some("apiKey".to_string())
        );
        assert_eq!(
            find_inline_secret(
                &json!({"providers": {"berry-ab12cd34": {"models": [{"id": "m", "nested": {"refreshToken": "t"}}]}}})
            ),
            Some("providers.berry-ab12cd34.models.nested.refreshToken".to_string()),
            "through nested routes and model lists"
        );
        assert_eq!(
            find_inline_secret(
                &json!({"apiKeyEnv": "BERRY_DSH_KEY_ab12cd34", "api": "anthropic-messages", "models": [{"id": "m", "maxTokens": 100}]})
            ),
            None
        );
    }
}
