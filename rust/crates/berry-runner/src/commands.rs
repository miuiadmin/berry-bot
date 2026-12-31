//! Hub command handling helpers (protocol §12 / B6h D-03, D-05, D-06).
//!
//! Three hub→runner commands introduced by B6h are handled here:
//!
//! - `hub.command.session_config` (`SessionConfigCommandParams`): record the
//!   per-session `permissionMode` / `interactionMode` in runner memory. The
//!   adapters spawn one child process per turn, so the mapping to the agent
//!   (ACP `session/set_mode`, Claude `--permission-mode`, Codex
//!   `thread/start` sandbox / `collaborationMode`, Codex native goal RPC)
//!   takes effect on the **next turn** — a command received while a turn is
//!   active is accepted and queued for the next turn.
//! - `hub.command.goal` (`GoalCommandParams`): track the session's goal state
//!   (objective / tokenBudget / status). The hub itself appends the canonical
//!   `goal.updated` / `goal.cleared` events on every dispatched command
//!   (§12.2), so the runner never emits duplicate canonical events; it only
//!   executes/tracks (and the Codex adapter replays the tracked goal through
//!   `thread/goal/set` on the next turn where the app-server supports it).
//! - `hub.command.plan_response` (`PlanResponseCommandParams`): record the
//!   approval decision. `approve` leaves plan mode (`permissionMode` /
//!   `interactionMode` `plan` → `default`) and the ws layer syncs that with
//!   a `session.mode.changed` event (§12.1); `reject` keeps plan mode and
//!   carries the feedback into the next prompt. The hub owns
//!   `plan.updated{status}` — the runner does not re-emit it.
//!
//! Any `hub.command.*` with invalid params is answered with a `rejected`
//! `runner.command.receipt` carrying an `RpcError` (see `ws.rs`).

use berry_protocol::{
    BerryEventPayload, GoalCommandParams, GoalStatus, PlanRecord, PlanResponseCommandParams,
    RpcError, SessionConfigCommandParams,
};
use serde_json::{Value, json};

/// `commands.command_id` length limit (mirrors hub L-10).
pub const MAX_COMMAND_ID_CHARS: usize = 128;
/// `sessionId` length limit (mirrors hub `MAX_SESSION_ID_CHARS`).
pub const MAX_SESSION_ID_CHARS: usize = 64;
/// Legacy `MAX_CODEX_GOAL_OBJECTIVE_CHARS`.
pub const MAX_GOAL_OBJECTIVE_CHARS: usize = 4000;
/// Maximum plan-approval feedback length (characters).
pub const MAX_PLAN_FEEDBACK_CHARS: usize = 4000;

/// Canonical permission/interaction mode vocabulary (legacy `shared/src/modes.ts`).
pub const PERMISSION_MODES: &[&str] = &[
    "default",
    "acceptEdits",
    "auto",
    "bypassPermissions",
    "plan",
    "ask",
    "debug",
    "autoReview",
    "read-only",
    "safe-yolo",
    "yolo",
    "request-review",
    "always-proceed",
];

/// Interaction modes use the same canonical vocabulary (§12.1).
pub const INTERACTION_MODES: &[&str] = PERMISSION_MODES;

/// Fallback permission-mode allowlist for unknown/missing flavors (Claude).
pub const DEFAULT_PERMISSION_MODES: &[&str] = &[
    "default",
    "acceptEdits",
    "auto",
    "bypassPermissions",
    "plan",
];

pub fn is_known_permission_mode(mode: &str) -> bool {
    PERMISSION_MODES.contains(&mode)
}

pub fn is_known_interaction_mode(mode: &str) -> bool {
    INTERACTION_MODES.contains(&mode)
}

/// Allowed permission modes for an agent/flavor key (ported from the legacy
/// `shared/src/flavors.ts` table; unknown flavors fall back to Claude's list).
pub fn permission_modes_for_flavor(flavor: &str) -> &'static [&'static str] {
    match flavor {
        "agy" => &["request-review", "acceptEdits", "plan", "always-proceed"],
        "claude" => DEFAULT_PERMISSION_MODES,
        "codex" => &["default", "read-only", "autoReview", "yolo"],
        "dsh" => &["default", "read-only", "safe-yolo", "yolo"],
        "copilot" => &["default", "read-only", "safe-yolo", "yolo"],
        "cursor" => &["default", "plan", "ask", "debug", "autoReview", "yolo"],
        "gemini" => &["default", "read-only", "safe-yolo", "yolo"],
        "grok" => &["default", "auto", "plan", "bypassPermissions"],
        "kimi" => &["default", "read-only", "safe-yolo", "yolo"],
        "opencode" => &["default", "plan", "yolo"],
        "pi" => &[],
        "hermes" => &["default", "safe-yolo", "yolo"],
        "berry" => &["default", "read-only", "safe-yolo", "yolo"],
        "zcode" => &["default", "read-only", "safe-yolo", "yolo"],
        _ => DEFAULT_PERMISSION_MODES,
    }
}

pub fn is_permission_mode_allowed_for_flavor(mode: &str, flavor: &str) -> bool {
    permission_modes_for_flavor(flavor).contains(&mode)
}

pub fn validate_command_id(command_id: &str) -> Result<(), RpcError> {
    let trimmed = command_id.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_COMMAND_ID_CHARS {
        return Err(RpcError::new(
            "invalid_params",
            format!("commandId must be 1-{MAX_COMMAND_ID_CHARS} characters"),
        ));
    }
    Ok(())
}

pub fn validate_session_id(session_id: &str) -> Result<(), RpcError> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_SESSION_ID_CHARS {
        return Err(RpcError::new(
            "invalid_params",
            format!("sessionId must be 1-{MAX_SESSION_ID_CHARS} characters"),
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// hub.command.session_config (D-03)
// ---------------------------------------------------------------------------

/// Per-session mode configuration remembered by the runner. Each axis is
/// optional: a command carrying only one axis leaves the other unchanged.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionConfigState {
    pub permission_mode: Option<String>,
    pub interaction_mode: Option<String>,
    /// Berry 2.1 (`RC-P2`): optional Codex turn/thread tuning parameters.
    pub service_tier: Option<String>,
    pub personality: Option<String>,
    pub developer_instructions: Option<String>,
}

impl SessionConfigState {
    pub fn is_empty(&self) -> bool {
        self.permission_mode.is_none()
            && self.interaction_mode.is_none()
            && self.service_tier.is_none()
            && self.personality.is_none()
            && self.developer_instructions.is_none()
    }
}

/// Validate `hub.command.session_config` params against the canonical
/// vocabulary and the runner adapter's flavor allowlist.
pub fn validate_session_config(
    params: &SessionConfigCommandParams,
    flavor: &str,
) -> Result<SessionConfigState, RpcError> {
    validate_session_id(&params.session_id)?;
    let permission_mode = match params.permission_mode.as_deref() {
        Some(raw) => {
            let mode = raw.trim();
            if mode.is_empty() || !is_known_permission_mode(mode) {
                return Err(RpcError::new(
                    "invalid_permission_mode",
                    format!("unknown permissionMode `{raw}`"),
                ));
            }
            if !is_permission_mode_allowed_for_flavor(mode, flavor) {
                return Err(RpcError::new(
                    "invalid_permission_mode",
                    format!("permissionMode `{mode}` is not supported for agent `{flavor}`"),
                ));
            }
            Some(mode.to_string())
        }
        None => None,
    };
    let interaction_mode = match params.interaction_mode.as_deref() {
        Some(raw) => {
            let mode = raw.trim();
            if mode.is_empty() || !is_known_interaction_mode(mode) {
                return Err(RpcError::new(
                    "invalid_interaction_mode",
                    format!("unknown interactionMode `{raw}`"),
                ));
            }
            Some(mode.to_string())
        }
        None => None,
    };
    if permission_mode.is_none() && interaction_mode.is_none() {
        return Err(RpcError::new(
            "invalid_params",
            "at least one of permissionMode or interactionMode is required",
        ));
    }
    Ok(SessionConfigState {
        permission_mode,
        interaction_mode,
        ..Default::default()
    })
}

/// The single effective mode axis for adapters with only one mode concept
/// (ACP `session/set_mode`, Claude `--permission-mode`).
///
/// `permissionMode` wins when both axes are set, except that a generic
/// `default` permission mode yields to a non-default `interactionMode`
/// (e.g. `permissionMode: "default"` + `interactionMode: "plan"` → `plan`).
pub fn effective_mode(config: &SessionConfigState) -> Option<(&str, &'static str)> {
    match (
        config.permission_mode.as_deref(),
        config.interaction_mode.as_deref(),
    ) {
        (Some(pm), Some(im)) if pm == "default" && im != "default" => Some((im, "interactionMode")),
        (Some(pm), _) => Some((pm, "permissionMode")),
        (None, Some(im)) if im != "default" => Some((im, "interactionMode")),
        _ => None,
    }
}

/// Human-readable warnings for mappings that are recorded but cannot be
/// applied to the runner's adapter. Empty when the adapter can consume every
/// configured axis (or will attempt a best-effort mapping on the next turn).
pub fn session_config_warnings(flavor: &str, config: &SessionConfigState) -> Vec<String> {
    let mut warnings = Vec::new();
    match flavor {
        "pi" => {
            if config.permission_mode.is_some() {
                warnings.push(
                    "pi adapter has no permission-mode surface; configuration recorded only"
                        .to_string(),
                );
            }
            if config.interaction_mode.is_some() {
                warnings.push(
                    "pi adapter has no interaction-mode surface; configuration recorded only"
                        .to_string(),
                );
            }
        }
        "claude" => {
            if let Err(reason) = claude_cli_permission_mode(
                config.permission_mode.as_deref(),
                config.interaction_mode.as_deref(),
            ) {
                warnings.push(reason);
            }
        }
        "codex" => {
            if let Some(mode) = config.permission_mode.as_deref()
                && codex_sandbox_for_permission_mode(mode).is_none()
            {
                warnings.push(format!(
                    "codex has no sandbox mapping for permissionMode `{mode}`; recorded only"
                ));
            }
            if let Some(mode) = config.interaction_mode.as_deref()
                && !matches!(mode, "default" | "plan")
            {
                warnings.push(format!(
                    "codex has no collaborationMode mapping for interactionMode `{mode}`; recorded only"
                ));
            }
        }
        _ => {}
    }
    warnings
}

/// Map a permission mode onto an ACP `modeId` for flavors whose agent mode
/// axis is named differently (legacy `zcodeRemoteLauncher.ts`,
/// `cursorModeConfig.ts`). Unknown flavors use the mode id verbatim.
pub fn acp_mode_id_for_flavor(flavor: Option<&str>, mode: &str) -> String {
    match flavor {
        Some("zcode") => match mode {
            "default" => "build",
            "read-only" => "plan",
            "safe-yolo" => "guarded",
            "yolo" => "yolo",
            other => other,
        }
        .to_string(),
        Some("cursor") => match mode {
            "plan" => "plan",
            "ask" => "ask",
            "debug" => "debug",
            "default" | "autoReview" | "yolo" => "agent",
            other => other,
        }
        .to_string(),
        _ => mode.to_string(),
    }
}

/// Read ACP `session/new` result `modes.availableModes[].id` (ACP spec
/// `SessionModeState`). `None` when the agent does not advertise modes.
pub fn acp_available_modes(session_new_result: &Value) -> Option<Vec<String>> {
    let modes = session_new_result
        .get("modes")
        .or_else(|| session_new_result.get("modesState"))?;
    let available = modes
        .get("availableModes")
        .or_else(|| modes.get("available_modes"))?
        .as_array()?;
    Some(
        available
            .iter()
            .filter_map(|entry| {
                entry.as_str().map(String::from).or_else(|| {
                    entry
                        .get("id")
                        .or_else(|| entry.get("modeId"))
                        .or_else(|| entry.get("mode_id"))
                        .and_then(Value::as_str)
                        .map(String::from)
                })
            })
            .collect(),
    )
}

/// Decide which ACP `modeId` to push through `session/set_mode` on the next
/// turn. `Ok(None)` = nothing configured; `Err(reason)` = the agent does not
/// offer the requested mode (logged as a warning, the turn still runs).
pub fn acp_mode_selection(
    flavor: Option<&str>,
    config: &SessionConfigState,
    session_new_result: &Value,
) -> Result<Option<String>, String> {
    let Some((mode, source)) = effective_mode(config) else {
        return Ok(None);
    };
    // dsh has no `session/set_mode` — it answers -32601 on every dsh turn.
    // Its permission mode is given to it when it is started
    // (`model_launch::dsh_permission_env`), and it is started for every turn,
    // so nothing is asked of it here.
    if flavor == Some("dsh") {
        return Ok(None);
    }
    let mode_id = acp_mode_id_for_flavor(flavor, mode);
    if let Some(available) = acp_available_modes(session_new_result)
        && !available.iter().any(|entry| entry == &mode_id)
    {
        return Err(format!(
            "{source} `{mode}` maps to mode `{mode_id}`, which the ACP agent does not offer (available: {available:?})"
        ));
    }
    Ok(Some(mode_id))
}

// ---------------------------------------------------------------------------
// hub.command.goal (D-04 / D-05)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GoalAction {
    Set,
    Show,
    Clear,
    Pause,
    Resume,
}

impl GoalAction {
    pub fn as_str(&self) -> &'static str {
        match self {
            GoalAction::Set => "set",
            GoalAction::Show => "show",
            GoalAction::Clear => "clear",
            GoalAction::Pause => "pause",
            GoalAction::Resume => "resume",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedGoalCommand {
    pub action: GoalAction,
    pub objective: Option<String>,
    pub token_budget: Option<i64>,
}

pub fn validate_goal_command(params: &GoalCommandParams) -> Result<ValidatedGoalCommand, RpcError> {
    validate_session_id(&params.session_id)?;
    let raw_command = params.command.trim().to_ascii_lowercase();
    let action = match raw_command.as_str() {
        "set" => GoalAction::Set,
        "show" => GoalAction::Show,
        "clear" => GoalAction::Clear,
        "pause" => GoalAction::Pause,
        "resume" => GoalAction::Resume,
        other => {
            return Err(RpcError::new(
                "invalid_params",
                format!(
                    "unknown goal command `{other}` (expected set, show, clear, pause, resume)"
                ),
            ));
        }
    };
    if let Some(budget) = params.token_budget
        && budget < 0
    {
        return Err(RpcError::new("invalid_params", "tokenBudget must be >= 0"));
    }
    let objective = params
        .objective
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if action == GoalAction::Set {
        let Some(objective) = objective.as_deref() else {
            return Err(RpcError::new(
                "invalid_params",
                "objective is required for set",
            ));
        };
        if objective.chars().count() > MAX_GOAL_OBJECTIVE_CHARS {
            return Err(RpcError::new(
                "invalid_params",
                format!("objective must be at most {MAX_GOAL_OBJECTIVE_CHARS} characters"),
            ));
        }
    }
    Ok(ValidatedGoalCommand {
        action,
        objective: if action == GoalAction::Set {
            objective
        } else {
            None
        },
        token_budget: if action == GoalAction::Set {
            params.token_budget
        } else {
            None
        },
    })
}

/// Locally tracked goal for one runner session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackedGoal {
    pub objective: String,
    pub token_budget: Option<i64>,
    pub status: GoalStatus,
    pub updated_at: i64,
}

// ---------------------------------------------------------------------------
// hub.command.plan_response (D-06)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanDecisionKind {
    Approve,
    Reject,
}

impl PlanDecisionKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            PlanDecisionKind::Approve => "approve",
            PlanDecisionKind::Reject => "reject",
        }
    }

    /// `PlanRecord.status` written by the hub for this decision.
    pub fn plan_status(&self) -> &'static str {
        match self {
            PlanDecisionKind::Approve => "approved",
            PlanDecisionKind::Reject => "rejected",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedPlanResponse {
    pub plan_id: String,
    pub decision: PlanDecisionKind,
    pub feedback: Option<String>,
}

pub fn validate_plan_response(
    params: &PlanResponseCommandParams,
) -> Result<ValidatedPlanResponse, RpcError> {
    validate_session_id(&params.session_id)?;
    let plan_id = params.plan_id.trim();
    if plan_id.is_empty() {
        return Err(RpcError::new("invalid_params", "planId must not be empty"));
    }
    let decision = match params.decision.trim().to_ascii_lowercase().as_str() {
        "approve" => PlanDecisionKind::Approve,
        "reject" => PlanDecisionKind::Reject,
        other => {
            return Err(RpcError::new(
                "invalid_params",
                format!("decision `{other}` must be approve or reject"),
            ));
        }
    };
    let feedback = params
        .feedback
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(feedback) = feedback.as_deref()
        && feedback.chars().count() > MAX_PLAN_FEEDBACK_CHARS
    {
        return Err(RpcError::new(
            "invalid_params",
            format!("feedback must be at most {MAX_PLAN_FEEDBACK_CHARS} characters"),
        ));
    }
    Ok(ValidatedPlanResponse {
        plan_id: plan_id.to_string(),
        decision,
        feedback,
    })
}

/// Last plan observed from an adapter event, used to reject stale plan
/// decisions locally (the hub already validates against its projection).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackedPlan {
    pub plan_id: String,
    pub kind: Option<String>,
    pub status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedPlanResponse {
    pub plan_id: String,
    pub decision: PlanDecisionKind,
    pub feedback: Option<String>,
    pub decided_at: i64,
}

/// Side effects of applying a plan response (relaxing plan mode on approve).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PlanApplyOutcome {
    pub permission_mode: Option<String>,
    pub interaction_mode: Option<String>,
}

impl PlanApplyOutcome {
    pub fn has_mode_change(&self) -> bool {
        self.permission_mode.is_some() || self.interaction_mode.is_some()
    }
}

// ---------------------------------------------------------------------------
// Per-session runtime state
// ---------------------------------------------------------------------------

/// Runner-side session state shared by the ws command handlers and turns.
#[derive(Debug, Default)]
pub struct SessionRuntimeState {
    pub config: SessionConfigState,
    /// H-12 runner-local model override (from `session_config` extension or
    /// persisted session state).
    pub model: Option<String>,
    /// H-12 runner-local reasoning effort override.
    pub reasoning_effort: Option<String>,
    /// How the agent reaches the session's model this turn, as the hub
    /// stated it with the last prompt (E-08), and the session's relay token.
    pub model_launch: Option<berry_protocol::ModelLaunchPlan>,
    pub relay: Option<berry_protocol::RelayGrant>,
    /// The bot this session is the home chat of, as the last prompt stated
    /// it (G-05): what gives the turn the bot's tools.
    pub bot: Option<berry_protocol::BotLaunch>,
    /// The session's own tools, as the last prompt stated them (B-07): what
    /// gives the turn `change_title`.
    pub tools: Option<berry_protocol::SessionTools>,
    /// The session's git worktree, as the last prompt stated it (RC-M7).
    pub worktree: Option<berry_protocol::WorktreeInfo>,
    pub goal: Option<TrackedGoal>,
    pub last_plan: Option<TrackedPlan>,
    pub last_plan_response: Option<RecordedPlanResponse>,
    /// Rejected-plan feedback carried into the next prompt once.
    pub pending_plan_feedback: Option<String>,
}

impl SessionRuntimeState {
    /// Merge one `session_config` update (absent axes stay unchanged).
    pub fn apply_config(&mut self, update: &SessionConfigState) {
        if update.permission_mode.is_some() {
            self.config.permission_mode = update.permission_mode.clone();
        }
        if update.interaction_mode.is_some() {
            self.config.interaction_mode = update.interaction_mode.clone();
        }
    }

    /// Merge model / reasoning effort overrides (absent values stay unchanged).
    pub fn apply_model_config(&mut self, model: Option<String>, reasoning_effort: Option<String>) {
        if model.is_some() {
            self.model = model;
        }
        if reasoning_effort.is_some() {
            self.reasoning_effort = reasoning_effort;
        }
    }

    /// A prompt's `PromptSession` is authoritative: a stated effort replaces
    /// the runner's remembered level, and an absent one returns to the agent's
    /// default (choosing Default in the picker must actually clear it). The
    /// model is only replaced when stated, preserving the runner's default.
    pub fn apply_prompt_model_config(
        &mut self,
        model: Option<String>,
        reasoning_effort: Option<String>,
    ) {
        if model.is_some() {
            self.model = model;
        }
        self.reasoning_effort = reasoning_effort;
    }

    /// Apply one validated goal command to the local state machine. Mirrors
    /// hub conflict rules: `set` conflicts with an active/paused goal,
    /// `pause` needs active, `resume` needs paused, `clear` needs a goal.
    pub fn apply_goal(&mut self, cmd: &ValidatedGoalCommand, now: i64) -> Result<(), RpcError> {
        match cmd.action {
            GoalAction::Set => {
                if matches!(
                    self.goal.as_ref().map(|goal| goal.status),
                    Some(GoalStatus::Active | GoalStatus::Paused)
                ) {
                    return Err(RpcError::new(
                        "goal_conflict",
                        "a goal is already active or paused; clear it before setting a new one",
                    ));
                }
                self.goal = Some(TrackedGoal {
                    objective: cmd.objective.clone().unwrap_or_default(),
                    token_budget: cmd.token_budget,
                    status: GoalStatus::Active,
                    updated_at: now,
                });
            }
            GoalAction::Show => {}
            GoalAction::Pause => {
                let Some(goal) = self.goal.as_mut() else {
                    return Err(RpcError::new("goal_not_found", "no current goal to pause"));
                };
                if goal.status != GoalStatus::Active {
                    return Err(RpcError::new(
                        "goal_conflict",
                        "only an active goal can be paused",
                    ));
                }
                goal.status = GoalStatus::Paused;
                goal.updated_at = now;
            }
            GoalAction::Resume => {
                let Some(goal) = self.goal.as_mut() else {
                    return Err(RpcError::new("goal_not_found", "no current goal to resume"));
                };
                if goal.status != GoalStatus::Paused {
                    return Err(RpcError::new(
                        "goal_conflict",
                        "only a paused goal can be resumed",
                    ));
                }
                goal.status = GoalStatus::Active;
                goal.updated_at = now;
            }
            GoalAction::Clear => {
                if self.goal.is_none() {
                    return Err(RpcError::new("goal_not_found", "no current goal to clear"));
                }
                self.goal = None;
            }
        }
        Ok(())
    }

    /// Apply one validated plan decision. Rejects decisions for a stale /
    /// non-proposed / resolved locally tracked plan; when no plan has been
    /// tracked yet (e.g. runner reconnected) the hub-validated decision is
    /// accepted.
    pub fn apply_plan_response(
        &mut self,
        response: &ValidatedPlanResponse,
        now: i64,
    ) -> Result<PlanApplyOutcome, RpcError> {
        if let Some(plan) = self.last_plan.as_ref() {
            if plan.plan_id != response.plan_id {
                return Err(RpcError::new(
                    "stale_plan",
                    format!(
                        "plan `{}` is not the current plan (`{}`)",
                        response.plan_id, plan.plan_id
                    ),
                ));
            }
            if let Some(kind) = plan.kind.as_deref()
                && kind != "proposed_plan"
            {
                return Err(RpcError::new(
                    "plan_not_proposed",
                    format!(
                        "plan `{}` is a `{kind}` plan, not a proposed plan",
                        response.plan_id
                    ),
                ));
            }
            if matches!(plan.status.as_deref(), Some("approved" | "rejected")) {
                return Err(RpcError::new(
                    "plan_resolved",
                    format!(
                        "plan `{}` was already {}",
                        response.plan_id,
                        plan.status.as_deref().unwrap_or("resolved")
                    ),
                ));
            }
        }
        if let Some(plan) = self.last_plan.as_mut() {
            plan.status = Some(response.decision.plan_status().to_string());
        }
        let mut outcome = PlanApplyOutcome::default();
        match response.decision {
            PlanDecisionKind::Approve => {
                if self.config.permission_mode.as_deref() == Some("plan") {
                    self.config.permission_mode = Some("default".to_string());
                    outcome.permission_mode = Some("default".to_string());
                }
                if self.config.interaction_mode.as_deref() == Some("plan") {
                    self.config.interaction_mode = Some("default".to_string());
                    outcome.interaction_mode = Some("default".to_string());
                }
            }
            PlanDecisionKind::Reject => {
                if let Some(feedback) = response.feedback.clone() {
                    self.pending_plan_feedback = Some(feedback);
                }
            }
        }
        self.last_plan_response = Some(RecordedPlanResponse {
            plan_id: response.plan_id.clone(),
            decision: response.decision,
            feedback: response.feedback.clone(),
            decided_at: now,
        });
        Ok(outcome)
    }

    /// Fold adapter events into the tracked state (provider goal / plan
    /// updates remain authoritative).
    pub fn observe_payload(&mut self, payload: &BerryEventPayload, now: i64) {
        match payload {
            BerryEventPayload::PlanUpdated { plan } => {
                self.last_plan = Some(TrackedPlan {
                    plan_id: plan.plan_id.clone(),
                    kind: plan.kind.clone(),
                    status: plan.status.clone(),
                });
            }
            BerryEventPayload::PlanRemoved { plan_id } => {
                if self
                    .last_plan
                    .as_ref()
                    .is_some_and(|plan| plan.plan_id == *plan_id)
                {
                    self.last_plan = None;
                }
            }
            BerryEventPayload::GoalUpdated { goal } => {
                self.goal = Some(TrackedGoal {
                    objective: goal.objective.clone(),
                    token_budget: goal.token_budget,
                    status: goal.status,
                    updated_at: goal.updated_at.unwrap_or(now),
                });
            }
            BerryEventPayload::GoalCleared { .. } => {
                self.goal = None;
            }
            _ => {}
        }
    }

    /// Record a projected plan directly (test/helper entry point mirroring
    /// `observe_payload` for `plan.updated`).
    pub fn observe_plan(&mut self, plan: &PlanRecord) {
        self.last_plan = Some(TrackedPlan {
            plan_id: plan.plan_id.clone(),
            kind: plan.kind.clone(),
            status: plan.status.clone(),
        });
    }
}

// ---------------------------------------------------------------------------
// Adapter mappings (best effort, applied on the next turn)
// ---------------------------------------------------------------------------

/// Claude CLI `--permission-mode` values supported by the adapter mapping.
pub const CLAUDE_CLI_PERMISSION_MODES: &[&str] =
    &["default", "acceptEdits", "plan", "bypassPermissions"];

/// Resolve the `--permission-mode` flag value for a Claude turn.
/// `Ok(Some(mode))` = pass `--permission-mode <mode>`; `Ok(None)` = leave the
/// CLI default; `Err(reason)` = configured mode has no CLI mapping (recorded
/// only; logged as a warning by the adapter).
pub fn claude_cli_permission_mode(
    permission_mode: Option<&str>,
    interaction_mode: Option<&str>,
) -> Result<Option<&'static str>, String> {
    let config = SessionConfigState {
        permission_mode: permission_mode.map(String::from),
        interaction_mode: interaction_mode.map(String::from),
        ..Default::default()
    };
    let Some((mode, source)) = effective_mode(&config) else {
        return Ok(None);
    };
    if !CLAUDE_CLI_PERMISSION_MODES.contains(&mode) {
        return Err(format!(
            "{source} `{mode}` has no claude --permission-mode mapping; recorded only (not applied to the CLI)"
        ));
    }
    CLAUDE_CLI_PERMISSION_MODES
        .iter()
        .copied()
        .find(|candidate| *candidate == mode)
        .map(Some)
        .ok_or_else(|| format!("{source} `{mode}` has no claude --permission-mode mapping"))
}

/// Codex sandbox mapping for one permission mode (legacy
/// `cli/src/codex/utils/permissionModeConfig.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CodexSandbox {
    /// `thread/start.sandbox` (`SandboxMode`).
    pub sandbox: &'static str,
    /// `turn/start.sandboxPolicy.type` (`SandboxPolicy`).
    pub sandbox_policy: &'static str,
}

pub fn codex_sandbox_for_permission_mode(mode: &str) -> Option<CodexSandbox> {
    match mode {
        "default" | "autoReview" => Some(CodexSandbox {
            sandbox: "workspace-write",
            sandbox_policy: "workspaceWrite",
        }),
        "read-only" => Some(CodexSandbox {
            sandbox: "read-only",
            sandbox_policy: "readOnly",
        }),
        "yolo" => Some(CodexSandbox {
            sandbox: "danger-full-access",
            sandbox_policy: "dangerFullAccess",
        }),
        _ => None,
    }
}

/// Who reviews approval requests for a Codex thread for a session permission
/// mode. The schema defaults eligible OpenAI sessions to `auto_review`, which
/// would bypass the user, so always name the reviewer explicitly: only the
/// `autoReview` mode routes to `auto_review`; every other mode asks the user.
pub fn codex_approvals_reviewer(permission_mode: Option<&str>) -> &'static str {
    match permission_mode {
        Some("autoReview") => "auto_review",
        _ => "user",
    }
}

/// Build Codex `thread/start` (and reuse for `thread/resume`) params.
///
/// With the runner's permission bridge in place, an explicit session
/// permission mode selects the native policy: `on-request` for the
/// interactive modes (approvals reach the hub through `permission.*`),
/// `never` for `yolo`/`bypassPermissions`/`read-only`. Without a session mode
/// the legacy MCP-elicitation-only granular policy is kept so unattended
/// sessions never block on an approval nobody asked for. `approvalsReviewer`
/// is always set so eligible OpenAI sessions do not silently default to
/// `auto_review`.
pub fn codex_thread_start_params(cwd: &str, permission_mode: Option<&str>) -> Value {
    let approval_policy = match permission_mode {
        Some("yolo")
        | Some("bypassPermissions")
        | Some("danger-full-access")
        | Some("read-only") => json!("never"),
        Some("default" | "acceptEdits" | "ask" | "plan" | "autoReview" | "safe-yolo") => {
            json!("on-request")
        }
        _ => json!({
            "granular": {
                "sandbox_approval": false,
                "rules": false,
                "skill_approval": false,
                "request_permissions": false,
                "mcp_elicitations": true,
            }
        }),
    };
    let mut params = json!({
        "cwd": cwd,
        "approvalPolicy": approval_policy,
        "approvalsReviewer": codex_approvals_reviewer(permission_mode),
    });
    if let Some(mode) = permission_mode
        && let Some(config) = codex_sandbox_for_permission_mode(mode)
    {
        params["sandbox"] = json!(config.sandbox);
    }
    params
}

/// Codex `turn/start.sandboxPolicy` for a configured permission mode.
pub fn codex_turn_sandbox_policy(permission_mode: &str) -> Option<Value> {
    codex_sandbox_for_permission_mode(permission_mode)
        .map(|config| json!({"type": config.sandbox_policy}))
}

/// Codex collaboration mode for an interaction mode (`default` / `plan`).
pub fn codex_collaboration_mode(
    interaction_mode: Option<&str>,
) -> Result<Option<&'static str>, String> {
    match interaction_mode {
        None | Some("default") => Ok(None),
        Some("plan") => Ok(Some("plan")),
        Some(other) => Err(format!(
            "interactionMode `{other}` has no codex collaborationMode mapping; recorded only"
        )),
    }
}

/// Build the Codex `turn/start.collaborationMode` object (requires the model
/// resolved by `thread/start`, mirroring the legacy `buildTurnStartParams`).
pub fn codex_collaboration_mode_params(mode: &str, model: &str) -> Value {
    codex_collaboration_mode_params_with_instructions(mode, model, None)
}

pub fn codex_collaboration_mode_params_with_instructions(
    mode: &str,
    model: &str,
    developer_instructions: Option<&str>,
) -> Value {
    json!({
        "mode": mode,
        "settings": {
            "model": model,
            "developer_instructions": developer_instructions,
        }
    })
}

/// Build `thread/goal/set` params for a tracked goal that is active or paused.
/// `None` when the goal cannot be represented natively (no objective or a
/// status other than active/paused).
pub fn codex_goal_set_params(thread_id: &str, goal: &TrackedGoal) -> Option<Value> {
    let objective = goal.objective.trim();
    if objective.is_empty() {
        return None;
    }
    let status = match goal.status {
        GoalStatus::Active => "active",
        GoalStatus::Paused => "paused",
        _ => return None,
    };
    let mut params = json!({
        "threadId": thread_id,
        "objective": objective,
        "status": status,
    });
    if let Some(budget) = goal.token_budget {
        params["tokenBudget"] = json!(budget);
    }
    Some(params)
}

/// Format the feedback carried into the next prompt after a rejected plan.
pub fn prompt_with_plan_feedback(prompt: &str, feedback: &str) -> String {
    format!(
        "{prompt}\n\n[The previous plan was rejected by the user. Feedback: {feedback}\nRevise the plan accordingly.]"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session_config(pm: Option<&str>, im: Option<&str>) -> SessionConfigCommandParams {
        SessionConfigCommandParams {
            command_id: "cmd-1".into(),
            session_id: "sess-1".into(),
            permission_mode: pm.map(String::from),
            interaction_mode: im.map(String::from),
            model: None,
            reasoning_effort: None,
        }
    }

    fn goal_params(
        command: &str,
        objective: Option<&str>,
        budget: Option<i64>,
    ) -> GoalCommandParams {
        GoalCommandParams {
            command_id: "cmd-1".into(),
            session_id: "sess-1".into(),
            command: command.into(),
            objective: objective.map(String::from),
            token_budget: budget,
        }
    }

    fn plan_params(
        plan_id: &str,
        decision: &str,
        feedback: Option<&str>,
    ) -> PlanResponseCommandParams {
        PlanResponseCommandParams {
            command_id: "cmd-1".into(),
            session_id: "sess-1".into(),
            plan_id: plan_id.into(),
            decision: decision.into(),
            feedback: feedback.map(String::from),
        }
    }

    #[test]
    fn vocabulary_and_flavors_match_hub() {
        assert!(is_known_permission_mode("default"));
        assert!(is_known_permission_mode("always-proceed"));
        assert!(!is_known_permission_mode("bogus"));
        assert!(is_known_interaction_mode("plan"));
        assert!(is_permission_mode_allowed_for_flavor("plan", "claude"));
        assert!(!is_permission_mode_allowed_for_flavor("yolo", "claude"));
        assert!(is_permission_mode_allowed_for_flavor("yolo", "codex"));
        assert!(is_permission_mode_allowed_for_flavor("ask", "cursor"));
        assert!(!is_permission_mode_allowed_for_flavor("default", "pi"));
        // Unknown flavors fall back to Claude's list.
        assert!(is_permission_mode_allowed_for_flavor(
            "bypassPermissions",
            "acp"
        ));
    }

    #[test]
    fn session_config_validation_accepts_valid_and_rejects_bad() {
        let flavor = "claude";
        let ok = validate_session_config(&session_config(Some("plan"), Some("default")), flavor)
            .expect("valid config");
        assert_eq!(ok.permission_mode.as_deref(), Some("plan"));
        assert_eq!(ok.interaction_mode.as_deref(), Some("default"));

        let err = validate_session_config(&session_config(Some("bogus"), None), flavor)
            .expect_err("unknown mode");
        assert_eq!(err.code, "invalid_permission_mode");

        let err = validate_session_config(&session_config(Some("yolo"), None), flavor)
            .expect_err("not allowed for claude");
        assert_eq!(err.code, "invalid_permission_mode");

        let err = validate_session_config(&session_config(None, Some("nope")), flavor)
            .expect_err("unknown interaction mode");
        assert_eq!(err.code, "invalid_interaction_mode");

        let err = validate_session_config(&session_config(None, None), flavor)
            .expect_err("at least one field");
        assert_eq!(err.code, "invalid_params");

        let mut bad_session = session_config(Some("plan"), None);
        bad_session.session_id = "  ".into();
        assert_eq!(
            validate_session_config(&bad_session, flavor)
                .expect_err("blank session")
                .code,
            "invalid_params"
        );

        // pi exposes no permission modes.
        assert_eq!(
            validate_session_config(&session_config(Some("default"), None), "pi")
                .expect_err("pi rejects permission modes")
                .code,
            "invalid_permission_mode"
        );
        // ...but interactionMode has no per-flavor allowlist.
        assert!(validate_session_config(&session_config(None, Some("default")), "pi").is_ok());
    }

    #[test]
    fn goal_validation_checks_command_objective_and_budget() {
        let ok = validate_goal_command(&goal_params("set", Some("ship it"), Some(100)))
            .expect("valid set");
        assert_eq!(ok.action, GoalAction::Set);
        assert_eq!(ok.objective.as_deref(), Some("ship it"));
        assert_eq!(ok.token_budget, Some(100));

        assert_eq!(
            validate_goal_command(&goal_params("SET", Some("x"), None))
                .expect("case-insensitive")
                .action,
            GoalAction::Set
        );
        assert_eq!(
            validate_goal_command(&goal_params("pause", None, None))
                .expect("pause")
                .action,
            GoalAction::Pause
        );
        assert_eq!(
            validate_goal_command(&goal_params("show", None, None))
                .expect("show")
                .action,
            GoalAction::Show
        );
        assert_eq!(
            validate_goal_command(&goal_params("dance", None, None))
                .expect_err("unknown command")
                .code,
            "invalid_params"
        );
        assert_eq!(
            validate_goal_command(&goal_params("set", Some("   "), None))
                .expect_err("empty objective")
                .code,
            "invalid_params"
        );
        assert_eq!(
            validate_goal_command(&goal_params("set", Some("x"), Some(-1)))
                .expect_err("negative budget")
                .code,
            "invalid_params"
        );
        let long = "x".repeat(MAX_GOAL_OBJECTIVE_CHARS + 1);
        assert_eq!(
            validate_goal_command(&goal_params("set", Some(&long), None))
                .expect_err("too long")
                .code,
            "invalid_params"
        );
    }

    #[test]
    fn plan_response_validation_checks_fields() {
        let ok = validate_plan_response(&plan_params("plan-1", "APPROVE", Some(" go ")))
            .expect("valid approve");
        assert_eq!(ok.decision, PlanDecisionKind::Approve);
        assert_eq!(ok.plan_id, "plan-1");
        assert_eq!(ok.feedback.as_deref(), Some("go"));
        assert_eq!(
            validate_plan_response(&plan_params("plan-1", "reject", Some("  ")))
                .expect("blank feedback is none")
                .feedback,
            None
        );
        assert_eq!(
            validate_plan_response(&plan_params("", "approve", None))
                .expect_err("empty plan id")
                .code,
            "invalid_params"
        );
        assert_eq!(
            validate_plan_response(&plan_params("plan-1", "maybe", None))
                .expect_err("bad decision")
                .code,
            "invalid_params"
        );
        let long = "f".repeat(MAX_PLAN_FEEDBACK_CHARS + 1);
        assert_eq!(
            validate_plan_response(&plan_params("plan-1", "reject", Some(&long)))
                .expect_err("too long")
                .code,
            "invalid_params"
        );
    }

    #[test]
    fn goal_state_machine_tracks_lifecycle_and_conflicts() {
        let mut state = SessionRuntimeState::default();
        assert_eq!(
            state
                .apply_goal(
                    &validate_goal_command(&goal_params("pause", None, None)).unwrap(),
                    1
                )
                .expect_err("pause without goal")
                .code,
            "goal_not_found"
        );
        state
            .apply_goal(
                &validate_goal_command(&goal_params("set", Some("ship"), Some(50))).unwrap(),
                1,
            )
            .expect("set");
        let goal = state.goal.as_ref().expect("goal tracked");
        assert_eq!(goal.status, GoalStatus::Active);
        assert_eq!(goal.token_budget, Some(50));
        assert_eq!(
            state
                .apply_goal(
                    &validate_goal_command(&goal_params("set", Some("again"), None)).unwrap(),
                    2
                )
                .expect_err("active conflict")
                .code,
            "goal_conflict"
        );
        state
            .apply_goal(
                &validate_goal_command(&goal_params("pause", None, None)).unwrap(),
                2,
            )
            .expect("pause");
        assert_eq!(state.goal.as_ref().unwrap().status, GoalStatus::Paused);
        assert_eq!(
            state
                .apply_goal(
                    &validate_goal_command(&goal_params("pause", None, None)).unwrap(),
                    3
                )
                .expect_err("already paused")
                .code,
            "goal_conflict"
        );
        state
            .apply_goal(
                &validate_goal_command(&goal_params("resume", None, None)).unwrap(),
                3,
            )
            .expect("resume");
        assert_eq!(state.goal.as_ref().unwrap().status, GoalStatus::Active);
        state
            .apply_goal(
                &validate_goal_command(&goal_params("clear", None, None)).unwrap(),
                4,
            )
            .expect("clear");
        assert!(state.goal.is_none());
        assert_eq!(
            state
                .apply_goal(
                    &validate_goal_command(&goal_params("clear", None, None)).unwrap(),
                    5
                )
                .expect_err("nothing to clear")
                .code,
            "goal_not_found"
        );
        // A completed goal does not conflict with a new set.
        state.goal = Some(TrackedGoal {
            objective: "old".into(),
            token_budget: None,
            status: GoalStatus::Complete,
            updated_at: 1,
        });
        state
            .apply_goal(
                &validate_goal_command(&goal_params("set", Some("new"), None)).unwrap(),
                6,
            )
            .expect("set after complete");
        assert_eq!(state.goal.as_ref().unwrap().objective, "new");
    }

    #[test]
    fn plan_response_checks_stale_and_switches_mode_on_approve() {
        let mut state = SessionRuntimeState::default();
        state.config.permission_mode = Some("plan".into());
        state.config.interaction_mode = Some("plan".into());
        state.observe_plan(&PlanRecord {
            plan_id: "plan-1".into(),
            kind: Some("proposed_plan".into()),
            status: None,
            ..Default::default()
        });
        assert_eq!(
            state
                .apply_plan_response(
                    &validate_plan_response(&plan_params("other", "approve", None)).unwrap(),
                    1
                )
                .expect_err("stale")
                .code,
            "stale_plan"
        );
        let outcome = state
            .apply_plan_response(
                &validate_plan_response(&plan_params("plan-1", "approve", None)).unwrap(),
                2,
            )
            .expect("approve");
        assert_eq!(outcome.permission_mode.as_deref(), Some("default"));
        assert_eq!(outcome.interaction_mode.as_deref(), Some("default"));
        assert_eq!(state.config.permission_mode.as_deref(), Some("default"));
        assert_eq!(
            state
                .apply_plan_response(
                    &validate_plan_response(&plan_params("plan-1", "approve", None)).unwrap(),
                    3
                )
                .expect_err("already resolved")
                .code,
            "plan_resolved"
        );

        let mut rejected = SessionRuntimeState::default();
        rejected.config.permission_mode = Some("plan".into());
        rejected.observe_plan(&PlanRecord {
            plan_id: "plan-2".into(),
            kind: Some("proposed_plan".into()),
            status: Some("proposed".into()),
            ..Default::default()
        });
        let outcome = rejected
            .apply_plan_response(
                &validate_plan_response(&plan_params("plan-2", "reject", Some("add tests")))
                    .unwrap(),
                4,
            )
            .expect("reject");
        assert!(!outcome.has_mode_change());
        assert_eq!(rejected.config.permission_mode.as_deref(), Some("plan"));
        assert_eq!(rejected.pending_plan_feedback.as_deref(), Some("add tests"));

        // Non-proposed plans are rejected locally as well.
        let mut todo = SessionRuntimeState::default();
        todo.observe_plan(&PlanRecord {
            plan_id: "plan-3".into(),
            kind: Some("todo_list".into()),
            ..Default::default()
        });
        assert_eq!(
            todo.apply_plan_response(
                &validate_plan_response(&plan_params("plan-3", "approve", None)).unwrap(),
                5
            )
            .expect_err("not proposed")
            .code,
            "plan_not_proposed"
        );
    }

    #[test]
    fn plan_feedback_prompt_is_framed() {
        let text = prompt_with_plan_feedback("continue", "shorten step 2");
        assert!(text.starts_with("continue"));
        assert!(text.contains("shorten step 2"));
    }

    #[test]
    fn claude_mode_mapping_is_best_effort() {
        assert_eq!(
            claude_cli_permission_mode(Some("acceptEdits"), None),
            Ok(Some("acceptEdits"))
        );
        assert_eq!(
            claude_cli_permission_mode(Some("plan"), None),
            Ok(Some("plan"))
        );
        assert_eq!(
            claude_cli_permission_mode(Some("default"), Some("plan")),
            Ok(Some("plan"))
        );
        assert_eq!(
            claude_cli_permission_mode(None, Some("plan")),
            Ok(Some("plan"))
        );
        assert_eq!(
            claude_cli_permission_mode(Some("default"), None),
            Ok(Some("default"))
        );
        assert!(claude_cli_permission_mode(Some("auto"), None).is_err());
        assert!(claude_cli_permission_mode(Some("yolo"), None).is_err());
        assert!(claude_cli_permission_mode(None, Some("ask")).is_err());
    }

    #[test]
    fn codex_mode_and_goal_mappings() {
        let params = codex_thread_start_params("/tmp/w", Some("yolo"));
        assert_eq!(params["sandbox"], "danger-full-access");
        assert_eq!(params["approvalPolicy"], "never");
        let interactive = codex_thread_start_params("/tmp/w", Some("default"));
        assert_eq!(interactive["approvalPolicy"], "on-request");
        assert_eq!(interactive["approvalsReviewer"], "user");
        let read_only = codex_thread_start_params("/tmp/w", Some("read-only"));
        assert_eq!(read_only["sandbox"], "read-only");
        assert_eq!(read_only["approvalPolicy"], "never");
        assert_eq!(read_only["approvalsReviewer"], "user");
        assert_eq!(
            codex_thread_start_params("/tmp/w", Some("autoReview"))["approvalsReviewer"],
            "auto_review"
        );
        assert_eq!(
            codex_thread_start_params("/tmp/w", Some("autoReview"))["approvalPolicy"],
            "on-request"
        );
        assert_eq!(
            codex_thread_start_params("/tmp/w", Some("default"))["sandbox"],
            "workspace-write"
        );
        let unspecified = codex_thread_start_params("/tmp/w", None);
        assert!(unspecified.get("sandbox").is_none());
        assert_eq!(unspecified["approvalsReviewer"], "user");
        assert!(unspecified["approvalPolicy"]["granular"]["mcp_elicitations"] == true);
        assert_eq!(
            codex_turn_sandbox_policy("yolo"),
            Some(json!({"type": "dangerFullAccess"}))
        );
        assert_eq!(
            codex_turn_sandbox_policy("read-only"),
            Some(json!({"type": "readOnly"}))
        );
        assert_eq!(
            codex_turn_sandbox_policy("autoReview"),
            Some(json!({"type": "workspaceWrite"}))
        );
        assert_eq!(codex_turn_sandbox_policy("bogus"), None);
        assert_eq!(codex_collaboration_mode(Some("plan")), Ok(Some("plan")));
        assert_eq!(codex_collaboration_mode(Some("default")), Ok(None));
        assert_eq!(codex_collaboration_mode(None), Ok(None));
        assert!(codex_collaboration_mode(Some("ask")).is_err());
        let collab = codex_collaboration_mode_params("plan", "mock-model");
        assert_eq!(collab["mode"], "plan");
        assert_eq!(collab["settings"]["model"], "mock-model");

        let goal = TrackedGoal {
            objective: "ship it".into(),
            token_budget: Some(250),
            status: GoalStatus::Active,
            updated_at: 0,
        };
        let set = codex_goal_set_params("thread-1", &goal).expect("goal params");
        assert_eq!(set["threadId"], "thread-1");
        assert_eq!(set["objective"], "ship it");
        assert_eq!(set["status"], "active");
        assert_eq!(set["tokenBudget"], 250);
        let paused = TrackedGoal {
            status: GoalStatus::Paused,
            ..goal.clone()
        };
        assert_eq!(
            codex_goal_set_params("t", &paused).unwrap()["status"],
            "paused"
        );
        let complete = TrackedGoal {
            status: GoalStatus::Complete,
            ..goal.clone()
        };
        assert!(codex_goal_set_params("t", &complete).is_none());
        let empty = TrackedGoal {
            objective: "  ".into(),
            ..goal
        };
        assert!(codex_goal_set_params("t", &empty).is_none());
    }

    #[test]
    fn dsh_is_not_asked_for_a_mode_over_the_connection() {
        // dsh answers `session/set_mode` with -32601 (seen on every dsh turn,
        // 2026-12-28). Its permission mode is given to it when it is started,
        // and it is started for every turn.
        let config = SessionConfigState {
            permission_mode: Some("yolo".into()),
            interaction_mode: None,
            ..Default::default()
        };
        assert_eq!(
            acp_mode_selection(Some("dsh"), &config, &json!({})),
            Ok(None)
        );
    }

    #[test]
    fn acp_mode_selection_maps_flavors_and_honors_available_modes() {
        let config = SessionConfigState {
            permission_mode: Some("plan".into()),
            interaction_mode: None,
            ..Default::default()
        };
        assert_eq!(
            acp_mode_selection(None, &config, &json!({})),
            Ok(Some("plan".into()))
        );
        assert_eq!(
            acp_mode_selection(Some("acp"), &config, &json!({})),
            Ok(Some("plan".into()))
        );
        // Flavor-specific mode axes.
        let default_cfg = SessionConfigState {
            permission_mode: Some("default".into()),
            interaction_mode: None,
            ..Default::default()
        };
        assert_eq!(
            acp_mode_selection(Some("cursor"), &default_cfg, &json!({})),
            Ok(Some("agent".into()))
        );
        assert_eq!(
            acp_mode_selection(Some("zcode"), &default_cfg, &json!({})),
            Ok(Some("build".into()))
        );
        let poll = SessionConfigState {
            permission_mode: Some("read-only".into()),
            interaction_mode: None,
            ..Default::default()
        };
        assert_eq!(
            acp_mode_selection(Some("zcode"), &poll, &json!({})),
            Ok(Some("plan".into()))
        );
        // session/new modes constraint.
        let with_modes = json!({
            "sessionId": "s",
            "modes": {
                "currentModeId": "default",
                "availableModes": [
                    {"id": "default", "name": "Default"},
                    {"id": "plan", "name": "Plan"}
                ]
            }
        });
        assert_eq!(
            acp_mode_selection(Some("cursor"), &config, &with_modes),
            Ok(Some("plan".into()))
        );
        let not_offered = json!({
            "modes": {"availableModes": [{"id": "default"}]}
        });
        assert!(acp_mode_selection(None, &config, &not_offered).is_err());
        // interactionMode only maps when no permissionMode (or permission default).
        let interaction = SessionConfigState {
            permission_mode: None,
            interaction_mode: Some("plan".into()),
            ..Default::default()
        };
        assert_eq!(
            acp_mode_selection(None, &interaction, &json!({})),
            Ok(Some("plan".into()))
        );
        let permission_wins = SessionConfigState {
            permission_mode: Some("acceptEdits".into()),
            interaction_mode: Some("plan".into()),
            ..Default::default()
        };
        assert_eq!(
            acp_mode_selection(None, &permission_wins, &json!({})),
            Ok(Some("acceptEdits".into()))
        );
        assert_eq!(
            acp_mode_selection(None, &SessionConfigState::default(), &json!({})),
            Ok(None)
        );
    }

    #[test]
    fn session_config_warnings_name_unmappable_axes() {
        let cfg = SessionConfigState {
            permission_mode: Some("default".into()),
            interaction_mode: Some("ask".into()),
            ..Default::default()
        };
        assert!(!session_config_warnings("pi", &cfg).is_empty());
        assert!(!session_config_warnings("claude", &cfg).is_empty());
        assert!(!session_config_warnings("codex", &cfg).is_empty());
        assert!(session_config_warnings("acp", &cfg).is_empty());
    }
}
