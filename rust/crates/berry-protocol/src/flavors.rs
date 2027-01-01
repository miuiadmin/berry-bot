//! Declarative agent-flavor capability registry (Berry 2.1 `2.1-W1-06` / `PR-P2`).
//!
//! The single source of truth for what each agent flavor can do (G6): what
//! `GET /api/v1/sessions/{id}/agent-profile` reports, what the runner's launch
//! recipes are keyed by, and what clients draw pickers and gates from. Pure
//! data, zero I/O (architecture constitution A1).
//!
//! Ported from the legacy `shared/src/flavors.ts` trait table; the frozen
//! fixture `rust/docs/parity/fixtures/legacy-flavors.json` pins the parity
//! (see [`tests`]). The runner's `flavors.rs` holds only the launch recipes
//! (commands/env); its keys must match [`FLAVORS`] here.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Version of the `AgentProfile` / `AgentDirectory` contract (legacy 1).
pub const AGENT_PROFILE_CONTRACT: u32 = 1;

/// Capability hints for presenting existing controls, never grants or
/// client-supplied policy (legacy `AgentCapabilities`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentCapabilities {
    #[serde(default)]
    pub model_change: bool,
    #[serde(default)]
    pub effort: bool,
    #[serde(default)]
    pub reasoning_effort: bool,
    #[serde(default)]
    pub combined_effort: bool,
    #[serde(default)]
    pub steer: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_steer: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_modes: Option<Vec<String>>,
}

/// One session's runtime capability profile (`GET /api/v1/sessions/{id}/agent-profile`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentProfile {
    pub contract: u32,
    pub flavor: String,
    pub capabilities: AgentCapabilities,
    pub session_id: String,
}

/// Where a flavor's model / effort / variant picker asks (legacy
/// `AgentDirectoryScope`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum AgentDirectoryScope {
    Session,
    Machine,
}

/// Which picker a flavor directory fills (legacy `AgentDirectorySection`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum AgentDirectorySection {
    Models,
    Efforts,
    Variants,
}

/// One row of a flavor directory (legacy `AgentDirectory.items[]`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentFlavorDirectoryItem {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default)]
    pub extra: serde_json::Map<String, Value>,
}

/// A flavor's runtime model/effort/variant directory (legacy `AgentDirectory`
/// shape; distinct from [`crate::AgentDirectoryResponse`], which lists a
/// filesystem directory).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentFlavorDirectory {
    pub contract: u32,
    pub scope: AgentDirectoryScope,
    pub id: String,
    pub flavor: String,
    pub section: AgentDirectorySection,
    pub capabilities: AgentCapabilities,
    pub success: bool,
    pub has_items: bool,
    #[serde(default)]
    pub items: Vec<AgentFlavorDirectoryItem>,
    #[serde(default)]
    pub meta: serde_json::Map<String, Value>,
}

/// A session gate on steering (legacy `supportsSession` predicates). Legacy
/// stream-json Cursor sessions and non-ACP agy sessions cannot steer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum SteeringGate {
    /// Every session of the flavor can steer.
    Always,
    /// agy: only sessions whose metadata says `agyProtocol == "acp"`.
    AgyAcp,
    /// cursor: only Cursor ACP sessions (`cursorSessionProtocol != "stream-json"`
    /// and either a protocol is recorded or no native session id yet).
    CursorAcp,
}

/// One flavor's static capabilities and launch-independent traits.
#[derive(Debug, Clone, Copy)]
pub struct FlavorSpec {
    /// Flavor id stored on a session (`sessions.agent`, metadata `flavor`).
    pub key: &'static str,
    pub label: &'static str,
    pub creatable: bool,
    pub model_change: bool,
    pub effort: bool,
    pub reasoning_effort: bool,
    pub effort_with_model_change: bool,
    pub steer: bool,
    /// `steeringActive` or `thinking` (what counts as an active steering turn).
    pub steering_active_turn_state: Option<&'static str>,
    pub steering_gate: SteeringGate,
    pub permission_modes: &'static [&'static str],
    /// `decision`, `allowTools` or `generic`.
    pub permission_reply_style: &'static str,
    /// `effort` or `modelReasoningEffort`; `None` when the flavor has no effort axis.
    pub effort_wire_field: Option<&'static str>,
    /// `shared`, `separate`, `managed` or `yolo-toggle`.
    pub permission_create_form_mode_source: &'static str,
    pub yolo_permission_mode: Option<&'static str>,
}

impl FlavorSpec {
    /// Whether the `model-change` capability is offered (legacy `supportsModelChange`).
    pub fn supports_model_change(&self) -> bool {
        self.model_change
    }
    /// Whether the `effort-change` capability is offered
    /// (legacy `supportsEffort`: effort wire field is `effort`).
    pub fn supports_effort(&self) -> bool {
        self.effort
    }
    /// Legacy `usesModelReasoningEffort`.
    pub fn uses_model_reasoning_effort(&self) -> bool {
        self.reasoning_effort
    }
    /// Legacy `usesEffortWithModelChange`.
    pub fn uses_effort_with_model_change(&self) -> bool {
        self.effort_with_model_change
    }
    /// Legacy `hasActiveSteeringTurn`: is the running turn steerable?
    pub fn active_steering_turn(&self, thinking: bool, steering_active: bool) -> bool {
        match self.steering_active_turn_state {
            Some("thinking") => thinking,
            Some(_) => steering_active,
            None => false,
        }
    }
}

/// The declarative flavor table, in the legacy `AGENT_FLAVORS` order.
pub const FLAVORS: &[FlavorSpec] = &[
    FlavorSpec {
        key: "agy",
        label: "Antigravity",
        creatable: true,
        model_change: true,
        effort: true,
        reasoning_effort: false,
        effort_with_model_change: true,
        steer: true,
        steering_active_turn_state: Some("steeringActive"),
        steering_gate: SteeringGate::AgyAcp,
        permission_modes: &["request-review", "acceptEdits", "plan", "always-proceed"],
        permission_reply_style: "generic",
        effort_wire_field: Some("effort"),
        permission_create_form_mode_source: "shared",
        yolo_permission_mode: Some("always-proceed"),
    },
    FlavorSpec {
        key: "berry",
        label: "Berry Agent",
        creatable: true,
        model_change: false,
        effort: false,
        reasoning_effort: false,
        effort_with_model_change: false,
        steer: false,
        steering_active_turn_state: None,
        steering_gate: SteeringGate::Always,
        permission_modes: &["default", "read-only", "safe-yolo", "yolo"],
        permission_reply_style: "generic",
        effort_wire_field: None,
        permission_create_form_mode_source: "yolo-toggle",
        yolo_permission_mode: Some("yolo"),
    },
    FlavorSpec {
        key: "claude",
        label: "Claude",
        creatable: true,
        model_change: true,
        effort: true,
        reasoning_effort: false,
        effort_with_model_change: true,
        steer: true,
        steering_active_turn_state: Some("steeringActive"),
        steering_gate: SteeringGate::Always,
        permission_modes: &[
            "default",
            "acceptEdits",
            "auto",
            "bypassPermissions",
            "plan",
        ],
        permission_reply_style: "allowTools",
        effort_wire_field: Some("effort"),
        permission_create_form_mode_source: "shared",
        yolo_permission_mode: Some("bypassPermissions"),
    },
    FlavorSpec {
        key: "codex",
        label: "Codex",
        creatable: true,
        model_change: true,
        effort: false,
        reasoning_effort: true,
        effort_with_model_change: false,
        steer: true,
        steering_active_turn_state: Some("steeringActive"),
        steering_gate: SteeringGate::Always,
        permission_modes: &["default", "read-only", "autoReview", "yolo"],
        permission_reply_style: "decision",
        effort_wire_field: Some("modelReasoningEffort"),
        permission_create_form_mode_source: "shared",
        yolo_permission_mode: Some("yolo"),
    },
    FlavorSpec {
        key: "dsh",
        label: "DeepSeek Harness",
        creatable: true,
        model_change: true,
        effort: false,
        reasoning_effort: true,
        effort_with_model_change: false,
        steer: false,
        steering_active_turn_state: None,
        steering_gate: SteeringGate::Always,
        permission_modes: &["default", "read-only", "safe-yolo", "yolo"],
        permission_reply_style: "generic",
        effort_wire_field: Some("modelReasoningEffort"),
        permission_create_form_mode_source: "shared",
        yolo_permission_mode: Some("yolo"),
    },
    FlavorSpec {
        key: "copilot",
        label: "Copilot",
        creatable: true,
        model_change: true,
        effort: true,
        reasoning_effort: false,
        effort_with_model_change: false,
        steer: false,
        steering_active_turn_state: None,
        steering_gate: SteeringGate::Always,
        permission_modes: &["default", "read-only", "safe-yolo", "yolo"],
        permission_reply_style: "decision",
        effort_wire_field: Some("effort"),
        permission_create_form_mode_source: "shared",
        yolo_permission_mode: Some("yolo"),
    },
    FlavorSpec {
        key: "cursor",
        label: "Cursor",
        creatable: true,
        model_change: true,
        effort: false,
        reasoning_effort: false,
        effort_with_model_change: false,
        steer: true,
        steering_active_turn_state: Some("steeringActive"),
        steering_gate: SteeringGate::CursorAcp,
        permission_modes: &["default", "plan", "ask", "debug", "autoReview", "yolo"],
        permission_reply_style: "decision",
        effort_wire_field: None,
        permission_create_form_mode_source: "shared",
        yolo_permission_mode: Some("yolo"),
    },
    FlavorSpec {
        key: "gemini",
        label: "Gemini",
        creatable: false,
        model_change: true,
        effort: false,
        reasoning_effort: false,
        effort_with_model_change: false,
        steer: false,
        steering_active_turn_state: None,
        steering_gate: SteeringGate::Always,
        permission_modes: &["default", "read-only", "safe-yolo", "yolo"],
        permission_reply_style: "decision",
        effort_wire_field: None,
        permission_create_form_mode_source: "shared",
        yolo_permission_mode: Some("yolo"),
    },
    FlavorSpec {
        key: "grok",
        label: "Grok Build",
        creatable: true,
        model_change: true,
        effort: true,
        reasoning_effort: false,
        effort_with_model_change: false,
        steer: false,
        steering_active_turn_state: None,
        steering_gate: SteeringGate::Always,
        permission_modes: &["default", "auto", "plan", "bypassPermissions"],
        permission_reply_style: "decision",
        effort_wire_field: Some("effort"),
        permission_create_form_mode_source: "separate",
        yolo_permission_mode: Some("bypassPermissions"),
    },
    FlavorSpec {
        key: "hermes",
        label: "Hermes",
        creatable: true,
        model_change: true,
        effort: false,
        reasoning_effort: true,
        effort_with_model_change: false,
        steer: false,
        steering_active_turn_state: None,
        steering_gate: SteeringGate::Always,
        permission_modes: &["default", "safe-yolo", "yolo"],
        permission_reply_style: "generic",
        effort_wire_field: Some("modelReasoningEffort"),
        permission_create_form_mode_source: "shared",
        yolo_permission_mode: Some("yolo"),
    },
    FlavorSpec {
        key: "kimi",
        label: "Kimi",
        creatable: true,
        model_change: true,
        effort: true,
        reasoning_effort: false,
        effort_with_model_change: false,
        steer: false,
        steering_active_turn_state: None,
        steering_gate: SteeringGate::Always,
        permission_modes: &["default", "read-only", "safe-yolo", "yolo"],
        permission_reply_style: "decision",
        effort_wire_field: Some("effort"),
        permission_create_form_mode_source: "shared",
        yolo_permission_mode: Some("yolo"),
    },
    FlavorSpec {
        key: "opencode",
        label: "OpenCode",
        creatable: true,
        model_change: true,
        effort: false,
        reasoning_effort: true,
        effort_with_model_change: false,
        steer: true,
        steering_active_turn_state: Some("steeringActive"),
        steering_gate: SteeringGate::Always,
        permission_modes: &["default", "plan", "yolo"],
        permission_reply_style: "decision",
        effort_wire_field: Some("modelReasoningEffort"),
        permission_create_form_mode_source: "shared",
        yolo_permission_mode: Some("yolo"),
    },
    FlavorSpec {
        key: "pi",
        label: "Pi",
        creatable: true,
        model_change: true,
        effort: true,
        reasoning_effort: false,
        effort_with_model_change: false,
        steer: true,
        steering_active_turn_state: Some("thinking"),
        steering_gate: SteeringGate::Always,
        permission_modes: &[],
        permission_reply_style: "generic",
        effort_wire_field: Some("effort"),
        permission_create_form_mode_source: "managed",
        yolo_permission_mode: None,
    },
    FlavorSpec {
        key: "zcode",
        label: "ZCode",
        creatable: true,
        model_change: true,
        effort: false,
        reasoning_effort: false,
        effort_with_model_change: false,
        steer: false,
        steering_active_turn_state: None,
        steering_gate: SteeringGate::Always,
        permission_modes: &["default", "read-only", "safe-yolo", "yolo"],
        permission_reply_style: "generic",
        effort_wire_field: None,
        permission_create_form_mode_source: "shared",
        yolo_permission_mode: Some("yolo"),
    },
];

/// All flavors in table order.
pub fn flavor_specs() -> &'static [FlavorSpec] {
    FLAVORS
}

/// Look up a flavor by exact key; `None` for an unknown flavor.
pub fn flavor_spec(key: &str) -> Option<&'static FlavorSpec> {
    FLAVORS.iter().find(|spec| spec.key == key)
}

/// Whether a session of `spec`'s flavor passes its metadata steering gate
/// (agy: `agyProtocol == "acp"`; cursor: not a legacy stream-json session;
/// every other flavor: always). Runtime steering support (the adapter the
/// runner actually has) is a separate fact — the runner states it in
/// `RunnerCapabilities.steeringAgents` / `RunnerHandle::can_steer_for`.
pub fn session_steering_allowed(spec: &FlavorSpec, metadata: Option<&Value>) -> bool {
    match spec.steering_gate {
        SteeringGate::Always => true,
        SteeringGate::AgyAcp => {
            metadata
                .and_then(|m| m.get("agyProtocol"))
                .and_then(Value::as_str)
                == Some("acp")
        }
        SteeringGate::CursorAcp => {
            let protocol = metadata
                .and_then(|m| m.get("cursorSessionProtocol"))
                .and_then(Value::as_str);
            let has_native_id = metadata
                .and_then(|m| m.get("cursorSessionId"))
                .and_then(Value::as_str)
                .is_some_and(|id| !id.is_empty());
            protocol != Some("stream-json") && (protocol.is_some() || !has_native_id)
        }
    }
}

/// Whether a session of `spec`'s flavor can steer by the static (legacy)
/// capability table, given its metadata (`isSteeringSupportedForSession`
/// without the runtime adapter fact).
pub fn steering_supported_for_session(spec: &FlavorSpec, metadata: Option<&Value>) -> bool {
    spec.steer && session_steering_allowed(spec, metadata)
}

/// The flavor for a session: its `agent` column, else `metadata.flavor`,
/// else Claude (the legacy default). One rule for agent-profile, steering
/// and other per-session flavor lookups.
pub fn session_agent_flavor(agent: Option<&str>, metadata: Option<&Value>) -> String {
    agent
        .map(str::trim)
        .filter(|flavor| !flavor.is_empty())
        .map(str::to_string)
        .or_else(|| {
            metadata
                .and_then(|meta| meta.get("flavor"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| "claude".to_string())
}

/// The flavor's capability hints for a session, mirroring the legacy hub's
/// `describeAgent` (`agentDirectory.ts`):
/// - `active`: the session's runner can run it right now;
/// - `remote`: the hub controls the session (always true for Rust-hub
///   sessions; legacy `controlledByUser` sessions no longer exist);
/// - `active_turn`: an agent-owned turn is running (so `activeSteer` says
///   whether steering it right now can work);
/// - `metadata`: session metadata (for the agy/cursor steering gates);
/// - `runtime_steer`: the runner's adapter for this flavor can steer
///   (`RunnerHandle::can_steer_for`) — capability is truthful, not static.
pub fn describe_agent_capabilities(
    spec: &FlavorSpec,
    active: bool,
    remote: bool,
    active_turn: bool,
    metadata: Option<&Value>,
    runtime_steer: bool,
) -> AgentCapabilities {
    let model_change = active && spec.supports_model_change();
    let steer = active && remote && runtime_steer && session_steering_allowed(spec, metadata);
    let effort = active && spec.supports_effort() && (remote || spec.key != "grok");
    let reasoning_effort = active && remote && spec.uses_model_reasoning_effort();
    let combined_effort = model_change && spec.uses_effort_with_model_change();
    AgentCapabilities {
        model_change,
        effort,
        reasoning_effort,
        combined_effort,
        steer,
        active: Some(active),
        remote: Some(remote),
        active_steer: Some(
            steer && active_turn && spec.active_steering_turn(active_turn, active_turn),
        ),
        label: Some(spec.label.to_string()),
        permission_modes: Some(
            spec.permission_modes
                .iter()
                .map(|mode| (*mode).to_string())
                .collect(),
        ),
    }
}

/// The flavor's capability hints without a session (legacy `describeAgent(flavor)`):
/// `active = true`, `remote = true`, no session fields.
pub fn describe_agent(spec: &FlavorSpec) -> AgentCapabilities {
    describe_agent_capabilities(spec, true, true, false, None, spec.steer)
}

/// Build a session's [`AgentProfile`] from its flavor spec and session facts.
pub fn agent_profile(
    spec: &FlavorSpec,
    session_id: &str,
    active: bool,
    active_turn: bool,
    metadata: Option<&Value>,
    runtime_steer: bool,
) -> AgentProfile {
    let mut capabilities =
        describe_agent_capabilities(spec, active, true, active_turn, metadata, runtime_steer);
    // `activeSteer` is only meaningful with a session (legacy describes it
    // only when a session is given).
    capabilities.active = Some(active);
    capabilities.remote = Some(true);
    AgentProfile {
        contract: AGENT_PROFILE_CONTRACT,
        flavor: spec.key.to_string(),
        capabilities,
        session_id: session_id.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEGACY_FIXTURE: &str = include_str!("../../../docs/parity/fixtures/legacy-flavors.json");

    #[test]
    fn table_matches_the_frozen_legacy_fixture() {
        let fixture: Value = serde_json::from_str(LEGACY_FIXTURE).expect("fixture parses");
        let order: Vec<&str> = fixture["order"]
            .as_array()
            .expect("order array")
            .iter()
            .map(|v| v.as_str().expect("flavor key"))
            .collect();
        let ours: Vec<&str> = FLAVORS.iter().map(|spec| spec.key).collect();
        assert_eq!(ours, order, "flavor order matches AGENT_FLAVORS");
        for spec in FLAVORS {
            let row = &fixture["flavors"][spec.key];
            assert!(!row.is_null(), "fixture has {}", spec.key);
            assert_eq!(
                spec.label,
                row["label"].as_str().unwrap(),
                "{} label",
                spec.key
            );
            assert_eq!(
                spec.creatable,
                row["creatable"].as_bool().unwrap(),
                "{} creatable",
                spec.key
            );
            assert_eq!(
                spec.permission_reply_style,
                row["permissionReplyStyle"].as_str().unwrap(),
                "{} reply style",
                spec.key
            );
            let modes: Vec<&str> = row["permissionModes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap())
                .collect();
            assert_eq!(
                spec.permission_modes,
                modes.as_slice(),
                "{} permission modes",
                spec.key
            );
            assert_eq!(
                spec.permission_create_form_mode_source,
                row["permissionCreateFormModeSource"].as_str().unwrap(),
                "{} create form mode source",
                spec.key
            );
            assert_eq!(
                spec.yolo_permission_mode,
                row["yoloPermissionMode"].as_str(),
                "{} yolo permission mode",
                spec.key
            );
            let caps: Vec<&str> = row["capabilities"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap())
                .collect();
            assert_eq!(
                caps.contains(&"model-change"),
                spec.model_change,
                "{} model-change",
                spec.key
            );
            assert_eq!(
                caps.contains(&"effort-change"),
                spec.effort,
                "{} effort-change",
                spec.key
            );
            let steering = &row["steering"];
            assert_eq!(!steering.is_null(), spec.steer, "{} steer", spec.key);
            if let Some(active_state) = spec.steering_active_turn_state {
                assert_eq!(
                    active_state,
                    steering["activeTurnState"].as_str().unwrap(),
                    "{} steering active state",
                    spec.key
                );
            }
            assert_eq!(
                spec.steering_gate != SteeringGate::Always,
                steering["supportsSessionGate"].as_bool().unwrap_or(false),
                "{} steering session gate",
                spec.key
            );
            let effort = &row["effort"];
            if effort.is_null() {
                assert_eq!(
                    spec.effort_wire_field, None,
                    "{} effort wire field",
                    spec.key
                );
                assert!(!spec.reasoning_effort, "{} reasoning effort", spec.key);
                assert!(
                    !spec.effort_with_model_change,
                    "{} with model change",
                    spec.key
                );
            } else {
                assert_eq!(
                    spec.effort_wire_field,
                    effort["wireField"].as_str(),
                    "{} effort wire field",
                    spec.key
                );
                assert_eq!(
                    spec.reasoning_effort,
                    effort["wireField"] == "modelReasoningEffort",
                    "{} reasoning effort",
                    spec.key
                );
                assert_eq!(
                    spec.effort_with_model_change,
                    effort["withModelChange"].as_bool().unwrap(),
                    "{} with model change",
                    spec.key
                );
            }
        }
    }

    #[test]
    fn berry_has_no_model_change_or_steer_and_claude_combines_effort() {
        let berry = flavor_spec("berry").unwrap();
        let caps = describe_agent(berry);
        assert!(!caps.model_change);
        assert!(!caps.effort);
        assert!(!caps.steer);
        assert_eq!(caps.permission_modes.as_deref().map(|m| m.len()), Some(4));

        let claude = flavor_spec("claude").unwrap();
        let caps = describe_agent(claude);
        assert!(caps.model_change && caps.effort && caps.combined_effort && caps.steer);
        assert!(!caps.reasoning_effort);

        let codex = flavor_spec("codex").unwrap();
        let caps = describe_agent(codex);
        assert!(
            caps.model_change && !caps.effort && caps.reasoning_effort && !caps.combined_effort
        );
    }

    #[test]
    fn inactive_sessions_offer_no_model_or_steer_control() {
        let claude = flavor_spec("claude").unwrap();
        let caps = describe_agent_capabilities(claude, false, true, false, None, true);
        assert!(!caps.model_change && !caps.effort && !caps.steer);
        assert_eq!(caps.active, Some(false));
    }

    #[test]
    fn steering_gates_follow_session_metadata() {
        let agy = flavor_spec("agy").unwrap();
        assert!(!steering_supported_for_session(agy, None));
        assert!(steering_supported_for_session(
            agy,
            Some(&serde_json::json!({"agyProtocol": "acp"}))
        ));
        assert!(!steering_supported_for_session(
            agy,
            Some(&serde_json::json!({"agyProtocol": "stream-json"}))
        ));

        let cursor = flavor_spec("cursor").unwrap();
        assert!(steering_supported_for_session(cursor, None));
        assert!(!steering_supported_for_session(
            cursor,
            Some(
                &serde_json::json!({"cursorSessionId": "s1", "cursorSessionProtocol": "stream-json"})
            )
        ));
        assert!(steering_supported_for_session(
            cursor,
            Some(&serde_json::json!({"cursorSessionId": "s1", "cursorSessionProtocol": "acp"}))
        ));
        assert!(!steering_supported_for_session(
            cursor,
            Some(&serde_json::json!({"cursorSessionId": "s1"}))
        ));
    }

    #[test]
    fn profile_serializes_in_the_legacy_wire_shape() {
        let claude = flavor_spec("claude").unwrap();
        let profile = agent_profile(claude, "s1", true, true, None, true);
        let json = serde_json::to_value(&profile).unwrap();
        assert_eq!(json["contract"], 1);
        assert_eq!(json["flavor"], "claude");
        assert_eq!(json["sessionId"], "s1");
        assert_eq!(json["capabilities"]["modelChange"], true);
        assert_eq!(json["capabilities"]["activeSteer"], true);

        // Unknown/legacy wire values for a directory reply decode cleanly (G8).
        let directory: AgentFlavorDirectory = serde_json::from_value(serde_json::json!({
            "contract": 1, "scope": "session", "id": "s1", "flavor": "claude",
            "section": "models", "capabilities": {"modelChange": true, "effort": true,
            "reasoningEffort": false, "combinedEffort": true, "steer": true},
            "success": true, "hasItems": true, "items": [{"id": "m1"}], "meta": {}
        }))
        .unwrap();
        assert!(directory.has_items);
        assert_eq!(directory.items[0].id, "m1");
    }
}
