//! How a session's agent reaches its model on this machine (H-12, E-08).
//!
//! The hub states a launch plan with every prompt ([`ModelLaunchPlan`]) and,
//! for the gateways the machine does not reach itself, the session's relay
//! token ([`RelayGrant`]). This module turns them into what an agent process
//! is given: for Claude Code the environment (the seats, the gateway's
//! address and the key) and the settings file that makes it hold, for dsh
//! the overlay its process is patched with and the environment the overlay's
//! routes read their keys from.
//!
//! No gateway key is ever written to disk. A relay token is the only
//! credential that goes into a process environment, and it is short-lived,
//! scoped to the session's gateways and withdrawn when the session ends; the
//! one file that carries it is Claude Code's settings file of the turn, this
//! user's own, gone when the turn is over. For a gateway the machine reaches
//! itself (`key_here`) the key is the machine's own, read from its Claude Code
//! settings — where it already was, and where Claude Code reads it again.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use berry_protocol::{
    CLAUDE_LAUNCH_ENV_KEYS, DSH_DEFAULT_PROTOCOL, DSH_OWN_ROUTE, DSH_PROTOCOLS, DshLaunch,
    DshModelEntry, DshRoute, ModelLaunchPlan, RelayGrant, dsh_route_address, find_inline_secret,
    normalize_gateway_url,
};

/// The embedded model gateway's loopback base URL: the only model endpoint
/// Agent processes connect to (`2.2-W1-08` / P10). `BERRY_RUNNER_MODEL_GATEWAY_BIND`
/// overrides the default bind when it names a loopback address.
pub fn local_gateway_base() -> String {
    if let Ok(url) = std::env::var(crate::ab::GATEWAY_URL_ENV)
        && !url.trim().is_empty()
    {
        return url.trim().to_string();
    }
    // A/B dynamic loopback port: the gateway writes the actual address it
    // bound here because the bind may have used port 0.
    let port_file = std::env::var(crate::ab::GATEWAY_PORT_FILE_ENV)
        .ok()
        .map(|raw| raw.trim().to_string())
        .filter(|raw| !raw.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var(crate::ab::RUN_DIR_ENV)
                .ok()
                .map(|raw| raw.trim().to_string())
                .filter(|raw| !raw.is_empty())
                .map(|dir| PathBuf::from(dir).join("gateway.port"))
        });
    let read_port = || -> Option<String> {
        let path = port_file.as_ref()?;
        let text = std::fs::read_to_string(path).ok()?;
        let addr = text.trim().to_string();
        (!addr.is_empty()).then_some(addr)
    };
    let bind = std::env::var("BERRY_RUNNER_MODEL_GATEWAY_BIND")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| {
            !value.is_empty()
                && !matches!(
                    value.to_ascii_lowercase().as_str(),
                    "off" | "0" | "false" | "no"
                )
        });
    match bind {
        Some(bind) if bind.ends_with(":0") => {
            for _ in 0..100 {
                if let Some(addr) = read_port() {
                    return format!("http://{addr}");
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            read_port()
                .map(|addr| format!("http://{addr}"))
                .unwrap_or_else(|| berry_protocol::LOCAL_MODEL_GATEWAY_URL.to_string())
        }
        Some(bind)
            if bind.starts_with("127.")
                || bind.starts_with("localhost:")
                || bind.starts_with("[::1]") =>
        {
            format!("http://{bind}")
        }
        _ => read_port()
            .map(|addr| format!("http://{addr}"))
            .unwrap_or_else(|| berry_protocol::LOCAL_MODEL_GATEWAY_URL.to_string()),
    }
}

fn is_legacy_loopback_gateway(url: &reqwest::Url) -> bool {
    url.port() == Some(18790)
        && matches!(
            url.host_str(),
            Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
        )
}

/// Rewrite a catalog's default loopback gateway address (`127.0.0.1:18790`
/// or `localhost:18790`) to this A/B generation's actual embedded gateway
/// base (dynamic port from `BERRY_RUNNER_MODEL_GATEWAY_URL`/`gateway.port`).
/// External upstream URLs and already-dynamic addresses pass through.
pub fn localize_gateway_url(base: &str) -> String {
    localize_gateway_url_to(base, &local_gateway_base())
}

fn localize_gateway_url_to(base: &str, actual: &str) -> String {
    let trimmed = base.trim();
    let Ok(parsed) = reqwest::Url::parse(trimmed) else {
        return base.to_string();
    };
    if !is_legacy_loopback_gateway(&parsed) {
        return base.to_string();
    }
    let actual = actual.trim().trim_end_matches('/');
    if actual == trimmed.trim_end_matches('/') {
        return base.to_string();
    }
    let mut out = actual.to_string();
    let path = parsed.path();
    if path != "/" || trimmed.ends_with('/') {
        out.push_str(path);
    }
    if let Some(query) = parsed.query() {
        out.push('?');
        out.push_str(query);
    }
    out
}

/// Replace any legacy loopback gateway `baseURL` inside an agent config tree
/// with this generation's actual gateway address.
fn localize_gateway_urls_in(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            for (key, inner) in map.iter_mut() {
                if key == "baseURL"
                    && let Some(raw) = inner.as_str()
                {
                    let localized = localize_gateway_url(raw);
                    if localized != raw {
                        *inner = serde_json::Value::String(localized);
                    }
                } else {
                    localize_gateway_urls_in(inner);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                localize_gateway_urls_in(item);
            }
        }
        _ => {}
    }
}

/// The local gateway endpoint of one channel: `<gateway>/s/<source_id>`.
pub fn local_source_base_url(source_id: &str) -> String {
    format!(
        "{}/s/{}",
        local_gateway_base().trim_end_matches('/'),
        source_id.trim()
    )
}

/// Output cap a dsh model row gets when its definition names none: gateways
/// reject dsh's adapter-wide default (observed 1210 out of range).
const DSH_FALLBACK_MAX_TOKENS: i64 = 131_072;

/// Claude Code's auto-compaction window, in tokens: it compacts the conversation
/// once its context nears this size.
///
/// The gateway counts input tokens and `max_tokens` against one context limit
/// (1048576 for glm-5.4) and refuses the request when their sum is over it,
/// while Claude Code sends `max_tokens = 32000` on every request and starts
/// compacting only at the window's edge. A conversation that grew to ~1M could
/// then neither get an answer nor compact itself - the compaction request is
/// refused the same way - and the session was stuck (2026-12-29, several
/// sessions, all with a model name the per-model `modelSettings` entries did
/// not match: the catalog starts Claude Code with `src_xxx:model[1m]`).
///
/// `CLAUDE_CODE_AUTO_COMPACT_WINDOW` takes precedence over the settings
/// files' per-model entries and names no model. 900 000 leaves room for the
/// 32000 output tokens plus a good deal of context growth before compaction.
pub const CLAUDE_AUTO_COMPACT_WINDOW: &str = "900000";
pub const CLAUDE_AUTO_COMPACT_WINDOW_ENV: &str = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";

/// The model Claude Code is started with for a turn: the plan's when there
/// is one (empty = default, the seats decide), else what the session stores.
pub fn claude_model<'a>(
    launch: Option<&'a ModelLaunchPlan>,
    stored: Option<&'a str>,
) -> Option<&'a str> {
    match launch.and_then(|launch| launch.claude.as_ref()) {
        Some(claude) if claude.model.is_empty() => None,
        Some(claude) => Some(claude.model.as_str()),
        None => stored,
    }
}

/// The effort Claude Code is started with: `auto` and `default` mean none.
pub fn claude_effort(effort: Option<&str>) -> Option<String> {
    let effort = effort?.trim().to_ascii_lowercase();
    (effort != "auto" && effort != "default").then_some(effort)
}

/// Whether `settings` (a Claude Code installation's `env` block, as this
/// machine has it) points at `gateway`, with the key it uses there.
pub fn local_claude_key_in(
    settings: &BTreeMap<String, String>,
    process_env: impl Fn(&str) -> Option<String>,
    gateway: &str,
) -> Option<String> {
    let non_blank = |value: Option<String>| value.filter(|value| !value.trim().is_empty());
    let base = non_blank(settings.get("ANTHROPIC_BASE_URL").cloned())
        .or_else(|| non_blank(process_env("ANTHROPIC_BASE_URL")))?;
    if normalize_gateway_url(&base) != normalize_gateway_url(gateway) {
        return None;
    }
    non_blank(settings.get("ANTHROPIC_AUTH_TOKEN").cloned())
        .or_else(|| non_blank(settings.get("ANTHROPIC_API_KEY").cloned()))
        .or_else(|| non_blank(process_env("ANTHROPIC_AUTH_TOKEN")))
        .or_else(|| non_blank(process_env("ANTHROPIC_API_KEY")))
}

/// The environment of one `claude` process: the plan's seats, the gateway's
/// address, and the key — the session's relay token, or the machine's own
/// key for a gateway it reaches itself.
///
/// `None` when there is nothing to set: no plan for Claude Code, a relay
/// plan without a token (the session then runs on what the machine has), or
/// a gateway the machine is to reach itself but holds no key for.
pub fn claude_env_in(
    launch: &ModelLaunchPlan,
    relay: Option<&RelayGrant>,
    settings: &BTreeMap<String, String>,
    process_env: impl Fn(&str) -> Option<String>,
) -> Option<BTreeMap<String, String>> {
    let claude = launch.claude.as_ref()?;
    // Only what a plan may set survives (empty strings blank a variable of
    // the machine's own settings).
    let mut env: BTreeMap<String, String> = claude
        .env
        .iter()
        .filter(|(key, _)| CLAUDE_LAUNCH_ENV_KEYS.contains(&key.as_str()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    // The plan blanks the auth variable the gateway does not use; the key
    // goes in the other one.
    let auth_var = if env.get("ANTHROPIC_API_KEY").is_some_and(String::is_empty) {
        "ANTHROPIC_AUTH_TOKEN"
    } else {
        "ANTHROPIC_API_KEY"
    };
    let (base_url, key) = if claude.key_here {
        let key = local_claude_key_in(settings, &process_env, &claude.base_url)?;
        (localize_gateway_url(&claude.base_url), key)
    } else {
        let relay = relay?;
        (
            local_source_base_url(&claude.source_id),
            relay.token.clone(),
        )
    };
    env.insert("ANTHROPIC_BASE_URL".to_string(), base_url);
    env.insert(auth_var.to_string(), key);
    // [auto-compact window] keep compaction reachable inside the 1M context even when the
    // machine's own settings name no window (or name no model this CLI recognises). The
    // machine's own value, in its settings or in the runner's environment, wins.
    if !settings.contains_key(CLAUDE_AUTO_COMPACT_WINDOW_ENV)
        && process_env(CLAUDE_AUTO_COMPACT_WINDOW_ENV).is_none()
    {
        env.insert(
            CLAUDE_AUTO_COMPACT_WINDOW_ENV.to_string(),
            CLAUDE_AUTO_COMPACT_WINDOW.to_string(),
        );
    }
    Some(env)
}

/// [`claude_env_in`] over this machine's Claude Code settings and process
/// environment.
pub fn claude_env(
    launch: &ModelLaunchPlan,
    relay: Option<&RelayGrant>,
) -> Option<BTreeMap<String, String>> {
    claude_env_in(
        launch,
        relay,
        &crate::collect::claude_settings_env(),
        |name| std::env::var(name).ok(),
    )
}

/// What of a Claude launch env goes into the turn's settings file
/// ([`ClaudeLaunchSettings`]): all of it through the relay — the token is the
/// session's, not a key — and, for a gateway the machine reaches itself, all
/// but the machine's own key. That one stays where Claude Code reads it
/// anyway: the launch's address is the one in the machine's settings (that
/// is where the key was found), so blanking nothing and naming the address
/// changes nothing about the key, and no copy of it is ever written.
pub fn claude_settings_env(
    launch: &ModelLaunchPlan,
    env: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let machine_key = launch.claude.as_ref().is_some_and(|claude| claude.key_here);
    let is_key = |key: &str| key == "ANTHROPIC_AUTH_TOKEN" || key == "ANTHROPIC_API_KEY";
    env.iter()
        .filter(|(key, value)| {
            let key = key.as_str();
            !machine_key || !is_key(key) || value.is_empty()
        })
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

/// Claude Code's settings file of one turn: its `env` block is the launch
/// env. The process environment alone does not carry a launch: Claude Code
/// applies its own `settings.json` `env` over what it inherited — and on a
/// machine whose settings name a gateway (a "managed" setup), that is where
/// they point. A `--settings` file's `env` is applied over those in turn, so
/// this is how the launch is made to hold. Mode 0600: through the relay it
/// carries the session's token. The file goes when the turn is over.
#[derive(Debug)]
pub struct ClaudeLaunchSettings {
    path: PathBuf,
    env: BTreeMap<String, String>,
}

impl ClaudeLaunchSettings {
    /// Write the file for `env` into `dir`, made this user's own.
    pub fn write(dir: &Path, env: BTreeMap<String, String>) -> std::io::Result<Self> {
        std::fs::create_dir_all(dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        let path = dir.join(format!("launch-{}-{nanos:x}.json", std::process::id()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path)?;
        serde_json::to_writer(&mut file, &serde_json::json!({ "env": env }))?;
        Ok(Self { path, env })
    }

    /// The file's path, as `--settings` names it.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The environment the file states, as the process is given it too.
    pub fn env(&self) -> &BTreeMap<String, String> {
        &self.env
    }
}

impl Drop for ClaudeLaunchSettings {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// What a dsh process is given for a turn: the overlay it is started with
/// (`--patch`), and the environment its routes read their keys from. The
/// file goes when the turn is over.
#[derive(Debug)]
pub struct DshOverlay {
    pub path: PathBuf,
    pub env: BTreeMap<String, String>,
}

impl Drop for DshOverlay {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Modalities dsh's `llm-pi-ai` plugin accepts on a model row (any other
/// invalidates the whole block).
const DSH_PI_AI_INPUT_MODALITIES: &[&str] = &["text", "image"];

/// A model row with an output cap: its own when it names one, else the
/// fallback, never above a smaller `contextWindow` the row declares.
fn with_output_cap(mut row: serde_json::Value) -> serde_json::Value {
    let Some(object) = row.as_object_mut() else {
        return row;
    };
    let has_cap = object
        .get("maxTokens")
        .and_then(serde_json::Value::as_i64)
        .is_some_and(|max| max > 0);
    if has_cap {
        return row;
    }
    let context_window = object
        .get("contextWindow")
        .and_then(serde_json::Value::as_i64)
        .filter(|window| *window > 0);
    object.insert(
        "maxTokens".into(),
        context_window
            .unwrap_or(DSH_FALLBACK_MAX_TOKENS)
            .min(DSH_FALLBACK_MAX_TOKENS)
            .into(),
    );
    row
}

fn put_text(
    row: &mut serde_json::Map<String, serde_json::Value>,
    key: &str,
    value: &Option<String>,
) {
    if let Some(value) = value.as_deref().filter(|value| !value.trim().is_empty()) {
        row.insert(key.to_string(), value.into());
    }
}

fn put_number(
    row: &mut serde_json::Map<String, serde_json::Value>,
    key: &str,
    value: &Option<i64>,
) {
    if let Some(value) = value.filter(|value| *value > 0) {
        row.insert(key.to_string(), value.into());
    }
}

/// A model of the machine's own route (`llm-deepseek`) as the overlay writes
/// it: the definition as the plan carries it — a patch replaces the row
/// whole, so what the machine's own configuration says of the model is said
/// again here — and an output cap when it names none. What the model takes
/// keeps its own name on this row.
fn dsh_own_entry(entry: &DshModelEntry) -> serde_json::Value {
    let mut row = serde_json::Map::new();
    row.insert("id".into(), entry.id.clone().into());
    put_text(&mut row, "name", &entry.name);
    put_text(&mut row, "description", &entry.description);
    put_number(&mut row, "contextWindow", &entry.context_window);
    put_number(&mut row, "maxTokens", &entry.max_tokens);
    put_number(&mut row, "imagePixelBudget", &entry.image_pixel_budget);
    put_number(&mut row, "imageMaxBytes", &entry.image_max_bytes);
    put_text(&mut row, "systemPromptUpdate", &entry.system_prompt_update);
    put_text(&mut row, "toolUpdate", &entry.tool_update);
    if let Some(modalities) = entry
        .input_modalities
        .as_ref()
        .filter(|modalities| !modalities.is_empty())
    {
        row.insert("inputModalities".into(), modalities.clone().into());
    }
    with_output_cap(serde_json::Value::Object(row))
}

/// A model of a `llm-pi-ai` route as the overlay writes it when the route did
/// not define it: what the plan says of it, with what it takes as `input`.
fn dsh_pi_ai_entry(entry: &DshModelEntry) -> serde_json::Value {
    let mut row = serde_json::Map::new();
    row.insert("id".into(), entry.id.clone().into());
    put_text(&mut row, "name", &entry.name);
    put_number(&mut row, "contextWindow", &entry.context_window);
    put_number(&mut row, "maxTokens", &entry.max_tokens);
    let input: Vec<&str> = entry
        .input_modalities
        .iter()
        .flatten()
        .filter(|modality| DSH_PI_AI_INPUT_MODALITIES.contains(&modality.as_str()))
        .map(String::as_str)
        .collect();
    if !input.is_empty() {
        row.insert("input".into(), input.into());
    }
    with_output_cap(serde_json::Value::Object(row))
}

/// A route says something besides its address, key and models that could be
/// a credential: it is not written anywhere. `Err` names what was wrong with
/// the route table, never anything in it.
fn refuse_secrets(where_: &str, value: &serde_json::Value) -> Result<(), String> {
    match find_inline_secret(value) {
        Some(path) => Err(format!(
            "a dsh route of the launch plan carries a credential ({where_}.{path}); the plan is not used"
        )),
        None => Ok(()),
    }
}

/// A model row of a `llm-pi-ai` route: the route's own definition of it when
/// it has one for this id (written as it was, with an output cap), else what
/// the plan says of it.
fn dsh_route_model(
    entry: &DshModelEntry,
    raw: Option<&serde_json::Value>,
) -> Result<serde_json::Value, String> {
    match raw {
        Some(defined)
            if defined.is_object()
                && defined.get("id").and_then(serde_json::Value::as_str)
                    == Some(entry.id.as_str()) =>
        {
            refuse_secrets("models", defined)?;
            Ok(with_output_cap(defined.clone()))
        }
        _ => Ok(dsh_pi_ai_entry(entry)),
    }
}

/// The model as a route of the plan defines it — the gateway's own
/// definition, field for field — from any route of the plan, mounted or not
/// (one the machine reaches with its own configuration carries it too).
/// `None` when no route of the plan lists the model.
fn defined_model(dsh: &DshLaunch, model_id: &str) -> Option<Result<serde_json::Value, String>> {
    for route in &dsh.routes {
        if let Some(entry) = route.models.iter().find(|entry| entry.id == model_id) {
            let raw = route.raw_models.as_ref().and_then(|raw| raw.get(model_id));
            return Some(dsh_route_model(entry, raw));
        }
    }
    for own in &dsh.own_routes {
        if let Some(model) = own.models.iter().find(|model| model.model.id == model_id)
            && model.raw.is_some()
        {
            return Some(dsh_route_model(&model.model, model.raw.as_ref()));
        }
    }
    None
}

/// What a catalog route's provider definition names itself: the fields the
/// plan states, which what the route said besides does not overwrite.
const ROUTE_STATED: &[&str] = &["displayName", "api", "baseURL", "apiKeyEnv", "models"];

/// A catalog route as the `llm-pi-ai` plugin takes it: spoken to through the
/// hub's relay, with what the route that filed the gateway said besides, and
/// each model as that route defined it. `only` narrows the models to one.
fn dsh_route_provider(
    route: &DshRoute,
    _relay_url: &str,
    only: Option<&str>,
) -> Result<serde_json::Value, String> {
    if let Some(provider) = &route.provider {
        refuse_secrets("provider", provider)?;
    }
    let mut provider = serde_json::json!({
        "displayName": route.display_name,
        "api": route.api.clone().unwrap_or_else(|| DSH_DEFAULT_PROTOCOL.to_string()),
        "baseURL": local_source_base_url(&route.source_id),
        "apiKeyEnv": route.api_key_env,
    });
    if let (Some(object), Some(extra)) = (
        provider.as_object_mut(),
        route
            .provider
            .as_ref()
            .and_then(serde_json::Value::as_object),
    ) {
        for (key, value) in extra {
            // What the route said besides address, key and models.
            if !ROUTE_STATED.contains(&key.as_str()) {
                object.insert(key.clone(), value.clone());
            }
        }
    }
    let mut models = Vec::new();
    for entry in &route.models {
        if let Some(only) = only
            && entry.id != only
        {
            continue;
        }
        let raw = route.raw_models.as_ref().and_then(|raw| raw.get(&entry.id));
        models.push(dsh_route_model(entry, raw)?);
    }
    provider["models"] = models.into();
    Ok(provider)
}

/// Fields of the fixed route's own config that the pointed route replaces.
const FIXED_ROUTE_REPLACED: &[&str] = &["baseURL", "apiKeyEnv", "models", "model"];

/// The provider and the model a dsh session was last run on, as dsh keeps
/// them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DshLastUsedModel {
    pub provider: String,
    pub model: String,
}

/// dsh's own record of where a session resumes: the selection it has not run
/// on yet (`pending`), then the one it last ran (`last_used`).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct DshModelSelection {
    pub pending: Option<DshLastUsedModel>,
    pub last_used: Option<DshLastUsedModel>,
}

/// `$DSH_HOME`, else `~/.dsh`.
pub fn dsh_home() -> Option<PathBuf> {
    std::env::var_os("DSH_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".dsh")))
}

/// Read dsh's own record of what a session last ran on: its project cache
/// (`storages/session_projcache/sessions/<id>.json`) keeps
/// `modelSelection.{pending,lastUsed}`, and `session/resume` opens the
/// session on that provider, by name. dsh's files are read here, never
/// written; one that is not there, or not as expected, says nothing.
pub fn read_dsh_model_selection(home: Option<&Path>, native_session_id: &str) -> DshModelSelection {
    if native_session_id.is_empty()
        || !native_session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return DshModelSelection::default();
    }
    let Some(home) = home else {
        return DshModelSelection::default();
    };
    let path = home
        .join("storages")
        .join("session_projcache")
        .join("sessions")
        .join(format!("{native_session_id}.json"));
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .map(|record| parse_dsh_model_selection(&record))
        .unwrap_or_default()
}

/// [`read_dsh_model_selection`] over a record as read: `record.rows.
/// modelSelection.val`.
pub fn parse_dsh_model_selection(record: &serde_json::Value) -> DshModelSelection {
    let value = record
        .pointer("/record/rows/modelSelection/val")
        .and_then(serde_json::Value::as_object);
    let pick = |candidate: Option<&serde_json::Value>| -> Option<DshLastUsedModel> {
        let provider = candidate?.get("provider")?.as_str()?;
        let model = candidate?.get("model")?.as_str()?;
        (!provider.is_empty() && !model.is_empty()).then(|| DshLastUsedModel {
            provider: provider.to_string(),
            model: model.to_string(),
        })
    };
    DshModelSelection {
        pending: pick(value.and_then(|value| value.get("pending"))),
        last_used: pick(value.and_then(|value| value.get("lastUsed"))),
    }
}

/// Providers to define under a name this table does not have, each for the
/// one model the session last ran: `(provider, model id)`. dsh opens a
/// session on its pending selection, else on the one it last ran, by name; a
/// name the plan's table does not define and the session does not open at
/// all (a gateway's name from before, one the catalog does not hold for this
/// machine now). Only a session that is opened again has run on anything.
pub fn dsh_providers_to_define(
    selection: &DshModelSelection,
    dsh: &DshLaunch,
) -> Vec<(String, String)> {
    let defined: std::collections::HashSet<&str> = std::iter::once(DSH_OWN_ROUTE)
        .chain(dsh.routes.iter().map(|route| route.route.as_str()))
        .chain(dsh.own_routes.iter().map(|route| route.route.as_str()))
        .collect();
    let mut seeds = Vec::new();
    for wanted in [selection.pending.as_ref(), selection.last_used.as_ref()]
        .into_iter()
        .flatten()
    {
        // The pending one first; a name is defined once.
        if defined.contains(wanted.provider.as_str())
            || seeds
                .iter()
                .any(|(provider, _)| provider == &wanted.provider)
        {
            continue;
        }
        seeds.push((wanted.provider.clone(), wanted.model.clone()));
    }
    seeds
}

/// The overlay rows of a dsh launch plan, as `{id, config}` plugin rows (a
/// patch replaces a plugin's config whole), before the file is written.
///
/// Only environment variable names (`apiKeyEnv`) appear in the rows: secret
/// key values are never written to disk, and a route of the plan that carries
/// one is refused before anything is written (`Err`).
///
/// `also_known_as` are providers to define besides the routes, under a name
/// the session was last run on ([`dsh_providers_to_define`]).
pub fn dsh_overlay_rows(
    dsh: &DshLaunch,
    relay_url: Option<&str>,
    env: &mut BTreeMap<String, String>,
    token: Option<&str>,
    also_known_as: &[(String, String)],
) -> Result<Vec<serde_json::Value>, String> {
    let mut rows = Vec::new();
    // The machine's own fixed route, with the catalog's models of its gateway.
    if let Some(own) = &dsh.own {
        refuse_secrets("ownRoute", &own.config)?;
        let mut config = own.config.clone();
        if !config.is_object() {
            config = serde_json::json!({});
        }
        localize_gateway_urls_in(&mut config);
        config["models"] = own
            .models
            .iter()
            .map(dsh_own_entry)
            .collect::<Vec<_>>()
            .into();
        rows.push(serde_json::json!({ "id": "llm-deepseek", "config": config }));
    }
    // The fixed route of a machine whose own routes another tool wrote,
    // pointed at the relay.
    if let Some(fixed) = &dsh.fixed
        && relay_url.is_some()
        && let Some(token) = token
    {
        refuse_secrets("fixedRoute", &fixed.original)?;
        let mut config = fixed.original.clone();
        if let Some(object) = config.as_object_mut() {
            for field in FIXED_ROUTE_REPLACED {
                object.remove(*field);
            }
            config = serde_json::Value::Object(object.clone());
        }
        localize_gateway_urls_in(&mut config);
        config["baseURL"] = localize_gateway_url(&fixed.base_url).into();
        config["apiKeyEnv"] = fixed.api_key_env.clone().into();
        config["models"] = fixed
            .models
            .iter()
            .map(|model| dsh_own_entry(&model.model))
            .collect::<Vec<_>>()
            .into();
        env.insert(fixed.api_key_env.clone(), token.to_string());
        rows.push(serde_json::json!({ "id": "llm-deepseek", "config": config }));
    }
    let mut providers = serde_json::Map::new();
    // The machine's own routes, written back beside the catalog's with what
    // the machine has for them (their keys are the machine's own): each as
    // the machine has it, with the models the session lists on it.
    for own in &dsh.own_routes {
        if providers.contains_key(&own.route) {
            continue;
        }
        refuse_secrets("ownRoute", &own.config)?;
        let mut config = own.config.clone();
        if !config.is_object() {
            config = serde_json::json!({});
        }
        localize_gateway_urls_in(&mut config);
        if let Some(object) = config.as_object_mut() {
            object.remove("models");
        }
        config["models"] = own
            .models
            .iter()
            .map(|model| dsh_route_model(&model.model, model.raw.as_ref()))
            .collect::<Result<Vec<_>, _>>()?
            .into();
        providers.insert(own.route.clone(), config);
    }
    // The catalog's gateways, each mounted through the relay.
    for route in &dsh.routes {
        if route.key_here {
            // The machine reaches this gateway with its own dsh configuration;
            // there is nothing for the overlay to mount.
            continue;
        }
        let Some(url) = relay_url else {
            continue;
        };
        let provider = dsh_route_provider(route, url, None)?;
        if let Some(token) = token {
            env.insert(route.api_key_env.clone(), token.to_string());
        }
        providers.insert(route.route.clone(), provider);
    }
    // A provider the session was last run on, by a name this table does not
    // have: dsh opens the session on that name or not at all, so it is
    // defined here, for the one model the session last ran — as the route
    // that has that model, else as the first of the catalog's, else as the
    // pointed fixed route, else as the machine's own. The session is moved to
    // the model the hub has for it as soon as it is open; this is for opening
    // it.
    let mounted: Vec<&DshRoute> = dsh
        .routes
        .iter()
        .filter(|route| !route.key_here && relay_url.is_some())
        .collect();
    for (provider, model_id) in also_known_as {
        if provider.is_empty() || providers.contains_key(provider) {
            continue;
        }
        // The model as a route of the plan defines it, when one does: dsh
        // checks the definition when it opens the session — the efforts the
        // session was saved with included — so a row written from the id
        // alone refuses them (2026-12-27: the loop sessions the old hub ran
        // at `max` on a gateway its model string named by a former name).
        let only_model = defined_model(dsh, model_id)
            .unwrap_or_else(|| Ok(with_output_cap(serde_json::json!({ "id": model_id }))))?;
        let defined = if let Some(like) = mounted
            .iter()
            .find(|route| route.models.iter().any(|entry| entry.id == *model_id))
        {
            // That route under the other name, for that one model — the same
            // definition, field for field. dsh checks the route when it opens
            // the session: a provider's own settings (`reasoning` among them)
            // and the model's raw definition say which efforts the model has.
            // Written from the list's entry alone, the effort a session was
            // saved with was refused as one the model does not support, and
            // no process could open that session again (2026-12-25: sessions
            // saved on a gateway's name from before a rename).
            if let Some(token) = token {
                env.insert(like.api_key_env.clone(), token.to_string());
            }
            dsh_route_provider(like, relay_url.unwrap_or_default(), Some(model_id))?
        } else if let Some(first) = mounted.first() {
            serde_json::json!({
                "api": first.api.clone().unwrap_or_else(|| DSH_DEFAULT_PROTOCOL.to_string()),
                "baseURL": local_source_base_url(&first.source_id),
                "apiKeyEnv": first.api_key_env,
                "models": [only_model],
            })
        } else if let Some(fixed) = dsh.fixed.iter().find(|fixed| !fixed.base_url.is_empty()) {
            // The pointed fixed route is the machine's own route: it speaks
            // whatever protocol that route speaks, and its address is the one
            // that protocol asks for.
            let fixed_api = fixed
                .original
                .get("api")
                .and_then(serde_json::Value::as_str)
                .filter(|api| DSH_PROTOCOLS.contains(api))
                .unwrap_or(DSH_DEFAULT_PROTOCOL);
            serde_json::json!({
                "api": fixed_api,
                "baseURL": dsh_route_address(&localize_gateway_url(&fixed.base_url), Some(fixed_api)),
                "apiKeyEnv": fixed.api_key_env,
                "models": [only_model],
            })
        } else if let Some(own) = &dsh.own {
            // The machine's own route, which the plan carries anyway: the
            // session opens on the name it has.
            let mut definition = own.config.clone();
            if let Some(object) = definition.as_object_mut() {
                object.remove("models");
                object.remove("model");
            }
            definition["models"] = serde_json::json!([only_model]);
            definition
        } else {
            continue;
        };
        providers.insert(provider.clone(), defined);
    }
    if !providers.is_empty() || (dsh.own.is_none() && dsh.fixed.is_none()) {
        rows.push(serde_json::json!({ "id": "llm-pi-ai", "config": { "providers": providers } }));
    }
    Ok(rows)
}

/// Write the session's dsh overlay under `dir` (mode 0600, a fresh file each
/// time) and say what the process is given. `None` when the plan mounts
/// nothing.
///
/// A session opened again (`native_session_id`) is opened on the provider it
/// last ran, by name: one the plan's table does not have is defined on it,
/// for that model ([`dsh_providers_to_define`]).
pub fn write_dsh_overlay(
    launch: &ModelLaunchPlan,
    relay: Option<&RelayGrant>,
    dir: &Path,
    native_session_id: Option<&str>,
) -> Result<Option<DshOverlay>, String> {
    let Some(dsh) = launch.dsh.as_ref() else {
        return Ok(None);
    };
    let also_known_as = match native_session_id {
        Some(id) => {
            dsh_providers_to_define(&read_dsh_model_selection(dsh_home().as_deref(), id), dsh)
        }
        None => Vec::new(),
    };
    let mut env = BTreeMap::new();
    let rows = dsh_overlay_rows(
        dsh,
        relay.map(|relay| relay.url_base.as_str()),
        &mut env,
        relay.map(|relay| relay.token.as_str()),
        &also_known_as,
    )?;
    if rows.is_empty() {
        return Ok(None);
    }
    let value = serde_json::to_value(&rows).map_err(|err| format!("dsh overlay: {err}"))?;
    let yaml = value_to_yaml(&value);
    std::fs::create_dir_all(dir)
        .map_err(|err| format!("dsh overlay dir {}: {err}", dir.display()))?;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let path = dir.join(format!("dsh-catalog-{}-{nanos:x}.yml", std::process::id()));
    write_secret(&path, yaml.as_bytes())?;
    Ok(Some(DshOverlay { path, env }))
}

/// `DSH_PERMISSION_MODE` for a dsh process, from the session's permission
/// mode. dsh reads it when it starts and has no mode call of its own, so this
/// is the only way a mode reaches its sandbox; a switch mid-session stays a
/// Berry-side approval decision over `request_permission`. `read-only` pins
/// its read-only preset; `yolo` — and a session that says nothing,
/// auto-approval being the default for dsh — lets it run everything;
/// `default` and `safe-yolo` pin `workspace-write` explicitly instead of
/// leaving dsh's own default in charge: a local patch to dsh's base config
/// (or a machine-wide preset) can change that default to full access, and a
/// session that asked for its normal confined mode must not silently become
/// unrestricted. A machine that set the variable (`machine_set`) keeps it.
pub fn dsh_permission_env(
    permission_mode: Option<&str>,
    machine_set: bool,
) -> Option<&'static str> {
    if machine_set {
        return None;
    }
    match permission_mode {
        Some("read-only") => Some("read-only"),
        Some("default") | Some("safe-yolo") => Some("workspace-write"),
        None | Some("yolo") => Some("danger-full-access"),
        Some(_) => None,
    }
}

/// Serialize a JSON value as standard block YAML 1.2 without depending on the
/// deprecated `serde_yaml` / `unsafe-libyaml` crate (RUSTSEC-2024-0449).
fn value_to_yaml(value: &serde_json::Value) -> String {
    let mut out = String::new();
    write_yaml_value(value, 0, &mut out);
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

fn write_yaml_key(key: &str, out: &mut String) {
    let plain = !key.is_empty()
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if plain {
        out.push_str(key);
    } else {
        out.push_str(&serde_json::to_string(key).unwrap_or_else(|_| format!("{key:?}")));
    }
}

fn write_yaml_value(value: &serde_json::Value, indent: usize, out: &mut String) {
    use serde_json::Value;
    let pad = " ".repeat(indent);
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&n.to_string()),
        Value::String(s) => {
            out.push_str(&serde_json::to_string(s).unwrap_or_else(|_| format!("{s:?}")));
        }
        Value::Array(items) if items.is_empty() => out.push_str("[]"),
        Value::Array(items) => {
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push('\n');
                }
                out.push_str(&pad);
                match item {
                    Value::Object(map) if !map.is_empty() => {
                        out.push_str("- ");
                        write_yaml_map(map, indent + 2, true, out);
                    }
                    Value::Array(sub) if !sub.is_empty() => {
                        out.push_str("-\n");
                        write_yaml_value(item, indent + 2, out);
                    }
                    _ => {
                        out.push_str("- ");
                        write_yaml_value(item, indent + 2, out);
                    }
                }
            }
        }
        Value::Object(map) if map.is_empty() => out.push_str("{}"),
        Value::Object(map) => write_yaml_map(map, indent, false, out),
    }
}

fn write_yaml_map(
    map: &serde_json::Map<String, serde_json::Value>,
    indent: usize,
    inline_first: bool,
    out: &mut String,
) {
    use serde_json::Value;
    let pad = " ".repeat(indent);
    for (idx, (k, v)) in map.iter().enumerate() {
        if idx > 0 {
            out.push('\n');
            out.push_str(&pad);
        } else if !inline_first {
            out.push_str(&pad);
        }
        write_yaml_key(k, out);
        match v {
            Value::Object(sub) if !sub.is_empty() => {
                out.push_str(":\n");
                write_yaml_map(sub, indent + 2, false, out);
            }
            Value::Array(sub) if !sub.is_empty() => {
                out.push_str(":\n");
                write_yaml_value(v, indent + 2, out);
            }
            _ => {
                out.push_str(": ");
                write_yaml_value(v, indent + 2, out);
            }
        }
    }
}

/// Write a file only this user may read (0600), atomically.
fn write_secret(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true).mode(0o600);
    let mut file = options
        .open(path)
        .map_err(|err| format!("dsh overlay {}: {err}", path.display()))?;
    std::io::Write::write_all(&mut file, bytes)
        .map_err(|err| format!("dsh overlay {}: {err}", path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{ClaudeLaunch, ModelLaunchPlan, RelayGrant};
    use serde_json::json;
    use std::collections::BTreeMap as Map;

    fn plan(key_here: bool, base_url: &str) -> ModelLaunchPlan {
        ModelLaunchPlan {
            catalog_revision: 1,
            model: Some("glm-5.4".into()),
            claude: Some(ClaudeLaunch {
                source_id: "src_aaaaaaaa".into(),
                base_url: base_url.into(),
                model: "glm-5.4".into(),
                env: Map::from([
                    ("ANTHROPIC_API_KEY".to_string(), String::new()),
                    ("ANTHROPIC_MODEL".to_string(), "glm-5.4".into()),
                    ("NOT_A_LAUNCH_KEY".to_string(), "dropped".into()),
                ]),
                key_here,
            }),
            dsh: None,
            codex: None,
        }
    }

    fn relay() -> RelayGrant {
        RelayGrant {
            url_base: "https://hub.test/api/v1/relay/".into(),
            token: "session-token".into(),
            sources: vec!["claude:src_aaaaaaaa".into()],
            expires_at: 0,
        }
    }

    #[test]
    fn through_the_relay_the_cli_gets_the_hub_address_and_the_session_token() {
        let env = claude_env_in(
            &plan(false, "https://gw.example.com"),
            Some(&relay()),
            &Map::new(),
            |_| None,
        )
        .expect("an environment");
        assert_eq!(
            env["ANTHROPIC_BASE_URL"],
            "http://127.0.0.1:18790/s/src_aaaaaaaa"
        );
        // The plan blanked `ANTHROPIC_API_KEY`: the token is the auth token.
        assert_eq!(env["ANTHROPIC_AUTH_TOKEN"], "session-token");
        assert_eq!(env["ANTHROPIC_API_KEY"], "");
        assert_eq!(env["ANTHROPIC_MODEL"], "glm-5.4");
        assert!(
            !env.contains_key("NOT_A_LAUNCH_KEY"),
            "only launch keys survive"
        );

        // Without a token there is nothing to run the CLI with.
        assert!(
            claude_env_in(
                &plan(false, "https://gw.example.com"),
                None,
                &Map::new(),
                |_| None
            )
            .is_none()
        );
    }

    #[test]
    fn a_gateway_the_machine_reaches_itself_takes_its_own_key_and_only_that() {
        let settings = Map::from([
            (
                "ANTHROPIC_BASE_URL".to_string(),
                "https://Gw.example.com/".to_string(),
            ),
            (
                "ANTHROPIC_AUTH_TOKEN".to_string(),
                "machine-key".to_string(),
            ),
        ]);
        let env = claude_env_in(
            &plan(true, "https://gw.example.com"),
            None,
            &settings,
            |_| None,
        )
        .expect("an environment");
        assert_eq!(env["ANTHROPIC_BASE_URL"], "https://gw.example.com");
        assert_eq!(env["ANTHROPIC_AUTH_TOKEN"], "machine-key");

        // Another gateway: the machine's key is not for it.
        assert!(
            claude_env_in(
                &plan(true, "https://other.example.com"),
                None,
                &settings,
                |_| None
            )
            .is_none()
        );
        // The process environment stands in for the file.
        let env = claude_env_in(
            &plan(true, "https://other.example.com"),
            None,
            &Map::new(),
            |name| (name == "ANTHROPIC_BASE_URL").then(|| "https://other.example.com".to_string()),
        );
        assert!(env.is_none(), "an address without a key");
        let env = claude_env_in(
            &plan(true, "https://other.example.com"),
            None,
            &Map::new(),
            |name| match name {
                "ANTHROPIC_BASE_URL" => Some("https://other.example.com".to_string()),
                "ANTHROPIC_API_KEY" => Some("proc-key".to_string()),
                _ => None,
            },
        )
        .expect("an environment");
        // The plan blanked `ANTHROPIC_API_KEY`: the key is the auth token.
        assert_eq!(env["ANTHROPIC_AUTH_TOKEN"], "proc-key");
    }

    #[test]
    fn the_settings_file_states_the_launch_and_never_the_machine_s_own_key() {
        let dir =
            std::env::temp_dir().join(format!("berry-launch-settings-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        // Through the relay: all of it, the session's token included; this
        // user's own; gone when the turn is over.
        let launch = plan(false, "https://gw.example.com");
        let env = claude_env_in(&launch, Some(&relay()), &Map::new(), |_| None).unwrap();
        let settings =
            ClaudeLaunchSettings::write(&dir, claude_settings_env(&launch, &env)).expect("written");
        let path = settings.path().to_path_buf();
        let stated: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            stated,
            json!({"env": {
                "ANTHROPIC_API_KEY": "",
                "ANTHROPIC_AUTH_TOKEN": "session-token",
                "ANTHROPIC_BASE_URL": "http://127.0.0.1:18790/s/src_aaaaaaaa",
                "ANTHROPIC_MODEL": "glm-5.4",
                "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "900000",
            }})
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        drop(settings);
        assert!(!path.exists(), "gone when the turn is over");

        // A gateway the machine reaches itself: everything but its own key,
        // which stays where Claude Code reads it anyway.
        let launch = plan(true, "https://gw.example.com");
        let machine = Map::from([
            (
                "ANTHROPIC_BASE_URL".to_string(),
                "https://gw.example.com".to_string(),
            ),
            (
                "ANTHROPIC_AUTH_TOKEN".to_string(),
                "machine-key".to_string(),
            ),
        ]);
        let env = claude_env_in(&launch, None, &machine, |_| None).unwrap();
        assert_eq!(env["ANTHROPIC_AUTH_TOKEN"], "machine-key");
        let stated = claude_settings_env(&launch, &env);
        assert!(
            !stated.values().any(|value| value == "machine-key"),
            "{stated:?}"
        );
        assert_eq!(stated["ANTHROPIC_BASE_URL"], "https://gw.example.com");
        assert_eq!(stated["ANTHROPIC_API_KEY"], "");
        assert_eq!(stated["ANTHROPIC_MODEL"], "glm-5.4");
        assert_eq!(stated["CLAUDE_CODE_AUTO_COMPACT_WINDOW"], "900000");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_auto_compact_window_is_given_unless_the_machine_names_its_own() {
        // Nothing in the machine's settings: the launch names 900000 (the model name the
        // catalog starts Claude Code with, `src_xxx:model[1m]`, cannot match a per-model
        // `modelSettings` entry).
        let env = claude_env_in(
            &plan(false, "https://gw.example.com"),
            Some(&relay()),
            &Map::new(),
            |_| None,
        )
        .expect("an environment");
        assert_eq!(
            env[CLAUDE_AUTO_COMPACT_WINDOW_ENV],
            CLAUDE_AUTO_COMPACT_WINDOW
        );

        // A machine that already sets a window of its own keeps it.
        let machine = Map::from([(
            CLAUDE_AUTO_COMPACT_WINDOW_ENV.to_string(),
            "800000".to_string(),
        )]);
        let env = claude_env_in(
            &plan(false, "https://gw.example.com"),
            Some(&relay()),
            &machine,
            |_| None,
        )
        .expect("an environment");
        assert!(!env.contains_key(CLAUDE_AUTO_COMPACT_WINDOW_ENV));
        assert_eq!(
            claude_settings_env(&plan(false, "https://gw.example.com"), &env)
                .get(CLAUDE_AUTO_COMPACT_WINDOW_ENV),
            None
        );
    }

    #[test]
    fn the_model_and_effort_the_cli_is_started_with() {
        assert_eq!(
            claude_model(Some(&plan(true, "x")), Some("stored")),
            Some("glm-5.4")
        );
        let mut default = plan(true, "x");
        default.claude.as_mut().unwrap().model = String::new();
        assert_eq!(
            claude_model(Some(&default), Some("stored")),
            None,
            "default: the seats decide"
        );
        assert_eq!(claude_model(None, Some("stored")), Some("stored"));
        assert_eq!(claude_effort(Some(" High ")), Some("high".into()));
        assert_eq!(claude_effort(Some("auto")), None);
        assert_eq!(claude_effort(Some("default")), None);
        assert_eq!(claude_effort(None), None);
    }

    #[test]
    fn the_dsh_overlay_mounts_the_plan_through_the_relay_with_the_token() {
        use berry_protocol::{
            DshFixedModel, DshFixedRoute, DshLaunch, DshModelEntry, DshOwnRouteModel,
            DshOwnRouteRow, DshRoute,
        };
        let dsh = DshLaunch {
            own: None,
            fixed: Some(DshFixedRoute {
                original: json!({"baseURL": "https://gateway-a.example.com", "apiKeyEnv": "HOME_KEY", "model": "deepseek-v4-flash", "models": [{"id": "old"}], "modelsExtra": "kept"}),
                base_url: "http://127.0.0.1:18790".into(),
                api_key_env: "BERRY_DSH_KEY_FIXED".into(),
                models: vec![DshFixedModel {
                    source_id: "src_aaaaaaaa".into(),
                    model: DshModelEntry {
                        id: "glm-5.4".into(),
                        name: Some("GLM 5.4".into()),
                        context_window: Some(1048576),
                        max_tokens: None,
                        description: Some("GLM 5.4 on the gateway".into()),
                        input_modalities: Some(vec!["text".into(), "image".into()]),
                        ..Default::default()
                    },
                }],
            }),
            routes: vec![DshRoute {
                route: "berry-dddddddd".into(),
                display_name: "gpt".into(),
                source_id: "src_dddddddd".into(),
                base_url: "https://gpt.example.com/v1".into(),
                api_key_env: "BERRY_DSH_KEY_dddddddd".into(),
                api: Some("openai-responses".into()),
                provider: Some(json!({"reasoning": "high", "baseURL": "not-this"})),
                models: vec![
                    DshModelEntry {
                        id: "gpt-x".into(),
                        ..Default::default()
                    },
                    DshModelEntry {
                        id: "gpt-y".into(),
                        name: Some("GPT Y".into()),
                        input_modalities: Some(vec!["text".into(), "image".into(), "pdf".into()]),
                        ..Default::default()
                    },
                ],
                raw_models: Some(Map::from([(
                    "gpt-x".to_string(),
                    json!({"id": "gpt-x", "name": "GPT X", "maxTokens": 4096}),
                )])),
                key_here: false,
            }],
            own_routes: vec![DshOwnRouteRow {
                route: "super".into(),
                config: json!({"displayName": "super", "api": "anthropic-messages", "baseURL": "https://super.example.com", "apiKeyEnv": "SUPER_KEY"}),
                models: vec![DshOwnRouteModel {
                    model: DshModelEntry {
                        id: "glm-5.4".into(),
                        ..Default::default()
                    },
                    raw: Some(json!({"id": "glm-5.4", "name": "GLM 5.4"})),
                }],
            }],
        };
        let launch = ModelLaunchPlan {
            catalog_revision: 1,
            model: None,
            claude: None,
            dsh: Some(dsh),
            codex: None,
        };
        let mut env = Map::new();
        let rows = dsh_overlay_rows(
            launch.dsh.as_ref().unwrap(),
            Some(&relay().url_base),
            &mut env,
            Some(&relay().token),
            &[],
        )
        .unwrap();
        assert_eq!(
            rows.len(),
            2,
            "the fixed route, then llm-pi-ai with the catalog's and the machine's routes: {rows:?}"
        );
        let fixed = &rows[0];
        assert_eq!(fixed["id"], "llm-deepseek");
        assert_eq!(fixed["config"]["baseURL"], "http://127.0.0.1:18790");
        assert_eq!(fixed["config"]["apiKeyEnv"], "BERRY_DSH_KEY_FIXED");
        assert_eq!(
            fixed["config"]["modelsExtra"], "kept",
            "what the route said otherwise stays"
        );
        assert!(fixed["config"].get("model").is_none(), "replaced fields go");
        let model = &fixed["config"]["models"][0];
        assert_eq!(model["name"], "GLM 5.4");
        // A patch replaces the row whole: what the plan says of the model is
        // said again, as the machine's own route writes it.
        assert_eq!(model["description"], "GLM 5.4 on the gateway");
        assert_eq!(model["contextWindow"], 1048576);
        assert_eq!(model["inputModalities"], json!(["text", "image"]));
        assert_eq!(
            model["maxTokens"], 131072,
            "an output cap when it names none"
        );
        let providers = &rows[1]["config"]["providers"];
        assert_eq!(
            providers["berry-dddddddd"]["baseURL"],
            "http://127.0.0.1:18790/s/src_dddddddd"
        );
        assert_eq!(providers["berry-dddddddd"]["api"], "openai-responses");
        assert_eq!(
            providers["berry-dddddddd"]["models"][0]["maxTokens"], 4096,
            "the gateway's own definition"
        );
        assert_eq!(providers["berry-dddddddd"]["reasoning"], "high");
        // A model the route did not define: what the plan says of it, with
        // what it takes as `input` — only what the plugin accepts.
        let undefined = &providers["berry-dddddddd"]["models"][1];
        assert_eq!(undefined["id"], "gpt-y");
        assert_eq!(undefined["input"], json!(["text", "image"]));
        assert_eq!(undefined["maxTokens"], 131072);
        assert_eq!(
            providers["berry-dddddddd"]["baseURL"], "http://127.0.0.1:18790/s/src_dddddddd",
            "the provider's own address does not win"
        );
        assert_eq!(
            providers["super"]["apiKeyEnv"], "SUPER_KEY",
            "the machine's own route keeps its key variable"
        );
        assert_eq!(
            providers["super"]["models"][0]["maxTokens"], 131072,
            "a model without a cap gets one"
        );
        assert_eq!(
            env,
            Map::from([
                (
                    "BERRY_DSH_KEY_FIXED".to_string(),
                    "session-token".to_string()
                ),
                (
                    "BERRY_DSH_KEY_dddddddd".to_string(),
                    "session-token".to_string()
                ),
            ])
        );
    }

    #[test]
    fn the_overlay_is_written_for_the_owner_alone_and_mounts_nothing_without_a_token() {
        use berry_protocol::{DshFixedRoute, DshLaunch, DshModelEntry, DshRoute};
        let launch = ModelLaunchPlan {
            catalog_revision: 1,
            model: None,
            claude: None,
            codex: None,
            dsh: Some(DshLaunch {
                fixed: Some(DshFixedRoute {
                    original: json!({"api": "anthropic-messages"}),
                    base_url: "http://127.0.0.1:18790".into(),
                    api_key_env: "BERRY_DSH_KEY_FIXED".into(),
                    models: vec![],
                }),
                routes: vec![DshRoute {
                    route: "berry-dddddddd".into(),
                    display_name: "gpt".into(),
                    source_id: "src_dddddddd".into(),
                    base_url: "https://gpt.example.com/v1".into(),
                    api_key_env: "BERRY_DSH_KEY_dddddddd".into(),
                    api: None,
                    provider: None,
                    models: vec![DshModelEntry {
                        id: "gpt-x".into(),
                        ..Default::default()
                    }],
                    raw_models: None,
                    key_here: false,
                }],
                ..Default::default()
            }),
        };
        // No token: the pointed route has nowhere to go and the catalog's
        // routes are not mounted, so the process is not patched at all.
        assert!(
            write_dsh_overlay(
                &launch,
                None,
                std::path::Path::new("/nonexistent-ignored"),
                None
            )
            .unwrap()
            .is_none()
        );

        let dir =
            std::env::temp_dir().join(format!("berry-dsh-overlay-test-{}", std::process::id()));
        let overlay = write_dsh_overlay(&launch, Some(&relay()), &dir, None)
            .unwrap()
            .expect("an overlay");
        let text = std::fs::read_to_string(&overlay.path).unwrap();
        assert!(
            text.contains("llm-deepseek") && text.contains("/s/src_dddddddd"),
            "the pointed route: {text}"
        );
        assert!(
            text.contains("llm-pi-ai")
                && text.contains("berry-dddddddd")
                && text.contains("/s/src_dddddddd"),
            "{text}"
        );
        assert_eq!(
            overlay.env,
            Map::from([
                (
                    "BERRY_DSH_KEY_FIXED".to_string(),
                    "session-token".to_string()
                ),
                (
                    "BERRY_DSH_KEY_dddddddd".to_string(),
                    "session-token".to_string()
                ),
            ])
        );
        assert!(
            !text.contains("session-token"),
            "the token is in the environment, never in the file"
        );
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&overlay.path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        // The file goes when the turn is over.
        let path = overlay.path.clone();
        drop(overlay);
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
    /// A plan with one catalog route through the relay and nothing else.
    fn route_launch(provider: Option<serde_json::Value>) -> ModelLaunchPlan {
        use berry_protocol::{DshLaunch, DshModelEntry, DshRoute};
        ModelLaunchPlan {
            catalog_revision: 1,
            model: None,
            claude: None,
            codex: None,
            dsh: Some(DshLaunch {
                routes: vec![DshRoute {
                    route: "berry-dddddddd".into(),
                    display_name: "gpt".into(),
                    source_id: "src_dddddddd".into(),
                    base_url: "https://gpt.example.com/v1".into(),
                    api_key_env: "BERRY_DSH_KEY_dddddddd".into(),
                    api: None,
                    provider,
                    models: vec![DshModelEntry {
                        id: "gpt-x".into(),
                        ..Default::default()
                    }],
                    raw_models: None,
                    key_here: false,
                }],
                ..Default::default()
            }),
        }
    }

    #[test]
    fn a_route_that_carries_a_credential_is_refused_and_nothing_is_written() {
        use berry_protocol::{
            DshFixedModel, DshFixedRoute, DshLaunch, DshModelEntry, DshOwnRouteModel,
            DshOwnRouteRow,
        };
        // What was wrong and where, never anything of it.
        for (where_, launch) in [
            (
                "provider",
                route_launch(Some(json!({"apiKey": "sk-the-provider-key"}))),
            ),
            ("models", {
                let mut launch = route_launch(None);
                launch.dsh.as_mut().unwrap().routes[0].raw_models = Some(Map::from([(
                    "gpt-x".to_string(),
                    json!({"id": "gpt-x", "authToken": "the-model-token"}),
                )]));
                launch
            }),
            (
                "fixedRoute",
                ModelLaunchPlan {
                    dsh: Some(DshLaunch {
                        fixed: Some(DshFixedRoute {
                            original: json!({"api": "anthropic-messages", "headers": {"password": "the-fixed-password"}}),
                            base_url: "http://127.0.0.1:18790".into(),
                            api_key_env: "BERRY_DSH_KEY_FIXED".into(),
                            models: vec![DshFixedModel {
                                source_id: "src_aaaaaaaa".into(),
                                model: DshModelEntry {
                                    id: "glm-5.4".into(),
                                    ..Default::default()
                                },
                            }],
                        }),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
            ),
            ("ownRoute", {
                let mut launch = route_launch(None);
                launch.dsh.as_mut().unwrap().own_routes = vec![DshOwnRouteRow {
                    route: "super".into(),
                    config: json!({"apiKeyEnv": "SUPER_KEY", "secretRef": "not-a-secret", "clientSecret": "the-own-secret"}),
                    models: vec![DshOwnRouteModel {
                        model: DshModelEntry {
                            id: "glm-5.4".into(),
                            ..Default::default()
                        },
                        raw: None,
                    }],
                }];
                launch
            }),
        ] {
            let dir = std::env::temp_dir().join(format!(
                "berry-dsh-refused-{}-{}",
                std::process::id(),
                where_
            ));
            let err = write_dsh_overlay(&launch, Some(&relay()), &dir, None).unwrap_err();
            assert!(err.contains(where_), "{where_}: {err}");
            assert!(err.contains("carries a credential"), "{err}");
            for secret in [
                "sk-the-provider-key",
                "the-model-token",
                "the-fixed-password",
                "the-own-secret",
            ] {
                assert!(!err.contains(secret), "the message never quotes it: {err}");
            }
            assert!(!dir.exists(), "nothing is written: {}", dir.display());
        }
        // A name that only says where a key lives is not a key, nor is a
        // number under a secret-looking name.
        let launch = route_launch(Some(
            json!({"apiKeyEnv": "SOME_KEY", "tokenCacheSize": 3, "authRef": "ref-1"}),
        ));
        let mut env = Map::new();
        assert!(
            dsh_overlay_rows(
                launch.dsh.as_ref().unwrap(),
                Some(&relay().url_base),
                &mut env,
                Some(&relay().token),
                &[]
            )
            .is_ok()
        );
    }

    #[test]
    fn a_session_opened_again_finds_the_provider_it_last_ran_on() {
        use berry_protocol::{DshFixedModel, DshFixedRoute, DshOwnRoute};
        // dsh's record: the selection not run on yet, then the one it last ran.
        let record = json!({"record": {"rows": {"title": {"val": "x"}, "modelSelection": {"val": {
            "pending": {"provider": "berry-oldgate", "model": "glm-5.4"},
            "lastUsed": {"provider": "renamed-gateway", "model": "glm-5.3-flash"}
        }}}}});
        let selection = parse_dsh_model_selection(&record);
        assert_eq!(
            selection,
            DshModelSelection {
                pending: Some(DshLastUsedModel {
                    provider: "berry-oldgate".into(),
                    model: "glm-5.4".into()
                }),
                last_used: Some(DshLastUsedModel {
                    provider: "renamed-gateway".into(),
                    model: "glm-5.3-flash".into()
                }),
            }
        );
        assert_eq!(
            parse_dsh_model_selection(
                &json!({"record": {"rows": {"modelSelection": {"val": {"pending": {"provider": "", "model": "x"}, "lastUsed": "junk"}}}}})
            ),
            DshModelSelection::default()
        );
        assert_eq!(
            parse_dsh_model_selection(&json!({})),
            DshModelSelection::default()
        );

        // The names the table has are not defined again — a route, the
        // machine's own route, the llm plugin's own provider; the pending one
        // comes first; a name is defined once.
        let mut launch = route_launch(None);
        {
            let dsh = launch.dsh.as_mut().unwrap();
            dsh.routes[0].route = "renamed-gateway".into();
            dsh.own_routes = vec![berry_protocol::DshOwnRouteRow {
                route: "deepseek-official".into(),
                config: json!({"api": "anthropic-messages", "baseURL": "https://machine.example.com", "apiKeyEnv": "MACHINE_KEY"}),
                models: vec![],
            }];
        }
        assert_eq!(
            dsh_providers_to_define(&selection, launch.dsh.as_ref().unwrap()),
            vec![("berry-oldgate".to_string(), "glm-5.4".to_string())],
            "the name a route has now is not defined again"
        );
        launch.dsh.as_mut().unwrap().own_routes.clear();
        launch.dsh.as_mut().unwrap().routes[0].route = "berry-dddddddd".into();
        assert_eq!(
            dsh_providers_to_define(&selection, launch.dsh.as_ref().unwrap()),
            vec![
                ("berry-oldgate".to_string(), "glm-5.4".to_string()),
                ("renamed-gateway".to_string(), "glm-5.3-flash".to_string())
            ]
        );
        let twice = DshModelSelection {
            pending: Some(DshLastUsedModel {
                provider: "same".into(),
                model: "a".into(),
            }),
            last_used: Some(DshLastUsedModel {
                provider: "same".into(),
                model: "b".into(),
            }),
        };
        assert_eq!(
            dsh_providers_to_define(&twice, launch.dsh.as_ref().unwrap()),
            vec![("same".to_string(), "a".to_string())]
        );

        // dsh's file itself, read from where it keeps it — and not read at
        // all for an id that would not name one.
        let home = std::env::temp_dir().join(format!("berry-dsh-home-{}", std::process::id()));
        let sessions = home.join("storages/session_projcache/sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::write(
            sessions.join("native-1.json"),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();
        assert_eq!(read_dsh_model_selection(Some(&home), "native-1"), selection);
        assert_eq!(
            read_dsh_model_selection(Some(&home), "native-2"),
            DshModelSelection::default(),
            "no record says nothing"
        );
        assert_eq!(
            read_dsh_model_selection(Some(&home), "../native-1"),
            DshModelSelection::default(),
            "only an id names a record"
        );
        let _ = std::fs::remove_dir_all(&home);

        // A name the table does not have is defined on it, for that one model:
        // as the route that has the model — the same definition, field for
        // field, with the key variable the route reads.
        let mut launch = route_launch(Some(json!({"reasoning": "high"})));
        launch.dsh.as_mut().unwrap().routes[0].models = vec![
            berry_protocol::DshModelEntry {
                id: "glm-5.4".into(),
                ..Default::default()
            },
            berry_protocol::DshModelEntry {
                id: "gpt-x".into(),
                ..Default::default()
            },
        ];
        launch.dsh.as_mut().unwrap().routes[0].raw_models = Some(Map::from([(
            "glm-5.4".to_string(),
            json!({"id": "glm-5.4", "name": "GLM 5.4", "reasoningEfforts": {"low": "low", "high": "high"}}),
        )]));
        let mut env = Map::new();
        let rows = dsh_overlay_rows(
            launch.dsh.as_ref().unwrap(),
            Some(&relay().url_base),
            &mut env,
            Some(&relay().token),
            &[("berry-oldgate".into(), "glm-5.4".into())],
        )
        .unwrap();
        let providers = &rows[0]["config"]["providers"];
        assert_eq!(providers["berry-oldgate"]["reasoning"], "high");
        assert_eq!(providers["berry-oldgate"]["displayName"], "gpt");
        assert_eq!(
            providers["berry-oldgate"]["baseURL"],
            "http://127.0.0.1:18790/s/src_dddddddd"
        );
        assert_eq!(
            providers["berry-oldgate"]["apiKeyEnv"],
            "BERRY_DSH_KEY_dddddddd"
        );
        assert_eq!(
            providers["berry-oldgate"]["models"],
            json!([{"id": "glm-5.4", "name": "GLM 5.4", "reasoningEfforts": {"low": "low", "high": "high"}, "maxTokens": 131072}]),
            "that one model, as the route defines it"
        );
        assert_eq!(
            env.get("BERRY_DSH_KEY_dddddddd").map(String::as_str),
            Some("session-token")
        );

        // A model no route has: as the first of the catalog's routes.
        let rows = dsh_overlay_rows(
            launch.dsh.as_ref().unwrap(),
            Some(&relay().url_base),
            &mut env,
            Some(&relay().token),
            &[("old".into(), "glm-9".into())],
        )
        .unwrap();
        let providers = &rows[0]["config"]["providers"];
        assert_eq!(
            providers["old"],
            json!({"api": "anthropic-messages", "baseURL": "http://127.0.0.1:18790/s/src_dddddddd", "apiKeyEnv": "BERRY_DSH_KEY_dddddddd", "models": [{"id": "glm-9", "maxTokens": 131072}]})
        );

        // No catalog route: as the pointed fixed route, which speaks whatever
        // the machine's own route speaks; else as the machine's own route.
        let fixed = ModelLaunchPlan {
            dsh: Some(DshLaunch {
                fixed: Some(DshFixedRoute {
                    original: json!({"api": "openai-responses", "baseURL": "https://gateway-a.example.com/v1", "apiKeyEnv": "HOME_KEY", "extra": "kept"}),
                    base_url: "http://127.0.0.1:18790".into(),
                    api_key_env: "BERRY_DSH_KEY_FIXED".into(),
                    models: vec![DshFixedModel {
                        source_id: "src_aaaaaaaa".into(),
                        model: berry_protocol::DshModelEntry {
                            id: "glm-5.4".into(),
                            ..Default::default()
                        },
                    }],
                }),
                ..Default::default()
            }),
            ..Default::default()
        };
        let rows = dsh_overlay_rows(
            fixed.dsh.as_ref().unwrap(),
            Some(&relay().url_base),
            &mut env,
            Some(&relay().token),
            &[("old".into(), "glm-9".into())],
        )
        .unwrap();
        let providers = &rows[1]["config"]["providers"];
        assert_eq!(
            providers["old"],
            json!({"api": "openai-responses", "baseURL": "http://127.0.0.1:18790", "apiKeyEnv": "BERRY_DSH_KEY_FIXED", "models": [{"id": "glm-9", "maxTokens": 131072}]})
        );
        let own = ModelLaunchPlan {
            dsh: Some(DshLaunch {
                own: Some(DshOwnRoute {
                    config: json!({"baseURL": "https://gateway-a.example.com", "apiKeyEnv": "HOME_KEY", "model": "deepseek-v4", "models": [{"id": "deepseek-v4"}]}),
                    models: vec![],
                }),
                ..Default::default()
            }),
            ..Default::default()
        };
        let rows = dsh_overlay_rows(
            own.dsh.as_ref().unwrap(),
            Some(&relay().url_base),
            &mut env,
            Some(&relay().token),
            &[("old".into(), "glm-9".into())],
        )
        .unwrap();
        assert_eq!(
            rows.len(),
            2,
            "the machine's own route, and the provider under the old name: {rows:?}"
        );
        let providers = &rows[1]["config"]["providers"];
        assert_eq!(
            providers["old"],
            json!({"baseURL": "https://gateway-a.example.com", "apiKeyEnv": "HOME_KEY", "models": [{"id": "glm-9", "maxTokens": 131072}]})
        );

        // Through it all: a session opened again gets its providers from dsh's
        // own record of it, and the file says so.
        let dir = std::env::temp_dir().join(format!("berry-dsh-alias-{}", std::process::id()));
        let overlay = write_dsh_overlay(&launch, Some(&relay()), &dir, Some("native-1"))
            .unwrap()
            .expect("an overlay");
        assert!(!overlay.path.to_string_lossy().contains("native-1"));
        let text = std::fs::read_to_string(&overlay.path).unwrap();
        assert!(
            text.contains("glm-5.4") && text.contains("berry-dddddddd"),
            "{text}"
        );
        drop(overlay);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_permission_mode_reaches_dsh_from_the_session_unless_the_machine_set_it() {
        // dsh reads the variable when it starts and has no mode call.
        assert_eq!(
            dsh_permission_env(Some("read-only"), false),
            Some("read-only")
        );
        assert_eq!(
            dsh_permission_env(Some("yolo"), false),
            Some("danger-full-access")
        );
        assert_eq!(
            dsh_permission_env(None, false),
            Some("danger-full-access"),
            "no mode said: auto-approval is the default for dsh"
        );
        assert_eq!(
            dsh_permission_env(Some("default"), false),
            Some("workspace-write"),
            "default must pin its confined preset, not inherit dsh's own default"
        );
        assert_eq!(
            dsh_permission_env(Some("safe-yolo"), false),
            Some("workspace-write")
        );
        assert_eq!(
            dsh_permission_env(Some("read-only"), true),
            None,
            "the machine's own setting stays"
        );
        assert_eq!(dsh_permission_env(None, true), None);
    }

    #[test]
    fn a_provider_defined_so_a_session_opens_carries_the_models_definition() {
        use berry_protocol::{DshFixedRoute, DshLaunch, DshModelEntry, DshRoute};
        // The machine reaches this gateway with its own dsh configuration, so
        // the overlay mounts no route for it — but the plan still says how
        // the gateway defines the model.
        let definition = json!({
            "id": "gpt-6.3-astra",
            "name": "GPT 6.3 Astra (模型网关)",
            "contextWindow": 920000,
            "maxTokens": 128000,
            "input": ["text", "image"],
            "reasoningEfforts": {"high": "high", "low": "low", "max": "max", "medium": "medium", "xhigh": "xhigh"},
        });
        let dsh = DshLaunch {
            own: None,
            fixed: Some(DshFixedRoute {
                original: json!({"baseURL": "https://gateway-a.example.com", "apiKeyEnv": "HOME_KEY"}),
                base_url: "http://127.0.0.1:18790".into(),
                api_key_env: "BERRY_DSH_KEY_FIXED".into(),
                models: vec![],
            }),
            routes: vec![DshRoute {
                route: "berry-c12b178c".into(),
                display_name: "模型网关-gpt".into(),
                source_id: "src_c12b178c".into(),
                base_url: "https://gw.example.com".into(),
                api_key_env: "BERRY_DSH_KEY_c12b178c".into(),
                api: Some("anthropic-messages".into()),
                provider: None,
                models: vec![DshModelEntry {
                    id: "gpt-6.3-astra".into(),
                    ..Default::default()
                }],
                raw_models: Some(Map::from([(
                    "gpt-6.3-astra".to_string(),
                    definition.clone(),
                )])),
                key_here: true,
            }],
            own_routes: vec![],
        };
        let mut env = BTreeMap::new();
        // The session was last run on `hapi-c12b178c`, a name the table does
        // not have: it is defined for that one model, as the pointed fixed
        // route — and with the model's definition, efforts included.
        let rows = dsh_overlay_rows(
            &dsh,
            Some("https://hub.test/api/v1/relay"),
            &mut env,
            Some("tok"),
            &[("hapi-c12b178c".to_string(), "gpt-6.3-astra".to_string())],
        )
        .unwrap();
        let providers = &rows
            .iter()
            .find(|row| row["id"] == "llm-pi-ai")
            .expect("the pi-ai row")["config"]["providers"];
        let provider = &providers["hapi-c12b178c"];
        assert_eq!(provider["baseURL"], "http://127.0.0.1:18790");
        assert_eq!(provider["apiKeyEnv"], "BERRY_DSH_KEY_FIXED");
        let model = &provider["models"][0];
        assert_eq!(model["id"], "gpt-6.3-astra");
        assert_eq!(model["reasoningEfforts"]["max"], "max");
        assert_eq!(model["contextWindow"], 920000);
        // With no definition anywhere, the row is written from the id alone.
        let thin = dsh_overlay_rows(
            &dsh,
            Some("https://hub.test/api/v1/relay"),
            &mut env,
            Some("tok"),
            &[("hapi-c12b178c".to_string(), "gpt-unknown".to_string())],
        )
        .unwrap();
        let providers =
            &thin.iter().find(|row| row["id"] == "llm-pi-ai").unwrap()["config"]["providers"];
        assert_eq!(providers["hapi-c12b178c"]["models"][0]["id"], "gpt-unknown");
        assert!(
            providers["hapi-c12b178c"]["models"][0]
                .get("reasoningEfforts")
                .is_none()
        );
    }

    #[test]
    fn legacy_loopback_gateway_urls_follow_the_generation_port_and_keep_path_and_query() {
        let actual = "http://127.0.0.1:54321";
        assert_eq!(
            localize_gateway_url_to("http://127.0.0.1:18790/s/src_a?beta=true", actual),
            "http://127.0.0.1:54321/s/src_a?beta=true"
        );
        assert_eq!(
            localize_gateway_url_to("http://127.0.0.1:18790", actual),
            "http://127.0.0.1:54321"
        );
        assert_eq!(
            localize_gateway_url_to("http://localhost:18790/v1/", actual),
            "http://127.0.0.1:54321/v1/"
        );
        // External upstreams and an already-dynamic address are untouched.
        assert_eq!(
            localize_gateway_url_to("https://api.deepseek.com/anthropic", actual),
            "https://api.deepseek.com/anthropic"
        );
        assert_eq!(
            localize_gateway_url_to("http://127.0.0.1:54321/s/src_a", actual),
            "http://127.0.0.1:54321/s/src_a"
        );
        assert_eq!(
            localize_gateway_url_to("http://127.0.0.1:18790", "http://127.0.0.1:18790"),
            "http://127.0.0.1:18790"
        );
    }
}
