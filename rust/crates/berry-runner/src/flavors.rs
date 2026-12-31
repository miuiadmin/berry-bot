//! Declarative ACP flavor registry (M3 B8c / Parity H-07 base slice).
//!
//! The legacy TypeScript CLI launched each ACP-speaking agent flavor with its
//! own command, arguments and env overlay (see `cli/src/<flavor>/utils/*Backend.ts`).
//! This module collapses those launch recipes into one static table so the
//! generic [`AcpAdapter`](crate::acp::AcpAdapter) can serve every flavor.
//!
//! Commands/args/env below are taken from the legacy launchers. Nothing here
//! has been verified against the real binaries on a live machine yet; each
//! entry's `notes` records provenance and any legacy behavior not yet ported
//! (dynamic spawn-time overlays, version detection, protocol quirks).
//!
//! Out of scope: non-ACP adapters (`claude`, `codex`, `pi`) keep their own
//! modules; the legacy `berry` / `gemini` aliases have no launcher in the
//! current TS tree and are not declared here.

use tokio::process::Command;

/// Default `ZCODE_BIN` — location of the ZCode GLM runtime the
/// `zcode-acp-server` bridge spawns underneath itself (legacy
/// `cli/src/zcode/utils/zcodeBackend.ts`).
pub const ZCODE_DEFAULT_BIN: &str = "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs";

/// One declarative ACP flavor entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AcpFlavor {
    /// Spec key (`--agent dsh`, `--agent dsh:<cmd> ...`); also becomes the
    /// adapter name and therefore `event.source.agent`.
    pub key: &'static str,
    /// Human-readable label (matches the legacy `shared/src/flavors.ts` label).
    pub label: &'static str,
    /// Full default argv: executable first, then default arguments.
    pub default_command: &'static [&'static str],
    /// Env vars the flavor pins on the child process. Values are defaults:
    /// a value already present in the parent environment wins (mirrors the
    /// legacy overlays that only fill in unset operator env).
    pub env: &'static [(&'static str, &'static str)],
    /// Env vars removed from the child before spawning.
    pub env_remove: &'static [&'static str],
    /// Provenance from the legacy TS launcher + known gaps.
    pub notes: &'static str,
}

/// The declarative flavor table. Keys are unique (pinned by tests).
pub static FLAVORS: &[AcpFlavor] = &[
    AcpFlavor {
        key: "agy",
        label: "Antigravity",
        default_command: &["agy", "acp"],
        env: &[("GEMINI_FORCE_FILE_STORAGE", "true")],
        env_remove: &["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY"],
        notes: "legacy cli/src/agy/utils/agyAcpBackend.ts: `agy acp`; forces file-storage OAuth (GEMINI_FORCE_FILE_STORAGE=true) and strips SSH session markers. ACP flavor.",
    },
    AcpFlavor {
        key: "berry",
        label: "Berry Agent",
        default_command: &["berry-agent", "acp"],
        env: &[],
        env_remove: &[],
        notes: "Berry 2.1 (`RC-M1` P1): `berry-agent acp` launcher (disambiguated from the `berry` CLI control-plane binary); honors BERRY_AGENT_DATA_DIR and BERRY_AGENT_SPEC_BERRY.",
    },
    AcpFlavor {
        key: "copilot",
        label: "Copilot",
        default_command: &["copilot", "--acp", "--stdio"],
        env: &[],
        env_remove: &[],
        notes: "legacy cli/src/copilot/utils/copilotBackend.ts: `copilot --acp --stdio` (+ optional `--mode <agentMode>` for non-interactive modes). COPILOT_CLI_PATH overrides the binary in TS.",
    },
    AcpFlavor {
        key: "cursor",
        label: "Cursor",
        default_command: &["agent", "acp"],
        env: &[],
        env_remove: &[],
        notes: "legacy cli/src/cursor/utils/cursorAcpBackend.ts: `agent acp`; optional leading flags `--auto-review`, `--worktree [name]`, `--add-dir <dir>`, `--model <id>` before the `acp` subcommand.",
    },
    AcpFlavor {
        key: "dsh",
        label: "DeepSeek Harness",
        default_command: &["dsh", "--profile", "acp"],
        env: &[],
        env_remove: &[],
        notes: "legacy cli/src/dsh/utils/dshBackend.ts: `dsh --profile acp`; `--patch <file>` overlays (the session's model routes, the question and assistant-stream bridges). BERRY_DSH_ACP_COMMAND / _ARGS_JSON / _CONFIG set the default argv (see resolve_dsh_command). Spawn-time DSH_PERMISSION_MODE is applied from the session's permission mode (model_launch::dsh_permission_env).",
    },
    AcpFlavor {
        key: "grok",
        label: "Grok Build",
        default_command: &["grok", "--cwd", ".", "agent", "stdio"],
        env: &[],
        env_remove: &[],
        notes: "legacy cli/src/grok/utils/grokBackend.ts: `grok --cwd <cwd> agent [--model <m>] [--reasoning-effort <e>] stdio`. --cwd is top-level and must precede `agent`; `.` stands for the turn cwd (the adapter spawns the child in it). XAI_API_KEY is inherited from the parent env.",
    },
    AcpFlavor {
        key: "hermes",
        label: "Hermes",
        default_command: &["hermes", "acp"],
        env: &[],
        env_remove: &[],
        notes: "legacy cli/src/hermes/utils/hermesBackend.ts: `hermes acp`. BERRY_HERMES_ACP_COMMAND overrides the binary in TS.",
    },
    AcpFlavor {
        key: "kimi",
        label: "Kimi",
        default_command: &["kimi", "acp"],
        env: &[],
        env_remove: &[],
        notes: "legacy cli/src/kimi/utils/kimiBackend.ts: `kimi acp`. Model selection goes over ACP (session/set_model / set_config_option), not KIMI_MODEL env.",
    },
    AcpFlavor {
        key: "opencode",
        label: "OpenCode",
        default_command: &["opencode", "acp"],
        env: &[],
        env_remove: &[],
        notes: "legacy cli/src/opencode/utils/opencodeBackend.ts: v2 `opencode acp` (cwd from spawn); v1 adds `--cwd <cwd> --port <p> --hostname 127.0.0.1`.",
    },
    AcpFlavor {
        key: "zcode",
        label: "ZCode",
        default_command: &["zcode-acp-server"],
        env: &[("ZCODE_BIN", ZCODE_DEFAULT_BIN)],
        env_remove: &[],
        notes: "legacy cli/src/zcode/utils/zcodeBackend.ts: bare `zcode-acp-server` (no subcommand/args); ZCODE_BIN defaults to the ZCode.app GLM runtime when unset. Per-session ZCODE_ACP_MODE overlay is not applied yet. BERRY_ZCODE_ACP_COMMAND overrides the binary in TS.",
    },
];

/// Agent names advertised in `runner.hello.capabilities.agents` that are not
/// ACP flavors (their own adapter modules).
pub const BASE_AGENTS: &[&str] = &["acp", "claude", "codex", "pi"];

/// The declarative flavor table.
pub fn flavor_specs() -> &'static [AcpFlavor] {
    FLAVORS
}

/// Look up a flavor by exact key.
pub fn find_flavor(key: &str) -> Option<&'static AcpFlavor> {
    FLAVORS.iter().find(|flavor| flavor.key == key)
}

/// The dsh flavor's default argv as this machine's environment sets it
/// (legacy `cli/src/dsh/utils/dshBackend.ts`). `BERRY_DSH_ACP_COMMAND` names
/// the binary; `BERRY_DSH_ACP_ARGS_JSON` replaces the arguments wholesale (a
/// JSON array of strings); `BERRY_DSH_ACP_CONFIG` is a config overlay — the
/// official CLI has no `--config` flag and takes it as `--profile acp
/// --patch <file>`, a custom command as `--config <file>`; a custom command
/// alone gets no arguments at all, for a custom wrapper must not silently
/// receive the official flags.
pub fn resolve_dsh_command(env: impl Fn(&str) -> Option<String>) -> Result<Vec<String>, String> {
    const ARGS_JSON_ERROR: &str = "BERRY_DSH_ACP_ARGS_JSON must be a JSON array of strings";
    let non_blank = |name: &str| {
        env(name)
            .filter(|value| !value.trim().is_empty())
            .map(|value| value.trim().to_string())
    };
    let custom = non_blank("BERRY_DSH_ACP_COMMAND");
    let command = custom.clone().unwrap_or_else(|| "dsh".to_string());
    if let Some(raw) = non_blank("BERRY_DSH_ACP_ARGS_JSON") {
        let value: serde_json::Value =
            serde_json::from_str(&raw).map_err(|_| ARGS_JSON_ERROR.to_string())?;
        let args = value
            .as_array()
            .filter(|items| items.iter().all(|item| item.is_string()))
            .ok_or_else(|| ARGS_JSON_ERROR.to_string())?;
        return Ok(std::iter::once(command)
            .chain(
                args.iter()
                    .map(|item| item.as_str().expect("a string").to_string()),
            )
            .collect());
    }
    if let Some(config) = non_blank("BERRY_DSH_ACP_CONFIG") {
        return Ok(if custom.is_some() {
            vec![command, "--config".into(), config]
        } else {
            vec![
                command,
                "--profile".into(),
                "acp".into(),
                "--patch".into(),
                config,
            ]
        });
    }
    if custom.is_some() {
        return Ok(vec![command]);
    }
    Ok(vec![command, "--profile".into(), "acp".into()])
}

/// The flavor's default argv (`command + args`), as the environment sets the
/// dsh one; when that is wrongly set, the table's.
pub fn resolve_flavor_command(key: &str) -> Option<Vec<String>> {
    find_flavor(key).map(|flavor| {
        default_argv_checked(flavor)
            .map(|(_, argv)| argv)
            .unwrap_or_else(|_| default_argv(flavor))
    })
}

/// Env defaults a flavor contributes to its child process.
///
/// `parent_has` reports whether a key is already set in the ambient
/// environment; those keys are skipped so operator overrides stay
/// authoritative (matching the legacy TS overlays).
pub fn resolved_flavor_env(key: &str, parent_has: impl Fn(&str) -> bool) -> Vec<(String, String)> {
    let Some(flavor) = find_flavor(key) else {
        return Vec::new();
    };
    flavor
        .env
        .iter()
        .filter(|(name, _)| !parent_has(name))
        .map(|(name, value)| ((*name).to_string(), (*value).to_string()))
        .collect()
}

/// Apply a flavor's env defaults and removals to a spawn command.
///
/// Ambient variables already set in the parent environment win; `env_remove`
/// entries are always stripped.
pub fn apply_flavor_env(key: &str, cmd: &mut Command) {
    let Some(flavor) = find_flavor(key) else {
        return;
    };
    for (name, value) in resolved_flavor_env(key, |name| std::env::var_os(name).is_some()) {
        cmd.env(name, value);
    }
    for name in flavor.env_remove {
        cmd.env_remove(name);
    }
}

/// Parse a flavor-shaped agent spec.
///
/// Returns `None` when the spec is not flavor-shaped, `Some(Err(..))` when it
/// names a flavor but the override command is missing, and `Some(Ok((flavor,
/// argv)))` otherwise. Accepted shapes:
///
/// - `<flavor>` — default argv from the table.
/// - `<flavor>:<cmd> [args...]` — full argv override (default args dropped,
///   mirroring the legacy "custom wrapper does not get the official
///   subcommand flags" rule); flavor env still applies.
/// - `<flavor> [extra args...]` — default argv plus extra args appended.
pub fn match_flavor_spec(spec: &str) -> Option<Result<(&'static AcpFlavor, Vec<String>), String>> {
    let spec = spec.trim();
    if let Some(flavor) = find_flavor(spec) {
        return Some(default_argv_checked(flavor));
    }
    if let Some((head, rest)) = spec.split_once(':') {
        let flavor = find_flavor(head.trim())?;
        let argv: Vec<String> = rest.split_whitespace().map(|s| s.to_string()).collect();
        if argv.is_empty() {
            return Some(Err(
                "agent spec is missing a command after flavor prefix".into()
            ));
        }
        return Some(Ok((flavor, argv)));
    }
    let mut tokens = spec.split_whitespace();
    let flavor = find_flavor(tokens.next()?)?;
    let mut argv = match default_argv_checked(flavor) {
        Ok((_, argv)) => argv,
        Err(err) => return Some(Err(err)),
    };
    argv.extend(tokens.map(|s| s.to_string()));
    Some(Ok((flavor, argv)))
}

fn default_argv(flavor: &AcpFlavor) -> Vec<String> {
    flavor
        .default_command
        .iter()
        .map(|s| s.to_string())
        .collect()
}

/// The flavor's default argv as this machine's environment sets it: only the
/// dsh one can be set ([`resolve_dsh_command`]), and a wrongly set one is an
/// error rather than a silent default.
fn default_argv_checked(
    flavor: &'static AcpFlavor,
) -> Result<(&'static AcpFlavor, Vec<String>), String> {
    if flavor.key == "dsh" {
        return resolve_dsh_command(|name| std::env::var(name).ok()).map(|argv| (flavor, argv));
    }
    Ok((flavor, default_argv(flavor)))
}

/// Every agent name the runner knows how to serve: the base adapters
/// followed by the flavor keys. What a runner offers the hub is narrower —
/// only the agent its spec serves ([`crate::adapter::agent_of_spec`]).
pub fn supported_agents() -> Vec<&'static str> {
    let mut agents: Vec<&'static str> = BASE_AGENTS.to_vec();
    for flavor in FLAVORS {
        if !agents.contains(&flavor.key) {
            agents.push(flavor.key);
        }
    }
    agents
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_keys_are_unique_and_nonempty() {
        let mut keys = std::collections::HashSet::new();
        assert!(!FLAVORS.is_empty());
        for flavor in FLAVORS {
            assert!(!flavor.key.is_empty());
            assert!(
                keys.insert(flavor.key),
                "duplicate flavor key {}",
                flavor.key
            );
            assert!(!flavor.default_command.is_empty());
            assert!(flavor.default_command.iter().all(|s| !s.is_empty()));
            assert!(!flavor.label.is_empty());
            assert!(!flavor.notes.is_empty());
        }
    }

    #[test]
    fn match_spec_shapes() {
        let (flavor, argv) = match_flavor_spec("dsh").unwrap().unwrap();
        assert_eq!(flavor.key, "dsh");
        assert_eq!(argv, vec!["dsh", "--profile", "acp"]);

        let (flavor, argv) = match_flavor_spec("dsh:/opt/dsh --x").unwrap().unwrap();
        assert_eq!(flavor.key, "dsh");
        assert_eq!(argv, vec!["/opt/dsh", "--x"]);

        let (_, argv) = match_flavor_spec("dsh --x y").unwrap().unwrap();
        assert_eq!(argv, vec!["dsh", "--profile", "acp", "--x", "y"]);

        assert!(match_flavor_spec("dsh:").unwrap().is_err());
        assert!(match_flavor_spec("dsh:   ").unwrap().is_err());
        assert!(match_flavor_spec("bogus").is_none());
        assert!(match_flavor_spec("claude").is_none());
        assert!(match_flavor_spec("acp:foo").is_none());
    }

    #[test]
    fn env_defaults_respect_parent_env() {
        let all = resolved_flavor_env("agy", |_| false);
        assert_eq!(
            all,
            vec![("GEMINI_FORCE_FILE_STORAGE".to_string(), "true".to_string())]
        );
        assert!(resolved_flavor_env("agy", |_| true).is_empty());
        let z = resolved_flavor_env("zcode", |_| false);
        assert_eq!(
            z,
            vec![("ZCODE_BIN".to_string(), ZCODE_DEFAULT_BIN.to_string())]
        );
        assert!(resolved_flavor_env("unknown", |_| false).is_empty());
    }

    #[test]
    fn the_dsh_command_follows_the_environment() {
        let none = |_: &str| None::<String>;
        assert_eq!(
            resolve_dsh_command(none).unwrap(),
            vec!["dsh", "--profile", "acp"]
        );
        fn with(names: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
            move |name: &str| {
                names
                    .iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| value.to_string())
            }
        }
        // A custom wrapper must not silently receive the official flags.
        let wrapper = with(&[("BERRY_DSH_ACP_COMMAND", " /opt/dsh-w ")]);
        assert_eq!(resolve_dsh_command(wrapper).unwrap(), vec!["/opt/dsh-w"]);
        assert_eq!(
            resolve_dsh_command(with(&[
                ("BERRY_DSH_ACP_COMMAND", "/opt/old-server"),
                ("BERRY_DSH_ACP_CONFIG", "/tmp/old.yml"),
            ]))
            .unwrap(),
            vec!["/opt/old-server", "--config", "/tmp/old.yml"]
        );
        assert_eq!(
            resolve_dsh_command(with(&[("BERRY_DSH_ACP_CONFIG", "/tmp/overlay.yml")])).unwrap(),
            vec!["dsh", "--profile", "acp", "--patch", "/tmp/overlay.yml"]
        );
        // The arguments wholesale, whatever else is set.
        assert_eq!(
            resolve_dsh_command(with(&[
                (
                    "BERRY_DSH_ACP_ARGS_JSON",
                    r#"["--profile", "acp", "--patch", "a.yml"]"#
                ),
                ("BERRY_DSH_ACP_CONFIG", "/tmp/overlay.yml"),
            ]))
            .unwrap(),
            vec!["dsh", "--profile", "acp", "--patch", "a.yml"]
        );
        for wrongly in [r#"{"a": 1}"#, r#"["ok", 1]"#, "not json"] {
            let env =
                move |name: &str| (name == "BERRY_DSH_ACP_ARGS_JSON").then(|| wrongly.to_string());
            assert_eq!(
                resolve_dsh_command(env).unwrap_err(),
                "BERRY_DSH_ACP_ARGS_JSON must be a JSON array of strings"
            );
        }
        // Blank is not set.
        assert_eq!(
            resolve_dsh_command(with(&[("BERRY_DSH_ACP_COMMAND", "  ")])).unwrap(),
            vec!["dsh", "--profile", "acp"]
        );
    }

    #[test]
    fn supported_agents_include_base_and_flavors() {
        let agents = supported_agents();
        for base in BASE_AGENTS {
            assert!(agents.contains(base));
        }
        for flavor in FLAVORS {
            assert!(agents.contains(&flavor.key));
        }
    }
}
