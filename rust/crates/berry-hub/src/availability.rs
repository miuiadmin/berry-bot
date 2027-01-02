//! Whether the hub can route a prompt to a session right now, and when not,
//! why.
//!
//! A prompt reaches a session through the runner of the machine the session
//! belongs to. The runners connected at this moment are the whole truth here:
//! the `machines` table says when a runner was last seen, while
//! `state.runners` says which ones a prompt can actually be sent to.

use std::collections::HashMap;

use berry_protocol::{RunnerCapabilities, SessionAvailability, SessionDto};
use berry_store::SessionRow;

use crate::state::{AppState, RunnerHandle};

/// The session is archived.
pub const SESSION_ARCHIVED: &str = "session_archived";
/// The session belongs to no machine.
pub const NO_MACHINE: &str = "no_machine";
/// No runner is connected for the session's machine.
pub const MACHINE_OFFLINE: &str = "machine_offline";
/// The runner is connected but does not offer the session's agent.
pub const AGENT_UNSUPPORTED: &str = "agent_unsupported";

/// The agents a runner offered in the `agents` field of its capabilities;
/// `None` when it offered none.
pub fn advertised_agents(capabilities: Option<&RunnerCapabilities>) -> Option<Vec<String>> {
    capabilities.and_then(|capabilities| capabilities.agents.clone())
}

/// Whether a runner offered in its capabilities to answer `hub.local`
/// (`localReads`). `false` when it offered none.
pub fn advertised_local(capabilities: Option<&RunnerCapabilities>) -> bool {
    capabilities.is_some_and(|capabilities| capabilities.local_reads)
}

/// Whether a runner advertises mid-turn steering (`capabilities.steer`).
pub fn advertised_steer(capabilities: Option<&RunnerCapabilities>) -> bool {
    capabilities.is_some_and(|capabilities| capabilities.steer)
}

/// The agents whose adapter can steer (`capabilities.steeringAgents`), when
/// the runner said: trimmed, non-empty names. `None` for an older runner
/// (only DSH's steer endpoint ever worked).
pub fn advertised_steering_agents(
    capabilities: Option<&RunnerCapabilities>,
) -> Option<Vec<String>> {
    capabilities
        .and_then(|capabilities| capabilities.steering_agents.clone())
        .map(|agents| {
            agents
                .into_iter()
                .map(|agent| agent.trim().to_string())
                .filter(|agent| !agent.is_empty())
                .collect()
        })
}

/// Whether a runner sends an `accepted` receipt when it takes a prompt
/// (`capabilities.acceptedReceipt`). A runner that does not leaves the
/// prompt `dispatched` at once, as before (`sent` would never clear).
pub fn advertised_prompt_receipt(capabilities: Option<&RunnerCapabilities>) -> bool {
    capabilities.is_some_and(|capabilities| capabilities.accepted_receipt)
}

/// Whether a runner sends `runner.spool_drained` after replaying its offline
/// spool (`capabilities.spoolDrained`): the hub then settles the turns the
/// runner no longer runs at that signal instead of after a fixed delay.
pub fn advertised_spool_drained(capabilities: Option<&RunnerCapabilities>) -> bool {
    capabilities.is_some_and(|capabilities| capabilities.spool_drained)
}

/// Whether a runner takes the body of a model call the hub hands it
/// compressed (`capabilities.relayBodyZstd`): the hub then sends a large
/// one as zstd (`bodyZstdB64`) instead of megabytes of text.
pub fn advertised_relay_zstd(capabilities: Option<&RunnerCapabilities>) -> bool {
    capabilities.is_some_and(|capabilities| capabilities.relay_body_zstd)
}

/// Whether a runner opens a separate `/ws/v1/runner-relay` WebSocket
/// (`capabilities.separateRelayWs`, `2.2-W1-04`). An older runner omits the
/// field and keeps relay traffic on the control connection.
pub fn advertised_separate_relay_ws(capabilities: Option<&RunnerCapabilities>) -> bool {
    capabilities.is_some_and(|capabilities| capabilities.separate_relay_ws)
}

/// The hash of the build the runner said it is on, when it said.
pub fn advertised_build_sha256(capabilities: Option<&RunnerCapabilities>) -> Option<String> {
    capabilities
        .and_then(|capabilities| capabilities.build_sha256.clone())
        .filter(|sha| !sha.trim().is_empty())
}

/// The runners connected at the moment of the snapshot, by machine id.
#[derive(Clone, Default)]
pub struct MachineDirectory {
    runners: HashMap<String, RunnerHandle>,
}

impl MachineDirectory {
    /// Take a snapshot of the runners connected now.
    pub async fn snapshot(state: &AppState) -> Self {
        let guard = state.runners.read().await;
        Self {
            runners: guard.clone(),
        }
    }

    /// The availability of one session under this snapshot.
    pub fn availability(&self, session: &SessionRow) -> SessionAvailability {
        if session.status == "archived" {
            return SessionAvailability::unavailable(SESSION_ARCHIVED);
        }
        let Some(machine_id) = session
            .machine_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return SessionAvailability::unavailable(NO_MACHINE);
        };
        let Some(runner) = self.runners.get(machine_id) else {
            return SessionAvailability::unavailable(MACHINE_OFFLINE);
        };
        if !runner.supports_agent(session.agent.as_deref()) {
            return SessionAvailability::unavailable(AGENT_UNSUPPORTED);
        }
        SessionAvailability::ready()
    }

    /// Put the session's availability on its DTO.
    pub fn decorate(&self, dto: &mut SessionDto, session: &SessionRow) {
        dto.availability = Some(self.availability(session));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runner(agents: Option<&[&str]>) -> RunnerHandle {
        RunnerHandle {
            conn_id: 1,
            connected_at_ms: 0,
            tx: tokio::sync::mpsc::channel(1).0,
            relay_tx: tokio::sync::mpsc::channel(1).0,
            shutdown: std::sync::Arc::new(tokio::sync::Notify::new()),
            namespace: "default".to_string(),
            agents: agents.map(|offered| {
                offered
                    .iter()
                    .map(|agent| (*agent).to_string())
                    .collect::<Vec<_>>()
            }),
            keeps_turns: false,
            relays: false,
            gateway_routes: false,
            local: false,
            steers: false,
            awaits_prompt_receipt: false,
            max_concurrent_turns: None,
            host_health: None,
            relay_zstd: false,
            separate_relay_ws: false,
            build_sha256: None,
            steering_agents: None,
            slot: None,
            generation: None,
            role: "active".to_string(),
        }
    }

    fn directory(entries: &[(&str, Option<&[&str]>)]) -> MachineDirectory {
        MachineDirectory {
            runners: entries
                .iter()
                .map(|(id, agents)| ((*id).to_string(), runner(*agents)))
                .collect(),
        }
    }

    fn session(status: &str, machine: Option<&str>, agent: Option<&str>) -> SessionRow {
        SessionRow {
            id: "sess-1".to_string(),
            namespace: "default".to_string(),
            machine_id: machine.map(str::to_string),
            tag: None,
            agent: agent.map(str::to_string),
            model: None,
            cwd: None,
            status: status.to_string(),
            title: None,
            title_locked: false,
            pinned: false,
            pinned_at: None,
            permission_mode: None,
            interaction_mode: None,
            global_pinned: false,
            reasoning_effort: None,
            native_session_id: None,
            native_session_agent: None,
            metadata: None,
            epoch: 0,
            last_seq: 0,
            transcript_seq: 0,
            last_event_at: None,
            last_user_message_at: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    fn reason(status: &str, machine: Option<&str>, agent: Option<&str>) -> SessionAvailability {
        directory(&[("m1", Some(&["claude", "dsh"]))])
            .availability(&session(status, machine, agent))
    }

    #[test]
    fn a_session_is_ready_when_its_runner_is_connected_and_runs_its_agent() {
        assert!(reason("active", Some("m1"), Some("dsh")).is_ready());
        assert!(reason("active", Some("m1"), None).is_ready());
    }

    #[test]
    fn each_obstacle_is_named_in_turn() {
        // The first reason that applies wins.
        assert_eq!(
            reason("archived", None, None).reason.as_deref(),
            Some(SESSION_ARCHIVED)
        );
        assert_eq!(
            reason("active", None, None).reason.as_deref(),
            Some(NO_MACHINE)
        );
        assert_eq!(
            reason("active", Some("  "), Some("dsh")).reason.as_deref(),
            Some(NO_MACHINE)
        );
        assert_eq!(
            reason("active", Some("m2"), Some("dsh")).reason.as_deref(),
            Some(MACHINE_OFFLINE)
        );
        assert_eq!(
            reason("active", Some("m1"), Some("pi")).reason.as_deref(),
            Some(AGENT_UNSUPPORTED)
        );
    }

    #[test]
    fn a_runner_that_offered_no_agents_runs_any_of_them() {
        let offered_none = directory(&[("m1", None)]);
        assert!(
            offered_none
                .availability(&session("active", Some("m1"), Some("pi")))
                .is_ready()
        );
        // An empty list is a list: it offers nothing.
        let offered_empty = directory(&[("m1", Some(&[]))]);
        assert!(
            !offered_empty
                .availability(&session("active", Some("m1"), Some("dsh")))
                .is_ready()
        );
    }

    #[test]
    fn advertised_agents_reads_the_list_and_nothing_else() {
        let with = RunnerCapabilities {
            agents: Some(vec!["claude".to_string(), "dsh".to_string()]),
            terminal: true,
            ..Default::default()
        };
        assert_eq!(
            advertised_agents(Some(&with)),
            Some(vec!["claude".to_string(), "dsh".to_string()])
        );
        let other = RunnerCapabilities {
            terminal: true,
            ..Default::default()
        };
        assert_eq!(advertised_agents(Some(&other)), None);
        assert_eq!(advertised_agents(None), None);
        // A runner that did not say (`agents` absent) is not read as "none".
        assert_eq!(
            advertised_agents(Some(&RunnerCapabilities::default())),
            None
        );
    }

    #[test]
    fn separate_relay_ws_is_read_from_capabilities_and_defaults_off() {
        let separate = RunnerCapabilities {
            separate_relay_ws: true,
            ..Default::default()
        };
        assert!(advertised_separate_relay_ws(Some(&separate)));
        assert!(!advertised_separate_relay_ws(Some(
            &RunnerCapabilities::default()
        )));
        assert!(!advertised_separate_relay_ws(None));
    }
}
