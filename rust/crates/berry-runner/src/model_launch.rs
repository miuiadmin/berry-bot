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
    CLAUDE_LAUNCH_ENV_KEYS, DSH_DEFAULT_PROTOCOL, DshLaunch, DshModelEntry, DshOwnRouteModel,
    ModelLaunchPlan, RelayGrant, normalize_gateway_url,
};

/// Output cap a dsh model row gets when its definition names none: gateways
/// reject dsh's adapter-wide default (observed 1210 out of range).
const DSH_FALLBACK_MAX_TOKENS: i64 = 131_072;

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
        let key = local_claude_key_in(settings, process_env, &claude.base_url)?;
        (claude.base_url.clone(), key)
    } else {
        let relay = relay?;
        (
            format!(
                "{}/claude/{}",
                relay.url_base.trim_end_matches('/'),
                claude.source_id
            ),
            relay.token.clone(),
        )
    };
    env.insert("ANTHROPIC_BASE_URL".to_string(), base_url);
    env.insert(auth_var.to_string(), key);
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

/// Where Claude Code's settings files of a turn are written (a fresh file
/// per turn, gone when it is over): within the runner's state, this user's
/// own.
pub fn claude_settings_dir() -> PathBuf {
    crate::state::resolve_state_dir_or_default(None)
        .map(|dir| dir.join("tmp").join("claude-settings"))
        .unwrap_or_else(|| {
            std::env::temp_dir()
                .join("berry-runner")
                .join("claude-settings")
        })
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
pub struct DshOverlay {
    pub path: PathBuf,
    pub env: BTreeMap<String, String>,
}

impl Drop for DshOverlay {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Where the session overlays are written (a fresh file per turn).
pub fn dsh_overlay_dir() -> PathBuf {
    std::env::temp_dir()
        .join("berry-runner")
        .join("dsh-overlays")
}

/// A dsh model row as the overlay writes it: the definition as it was given,
/// with an output cap when it names none.
fn dsh_model_row(entry: &DshModelEntry, raw: Option<&serde_json::Value>) -> serde_json::Value {
    let mut row = raw
        .cloned()
        .unwrap_or_else(|| serde_json::json!({ "id": entry.id }));
    if row.get("id").and_then(serde_json::Value::as_str) != Some(entry.id.as_str()) {
        row = serde_json::json!({ "id": entry.id });
    }
    let object = row.as_object_mut().expect("a model row is an object");
    if let Some(name) = entry.name.as_deref().filter(|name| !name.trim().is_empty())
        && object
            .get("name")
            .and_then(serde_json::Value::as_str)
            .is_none_or(str::is_empty)
    {
        object.insert("name".into(), name.into());
    }
    let context_window = object
        .get("contextWindow")
        .and_then(serde_json::Value::as_i64);
    let has_cap = object
        .get("maxTokens")
        .and_then(serde_json::Value::as_i64)
        .is_some_and(|max| max > 0);
    if !has_cap {
        object.insert(
            "maxTokens".into(),
            context_window
                .filter(|window| *window > 0)
                .unwrap_or(DSH_FALLBACK_MAX_TOKENS)
                .min(DSH_FALLBACK_MAX_TOKENS)
                .into(),
        );
    }
    row
}

fn dsh_models(
    rows: &[DshModelEntry],
    raw_of: impl Fn(&DshModelEntry) -> Option<serde_json::Value>,
) -> serde_json::Value {
    rows.iter()
        .map(|entry| dsh_model_row(entry, raw_of(entry).as_ref()))
        .collect::<Vec<_>>()
        .into()
}

/// Fields of the fixed route's own config that the pointed route replaces.
const FIXED_ROUTE_REPLACED: &[&str] = &["baseURL", "apiKeyEnv", "models", "model"];

/// The overlay rows of a dsh launch plan, as `{id, config}` plugin rows (a
/// patch replaces a plugin's config whole), before the file is written.
pub fn dsh_overlay_rows(
    dsh: &DshLaunch,
    relay_url: Option<&str>,
    env: &mut BTreeMap<String, String>,
    token: Option<&str>,
) -> Vec<serde_json::Value> {
    let mut rows = Vec::new();
    // The machine's own fixed route, with the catalog's models of its gateway.
    if let Some(own) = &dsh.own {
        let mut config = own.config.clone();
        if !config.is_object() {
            config = serde_json::json!({});
        }
        config["models"] = dsh_models(&own.models, |_| None);
        rows.push(serde_json::json!({ "id": "llm-deepseek", "config": config }));
    }
    // The fixed route of a machine whose own routes another tool wrote,
    // pointed at the relay.
    if let Some(fixed) = &dsh.fixed
        && relay_url.is_some()
        && let Some(token) = token
    {
        let mut config = fixed.original.clone();
        if let Some(object) = config.as_object_mut() {
            for field in FIXED_ROUTE_REPLACED {
                object.remove(*field);
            }
            config = serde_json::Value::Object(object.clone());
        }
        config["baseURL"] = fixed.base_url.clone().into();
        config["apiKeyEnv"] = fixed.api_key_env.clone().into();
        config["models"] = fixed
            .models
            .iter()
            .map(|model| dsh_model_row(&model.model, None))
            .collect::<Vec<_>>()
            .into();
        env.insert(fixed.api_key_env.clone(), token.to_string());
        rows.push(serde_json::json!({ "id": "llm-deepseek", "config": config }));
    }
    let mut providers = serde_json::Map::new();
    for route in &dsh.routes {
        if route.key_here {
            // The machine reaches this gateway with its own dsh configuration;
            // there is nothing for the overlay to mount.
            continue;
        }
        let Some(url) = relay_url else {
            continue;
        };
        let raw = route.raw_models.clone().unwrap_or_default();
        let mut provider = serde_json::json!({
            "displayName": route.display_name,
            "api": route.api.clone().unwrap_or_else(|| DSH_DEFAULT_PROTOCOL.to_string()),
            "baseURL": format!("{}/dsh/{}", url.trim_end_matches('/'), route.source_id),
            "apiKeyEnv": route.api_key_env,
            "models": dsh_models(&route.models, |entry| raw.get(&entry.id).cloned()),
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
                if !["displayName", "api", "baseURL", "apiKeyEnv", "models"].contains(&key.as_str())
                {
                    object.insert(key.clone(), value.clone());
                }
            }
        }
        if let Some(token) = token {
            env.insert(route.api_key_env.clone(), token.to_string());
        }
        providers.insert(route.route.clone(), provider);
    }
    // The machine's own routes, written back beside the catalog's with what
    // the machine has for them (their keys are the machine's own).
    for own in &dsh.own_routes {
        if providers.contains_key(&own.route) {
            continue;
        }
        let mut config = own.config.clone();
        if !config.is_object() {
            config = serde_json::json!({});
        }
        config["models"] = own
            .models
            .iter()
            .map(|model: &DshOwnRouteModel| dsh_model_row(&model.model, model.raw.as_ref()))
            .collect::<Vec<_>>()
            .into();
        providers.insert(own.route.clone(), config);
    }
    if !providers.is_empty() || (dsh.own.is_none() && dsh.fixed.is_none()) {
        rows.push(serde_json::json!({ "id": "llm-pi-ai", "config": { "providers": providers } }));
    }
    rows
}

/// Write the session's dsh overlay under `dir` (mode 0600, a fresh file each
/// time) and say what the process is given. `None` when the plan mounts
/// nothing.
pub fn write_dsh_overlay(
    launch: &ModelLaunchPlan,
    relay: Option<&RelayGrant>,
    dir: &Path,
) -> Result<Option<DshOverlay>, String> {
    let Some(dsh) = launch.dsh.as_ref() else {
        return Ok(None);
    };
    let mut env = BTreeMap::new();
    let rows = dsh_overlay_rows(
        dsh,
        relay.map(|relay| relay.url_base.as_str()),
        &mut env,
        relay.map(|relay| relay.token.as_str()),
    );
    if rows.is_empty() {
        return Ok(None);
    }
    let yaml = serde_yaml::to_string(&rows).map_err(|err| format!("dsh overlay: {err}"))?;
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
            "https://hub.test/api/v1/relay/claude/src_aaaaaaaa"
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
                "ANTHROPIC_BASE_URL": "https://hub.test/api/v1/relay/claude/src_aaaaaaaa",
                "ANTHROPIC_MODEL": "glm-5.4",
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

        let _ = std::fs::remove_dir_all(&dir);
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
                original: json!({"baseURL": "https://home.example.com", "apiKeyEnv": "HOME_KEY", "model": "deepseek-v4-flash", "models": [{"id": "old"}], "modelsExtra": "kept"}),
                base_url: "https://hub.test/api/v1/relay/dsh/fixed".into(),
                api_key_env: "BERRY_DSH_KEY_FIXED".into(),
                models: vec![DshFixedModel {
                    source_id: "src_aaaaaaaa".into(),
                    model: DshModelEntry {
                        id: "glm-5.4".into(),
                        name: Some("GLM 5.4".into()),
                        context_window: Some(1048576),
                        max_tokens: None,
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
                models: vec![DshModelEntry {
                    id: "gpt-x".into(),
                    name: None,
                    context_window: None,
                    max_tokens: None,
                }],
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
                        name: None,
                        context_window: None,
                        max_tokens: None,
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
        };
        let mut env = Map::new();
        let rows = dsh_overlay_rows(
            launch.dsh.as_ref().unwrap(),
            Some(&relay().url_base),
            &mut env,
            Some(&relay().token),
        );
        assert_eq!(
            rows.len(),
            2,
            "the fixed route, then llm-pi-ai with the catalog's and the machine's routes: {rows:?}"
        );
        let fixed = &rows[0];
        assert_eq!(fixed["id"], "llm-deepseek");
        assert_eq!(
            fixed["config"]["baseURL"],
            "https://hub.test/api/v1/relay/dsh/fixed"
        );
        assert_eq!(fixed["config"]["apiKeyEnv"], "BERRY_DSH_KEY_FIXED");
        assert_eq!(
            fixed["config"]["modelsExtra"], "kept",
            "what the route said otherwise stays"
        );
        assert!(fixed["config"].get("model").is_none(), "replaced fields go");
        assert_eq!(fixed["config"]["models"][0]["name"], "GLM 5.4");
        let providers = &rows[1]["config"]["providers"];
        assert_eq!(
            providers["berry-dddddddd"]["baseURL"],
            "https://hub.test/api/v1/relay/dsh/src_dddddddd"
        );
        assert_eq!(providers["berry-dddddddd"]["api"], "openai-responses");
        assert_eq!(
            providers["berry-dddddddd"]["models"][0]["maxTokens"], 4096,
            "the gateway's own definition"
        );
        assert_eq!(providers["berry-dddddddd"]["reasoning"], "high");
        assert_eq!(
            providers["berry-dddddddd"]["baseURL"],
            "https://hub.test/api/v1/relay/dsh/src_dddddddd",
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
            dsh: Some(DshLaunch {
                fixed: Some(DshFixedRoute {
                    original: json!({"api": "anthropic-messages"}),
                    base_url: "https://hub.test/api/v1/relay/dsh/fixed".into(),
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
            write_dsh_overlay(&launch, None, std::path::Path::new("/nonexistent-ignored"))
                .unwrap()
                .is_none()
        );

        let dir =
            std::env::temp_dir().join(format!("berry-dsh-overlay-test-{}", std::process::id()));
        let overlay = write_dsh_overlay(&launch, Some(&relay()), &dir)
            .unwrap()
            .expect("an overlay");
        let text = std::fs::read_to_string(&overlay.path).unwrap();
        assert!(
            text.contains("llm-deepseek") && text.contains("/relay/dsh/fixed"),
            "the pointed route: {text}"
        );
        assert!(
            text.contains("llm-pi-ai")
                && text.contains("berry-dddddddd")
                && text.contains("/relay/dsh/src_dddddddd"),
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
}
