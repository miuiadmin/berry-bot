//! Which agents this runner serves, and the adapter for each.
//!
//! One runner process serves a machine, and a machine often has several
//! agents on it; which one runs a session is the session's own `agent`. The
//! registry answers that for a session from what this machine has:
//!
//! * an agent named by an explicit spec is always served, with that spec —
//!   the runner's own (`--agent` / `BERRY_AGENT_SPEC`) and every
//!   `BERRY_AGENT_SPEC_<AGENT>` override (`BERRY_AGENT_SPEC_DSH="dsh"`), so
//!   one process can be told how to launch several agents;
//! * the built-in CLIs (`claude`, `codex`, `pi`) are served when their
//!   executable is on the machine;
//! * a declarative flavor (`dsh`, `cursor`, …) is served only when a spec
//!   names it: its default command being installed says nothing about
//!   whether a launch with defaults works.
//!
//! Adapters are built on first use and kept for the life of the connection;
//! they hold no per-session state (every turn carries its own context).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use crate::adapter::{AgentAdapter, adapters_from_spec_with_permissions, agent_of_spec};
use crate::config::PermissionMode;
use crate::doctor::find_executable;
use crate::flavors::supported_agents;

/// Agents served whenever their executable is on the machine.
pub const BUILT_INS: &[&str] = &["claude", "codex", "pi"];
/// The agent a session without one runs on, when no spec names another.
pub const FALLBACK_AGENT: &str = "claude";
/// Per-agent spec override: `BERRY_AGENT_SPEC_<AGENT>`, uppercased.
pub const SPEC_ENV_PREFIX: &str = "BERRY_AGENT_SPEC_";

/// One agent this runner can run, and how it is launched when told so.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServedAgent {
    pub agent: String,
    /// The spec that names how to launch it; `None` for a built-in default.
    pub spec: Option<String>,
}

pub struct AgentRegistry {
    served: Vec<ServedAgent>,
    default_agent: String,
    permissions: PermissionMode,
    adapters: Mutex<HashMap<String, Arc<dyn AgentAdapter>>>,
}

impl std::fmt::Debug for AgentRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentRegistry")
            .field("served", &self.served)
            .field("default_agent", &self.default_agent)
            .finish()
    }
}

impl AgentRegistry {
    /// Resolve what this machine serves from `agent_spec`, the
    /// `BERRY_AGENT_SPEC_<AGENT>` overrides and the executables on it. Every
    /// explicit spec is checked by building its adapter, so one that cannot
    /// run fails here, at startup, with the agent it was meant for.
    pub fn build(
        agent_spec: &str,
        extra_specs: &[(String, String)],
        permissions: PermissionMode,
    ) -> Result<Self, String> {
        Self::build_with(agent_spec, permissions, extra_specs, find_executable)
    }

    /// [`Self::build`] over given overrides and executable lookup, so the
    /// resolution can be tested without the environment.
    pub(crate) fn build_with(
        agent_spec: &str,
        permissions: PermissionMode,
        extra_specs: &[(String, String)],
        find: impl Fn(&str) -> Option<PathBuf>,
    ) -> Result<Self, String> {
        let mut explicit: Vec<(String, String)> = Vec::new();
        if !agent_spec.trim().is_empty() {
            let agent = agent_of_spec(agent_spec)
                .ok_or_else(|| format!("unknown agent spec: {}", agent_spec.trim()))?;
            explicit.push((agent.to_string(), agent_spec.trim().to_string()));
        }
        for (agent, spec) in extra_specs {
            if explicit.iter().any(|(name, _)| name == agent) {
                continue;
            }
            if agent_of_spec(spec) != Some(agent.as_str()) {
                return Err(format!(
                    "{SPEC_ENV_PREFIX}{} must name a `{agent}` spec, not `{spec}`",
                    agent.to_uppercase()
                ));
            }
            explicit.push((agent.clone(), spec.trim().to_string()));
        }

        let mut adapters: HashMap<String, Arc<dyn AgentAdapter>> = HashMap::new();
        for (agent, spec) in &explicit {
            let adapter = adapters_from_spec_with_permissions(spec, permissions)
                .map_err(|err| format!("agent `{agent}` (`{spec}`): {err}"))?;
            adapters.insert(agent.clone(), Arc::from(adapter));
        }

        // `supported_agents()` fixes the order: the built-in adapters, then
        // the flavors; anything a spec named beyond those follows.
        let mut served: Vec<ServedAgent> = Vec::new();
        for name in supported_agents() {
            let spec = explicit
                .iter()
                .find(|(agent, _)| agent == name)
                .map(|(_, spec)| spec.clone());
            if spec.is_none() && !(BUILT_INS.contains(&name) && find(name).is_some()) {
                continue;
            }
            served.push(ServedAgent {
                agent: name.to_string(),
                spec,
            });
        }
        for (agent, spec) in &explicit {
            if !served.iter().any(|served| served.agent == *agent) {
                served.push(ServedAgent {
                    agent: agent.clone(),
                    spec: Some(spec.clone()),
                });
            }
        }

        let default_agent = explicit
            .first()
            .map(|(agent, _)| agent.clone())
            .unwrap_or_else(|| FALLBACK_AGENT.to_string());
        Ok(Self {
            served,
            default_agent,
            permissions,
            adapters: Mutex::new(adapters),
        })
    }

    /// The served agents whose adapter can put a prompt into a running turn
    /// (`hub.steer`): Claude stream-json stdin injection, Codex `turn/steer`,
    /// Pi `steer`, and DSH's ACP steer endpoint. Adapters without an
    /// implementation are never listed.
    pub fn steering_agents(&self) -> Vec<String> {
        const STEERING: &[&str] = &["claude", "codex", "dsh", "pi"];
        self.offered()
            .into_iter()
            .filter(|agent| STEERING.contains(&agent.as_str()))
            .collect()
    }

    /// The agents offered to the hub, in a stable order.
    pub fn offered(&self) -> Vec<String> {
        self.served
            .iter()
            .map(|served| served.agent.clone())
            .collect()
    }

    /// The agent a session that names none runs on.
    pub fn default_agent(&self) -> &str {
        &self.default_agent
    }

    /// The agent a session runs on: its own when it names one, the default
    /// otherwise. A named agent this runner does not serve is an error that
    /// says what is served.
    pub fn agent_for(&self, session_agent: Option<&str>) -> Result<String, String> {
        let named = session_agent
            .map(str::trim)
            .filter(|agent| !agent.is_empty())
            .map(str::to_string);
        let agent = named.unwrap_or_else(|| self.default_agent.clone());
        if self.served.iter().any(|served| served.agent == agent) {
            Ok(agent)
        } else {
            Err(format!(
                "agent `{agent}` is not served by this runner (served: {})",
                self.offered().join(", ")
            ))
        }
    }

    /// Sessions any adapter still keeps background work for, with no turn on
    /// them: what the runner names in its hello so the hub does not tombstone
    /// those tasks on a reconnect.
    pub fn background_sessions(&self) -> Vec<String> {
        let adapters: Vec<Arc<dyn AgentAdapter>> = self
            .adapters
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .values()
            .cloned()
            .collect();
        let mut sessions: Vec<String> = adapters
            .iter()
            .flat_map(|adapter| adapter.background_sessions())
            .collect();
        sessions.sort();
        sessions.dedup();
        sessions
    }

    /// The adapter for an agent this runner serves, built on first use.
    pub fn adapter(&self, agent: &str) -> Result<Arc<dyn AgentAdapter>, String> {
        let mut adapters = self.adapters.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(adapter) = adapters.get(agent) {
            return Ok(adapter.clone());
        }
        let served = self
            .served
            .iter()
            .find(|served| served.agent == agent)
            .ok_or_else(|| {
                format!(
                    "agent `{agent}` is not served by this runner (served: {})",
                    self.offered().join(", ")
                )
            })?;
        let spec = served.spec.clone().unwrap_or_else(|| served.agent.clone());
        let adapter = adapters_from_spec_with_permissions(&spec, self.permissions)
            .map_err(|err| format!("agent `{agent}` (`{spec}`): {err}"))?;
        let adapter: Arc<dyn AgentAdapter> = Arc::from(adapter);
        adapters.insert(agent.to_string(), adapter.clone());
        Ok(adapter)
    }
}

/// The `BERRY_AGENT_SPEC_<AGENT>` overrides set in `env`, as `(agent,
/// spec)` pairs, in [`supported_agents`]'s order.
pub fn env_specs_in(env: &dyn Fn(&str) -> Option<String>) -> Vec<(String, String)> {
    let mut specs = Vec::new();
    for agent in supported_agents() {
        let name = format!("{SPEC_ENV_PREFIX}{}", agent.to_uppercase());
        if let Some(value) = env(&name).filter(|value| !value.trim().is_empty()) {
            specs.push((agent.to_string(), value));
        }
    }
    specs
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Lookups(Vec<&'static str>);

    impl Lookups {
        fn find(&self) -> impl Fn(&str) -> Option<PathBuf> + '_ {
            move |name| {
                self.0
                    .contains(&name)
                    .then(|| PathBuf::from("/bin").join(name))
            }
        }
    }

    fn specs(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(agent, spec)| (agent.to_string(), spec.to_string()))
            .collect()
    }

    #[test]
    fn only_adapters_that_implement_steering_are_listed() {
        let installed = Lookups(vec!["claude", "codex", "pi"]);
        let registry = AgentRegistry::build_with(
            "claude",
            PermissionMode::Defer,
            &specs(&[("dsh", "dsh --profile acp")]),
            installed.find(),
        )
        .unwrap();
        let steering = registry.steering_agents();
        for engine in ["claude", "codex", "dsh", "pi"] {
            assert!(
                steering.contains(&engine.to_string()),
                "{engine} steers natively: {steering:?}"
            );
        }
        assert!(
            !steering.contains(&"mock".to_string()),
            "the generic ACP adapter has no steer endpoint: {steering:?}"
        );
        let nothing = Lookups(vec![]);
        let mock_only = AgentRegistry::build_with(
            "mock:/bin/mock-agent",
            PermissionMode::Defer,
            &[],
            nothing.find(),
        )
        .unwrap();
        assert!(mock_only.steering_agents().is_empty());
    }

    #[test]
    fn explicit_specs_alone_are_served_when_nothing_else_is_installed() {
        let nothing = Lookups(vec![]);
        let registry = AgentRegistry::build_with(
            "mock:/bin/mock-agent",
            PermissionMode::Defer,
            &[],
            nothing.find(),
        )
        .unwrap();
        assert_eq!(registry.offered(), vec!["mock"]);
        assert_eq!(registry.default_agent(), "mock");
        assert_eq!(
            registry.adapter("mock").unwrap().name(),
            "acp",
            "a `mock:` spec is an ACP adapter; `mock` is the name the hub knows it under"
        );
        let err = registry.agent_for(Some("claude")).unwrap_err();
        assert!(
            err.contains("`claude` is not served") && err.contains("served: mock"),
            "{err}"
        );
        // A session that names no agent runs on the spec's agent.
        assert_eq!(registry.agent_for(None).unwrap(), "mock");
        assert_eq!(registry.agent_for(Some("  ")).unwrap(), "mock");
    }

    #[test]
    fn installed_clis_are_served_and_flavors_only_when_named() {
        let installed = Lookups(vec!["claude", "pi", "dsh"]);
        let registry = AgentRegistry::build_with(
            "claude",
            PermissionMode::Defer,
            &specs(&[("dsh", "dsh --profile acp")]),
            installed.find(),
        )
        .unwrap();
        assert_eq!(
            registry.offered(),
            vec!["claude", "pi", "dsh"],
            "codex is not installed; dsh is installed but only a spec makes it served"
        );
        assert_eq!(registry.default_agent(), "claude");
        assert_eq!(registry.adapter("pi").unwrap().name(), "pi");
        assert_eq!(registry.adapter("dsh").unwrap().name(), "dsh");
        let err = registry
            .adapter("codex")
            .err()
            .expect("codex is not served");
        assert!(err.contains("`codex` is not served"), "{err}");
    }

    #[test]
    fn a_spec_that_cannot_run_fails_the_build_naming_its_agent() {
        let nothing = Lookups(vec![]);
        let err = AgentRegistry::build_with("pi:", PermissionMode::Defer, &[], nothing.find())
            .unwrap_err();
        assert!(
            err.contains("agent `pi` (`pi:`): pi spec is missing a command"),
            "{err}"
        );

        let err = AgentRegistry::build_with(
            "claude",
            PermissionMode::Defer,
            &specs(&[("dsh", "cursor")]),
            nothing.find(),
        )
        .unwrap_err();
        assert!(
            err.contains("BERRY_AGENT_SPEC_DSH must name a `dsh` spec"),
            "{err}"
        );

        for bogus in ["nonsense", "dsh:"] {
            let err = AgentRegistry::build_with(bogus, PermissionMode::Defer, &[], nothing.find())
                .unwrap_err();
            assert!(
                err.contains(&format!("unknown agent spec: {bogus}")),
                "{err}"
            );
        }
    }

    #[test]
    fn the_runner_spec_wins_over_an_override_of_the_same_agent() {
        let nothing = Lookups(vec![]);
        let registry = AgentRegistry::build_with(
            "codex:/bin/one",
            PermissionMode::Defer,
            &specs(&[("codex", "codex:/bin/two"), ("pi", "pi:/bin/pi")]),
            nothing.find(),
        )
        .unwrap();
        assert_eq!(registry.offered(), vec!["codex", "pi"]);
        assert_eq!(
            registry.served[0].spec.as_deref(),
            Some("codex:/bin/one"),
            "the override for the runner spec's own agent is not applied twice"
        );
    }
}
