//! Goal-axis event projection (D-04 / D-05).
//!
//! Every provider's goal state is normalized into the single
//! [`GoalRecord`] model:
//!
//! - **Claude** (`active_goal` / `goal_status` stream-json frames): the
//!   snapshot carries `condition`, `last_reason`, `set_at` (seconds) and
//!   `tokens_at_start`. `tokens_at_start` is explicitly **not** real usage and
//!   is never written to `tokens_used` (the legacy TS mapping did; the unified
//!   record only accepts real usage). Claude snapshots are `synthesized` /
//!   `weak`.
//! - **Codex** (`thread/goal/updated` / `thread/goal/cleared` app-server
//!   notifications): provider-native, `strong`.
//! - **DSH** (`create_goal` / `get_goal` / `update_goal` ACP tool results,
//!   parsed with the legacy `goalTools.ts` envelope rules): `tool_result` /
//!   `weak`. `phase` is accepted as a `status` alias.
//! - **ACP dialects** (`goal_update` / `goal_updated` / `goal` session
//!   updates): provider-native, `strong`.
//!
//! `goal_status{met:true}` is an immediate completion: the runner emits
//! `goal.updated{status: complete}` first and then `goal.cleared
//! {reason: "goal_met"}` so consumers that treat completion as terminal and
//! consumers that keep the last completed goal both observe it.

use berry_protocol::{BerryEventPayload, GoalRecord, GoalStatus};
use serde_json::Value;

use crate::adapter::AdapterEvent;

/// A parsed goal snapshot (normalized field names, raw status string).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GoalSnapshot {
    pub objective: String,
    /// Raw status string (`active` / `paused` / `blocked` / `complete` / ...).
    pub status: String,
    pub thread_id: Option<String>,
    pub token_budget: Option<i64>,
    pub tokens_used: Option<i64>,
    pub time_used_seconds: Option<i64>,
    pub iterations: Option<i64>,
    pub last_reason: Option<String>,
    pub checks: Option<i64>,
    pub last_check: Option<Value>,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
}

/// Parsed goal tool result (legacy `GoalResult`).
#[derive(Debug, Clone, PartialEq)]
pub enum GoalToolResult {
    Goal(Box<GoalSnapshot>),
    Empty,
}

fn finite_nonneg_i64(value: &Value) -> Option<i64> {
    if value.is_null() {
        return None;
    }
    let n = if let Some(i) = value.as_i64() {
        i
    } else {
        let f = value.as_f64()?;
        if !f.is_finite() {
            return None;
        }
        f as i64
    };
    if n < 0 { None } else { Some(n) }
}

fn read_number(map: &serde_json::Map<String, Value>, camel: &str, snake: &str) -> Option<i64> {
    // Explicit camelCase null wins over a snake_case value (legacy parity).
    if let Some(value) = map.get(camel) {
        return finite_nonneg_i64(value);
    }
    map.get(snake).and_then(finite_nonneg_i64)
}

fn read_optional_string(map: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| map.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

/// Parse a DSH/Codex-style goal snapshot object.
pub fn parse_goal_snapshot(value: &Value) -> Option<GoalSnapshot> {
    let map = value.as_object()?;
    let objective = map
        .get("objective")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())?
        .to_string();
    let status =
        read_optional_string(map, &["status"]).or_else(|| read_optional_string(map, &["phase"]))?;

    let mut snapshot = GoalSnapshot {
        objective,
        status,
        ..Default::default()
    };
    snapshot.thread_id = read_optional_string(map, &["threadId", "thread_id"]);
    // Real usage only: camel `tokensUsed`, snake `tokens_used`. Legacy
    // `tokens_at_start` / `tokensAtStart` are intentionally ignored.
    if let Some(value) = map.get("tokenBudget") {
        if value.is_null() {
            snapshot.token_budget = None;
        } else {
            snapshot.token_budget = finite_nonneg_i64(value);
        }
    } else if let Some(value) = map.get("token_budget") {
        snapshot.token_budget = finite_nonneg_i64(value);
    } else {
        // DSH round budget fallback (design: tokenBudget ⇐ maxGoalRounds).
        snapshot.token_budget = read_number(map, "maxGoalRounds", "max_goal_rounds");
    }
    snapshot.tokens_used = read_number(map, "tokensUsed", "tokens_used");
    snapshot.time_used_seconds = read_number(map, "timeUsedSeconds", "time_used_seconds");
    snapshot.iterations = read_number(map, "iterations", "iterations")
        .or_else(|| read_number(map, "roundsStarted", "rounds_started"));
    snapshot.last_reason = read_optional_string(map, &["lastReason", "last_reason"]);
    snapshot.checks = read_number(map, "checks", "checks");
    if let Some(last_check) = map.get("lastCheck").or_else(|| map.get("last_check"))
        && !last_check.is_null()
    {
        snapshot.last_check = Some(last_check.clone());
    }
    snapshot.created_at = read_number(map, "createdAt", "created_at");
    snapshot.updated_at = read_number(map, "updatedAt", "updated_at");
    Some(snapshot)
}

fn parse_goal_tool_result_depth(result: &Value, depth: u8) -> Option<GoalToolResult> {
    if depth > 4 {
        return None;
    }
    match result {
        Value::String(text) => {
            let trimmed = text.trim();
            if !(trimmed.starts_with('{') || trimmed.starts_with('[')) {
                return None;
            }
            let parsed: Value = serde_json::from_str(trimmed).ok()?;
            parse_goal_tool_result_depth(&parsed, depth + 1)
        }
        Value::Array(blocks) => {
            if blocks.is_empty() {
                return None;
            }
            let mut texts = Vec::with_capacity(blocks.len());
            for block in blocks {
                let obj = block.as_object()?;
                if obj.get("type").and_then(Value::as_str) != Some("text") {
                    return None;
                }
                let text = obj.get("text").and_then(Value::as_str)?;
                texts.push(text.to_string());
            }
            let joined = Value::String(texts.join("\n"));
            parse_goal_tool_result_depth(&joined, depth + 1)
        }
        Value::Object(map) => {
            if map.get("isError").and_then(Value::as_bool) == Some(true)
                || map.get("is_error").and_then(Value::as_bool) == Some(true)
                || map.get("error").is_some_and(|v| !v.is_null())
            {
                return None;
            }
            if let Some(goal) = map.get("goal") {
                if goal.is_null() {
                    return Some(GoalToolResult::Empty);
                }
                return parse_goal_snapshot(goal)
                    .map(|snapshot| GoalToolResult::Goal(Box::new(snapshot)));
            }
            if let Some(snapshot) = parse_goal_snapshot(result) {
                return Some(GoalToolResult::Goal(Box::new(snapshot)));
            }
            for key in ["result", "output", "content", "text"] {
                if let Some(nested) = map.get(key)
                    && let Some(found) = parse_goal_tool_result_depth(nested, depth + 1)
                {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

/// Parse the result payload of a goal tool (`create_goal` / `get_goal` /
/// `update_goal`), mirroring the legacy `goalTools.ts` envelope rules:
/// strings/JSON text, text blocks, `{goal}` wrappers, `{result|output|content|text}`
/// nesting up to depth 4, and an explicit `{goal: null}` empty result.
pub fn parse_goal_tool_result(result: &Value) -> Option<GoalToolResult> {
    parse_goal_tool_result_depth(result, 0)
}

/// True for `create_goal` / `get_goal` / `update_goal` (and `functions.*`
/// variants), exact-match after stripping the `functions.` prefix.
pub fn is_goal_tool_name(name: &str) -> bool {
    let candidate = name.strip_prefix("functions.").unwrap_or(name);
    matches!(candidate, "create_goal" | "get_goal" | "update_goal")
}

/// Map a provider status string onto [`GoalStatus`].
pub fn map_goal_status(raw: &str) -> GoalStatus {
    let folded: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    match folded.as_str() {
        "paused" => GoalStatus::Paused,
        "blocked" => GoalStatus::Blocked,
        "usagelimited" => GoalStatus::UsageLimited,
        "budgetlimited" => GoalStatus::BudgetLimited,
        "complete" | "completed" => GoalStatus::Complete,
        _ => GoalStatus::Active,
    }
}

/// Provider seconds are normalized to milliseconds (the unified record axis
/// is epoch milliseconds). Values that already look like milliseconds are
/// kept as-is.
pub fn normalize_timestamp_ms(value: i64) -> i64 {
    if value > 0 && value < 10_000_000_000 {
        value * 1000
    } else {
        value
    }
}

/// Stable goal id: native thread id when known, otherwise
/// `<session id>:goal` (design §3.4), with `goal` as the final fallback.
pub fn goal_id_for(thread_id: Option<&str>, session_fallback: Option<&str>) -> String {
    if let Some(thread) = thread_id.map(str::trim).filter(|s| !s.is_empty()) {
        return thread.to_string();
    }
    match session_fallback.map(str::trim).filter(|s| !s.is_empty()) {
        Some(session) => format!("{session}:goal"),
        None => "goal".to_string(),
    }
}

/// Convert a normalized snapshot into a [`GoalRecord`].
#[allow(clippy::too_many_arguments)]
pub fn goal_record_from_snapshot(
    snapshot: &GoalSnapshot,
    origin: &str,
    confidence: &str,
    session_fallback: Option<&str>,
    turn_id: Option<&str>,
    now_ms: i64,
) -> GoalRecord {
    let thread_id = snapshot
        .thread_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let goal_id = goal_id_for(thread_id, session_fallback);
    GoalRecord {
        goal_id,
        thread_id: thread_id.map(String::from),
        turn_id: turn_id.filter(|t| !t.is_empty()).map(String::from),
        objective: snapshot.objective.clone(),
        status: map_goal_status(&snapshot.status),
        origin: Some(origin.to_string()),
        confidence: Some(confidence.to_string()),
        token_budget: snapshot.token_budget,
        tokens_used: snapshot.tokens_used,
        time_used_seconds: snapshot.time_used_seconds,
        iterations: snapshot.iterations,
        last_reason: snapshot.last_reason.clone(),
        checks: snapshot.checks,
        last_check: snapshot.last_check.clone(),
        created_at: snapshot.created_at.map(normalize_timestamp_ms),
        updated_at: Some(
            snapshot
                .updated_at
                .map(normalize_timestamp_ms)
                .unwrap_or(now_ms),
        ),
        ..Default::default()
    }
}

/// Stateful goal projection carried by an adapter turn.
#[derive(Debug, Default)]
pub struct GoalState {
    pub current: Option<GoalRecord>,
    last_emitted: Option<Value>,
    last_clear: Option<(String, String)>,
}

impl GoalState {
    pub fn new() -> Self {
        Self::default()
    }

    fn goal_fingerprint(goal: &GoalRecord) -> Option<Value> {
        let mut value = serde_json::to_value(goal).ok()?;
        if let Some(object) = value.as_object_mut() {
            // Wall-clock-derived fields change on every repeated snapshot;
            // they must not defeat deduplication of identical goal state.
            object.remove("updatedAt");
            object.remove("timeUsedSeconds");
        }
        Some(value)
    }

    fn emit_if_changed(&mut self, goal: GoalRecord) -> Option<AdapterEvent> {
        let fingerprint = Self::goal_fingerprint(&goal);
        if fingerprint.is_some() && fingerprint == self.last_emitted {
            return None;
        }
        self.last_emitted = fingerprint;
        self.last_clear = None;
        self.current = Some(goal.clone());
        Some(AdapterEvent::new(BerryEventPayload::GoalUpdated { goal }))
    }

    fn emit_force(&mut self, goal: GoalRecord) -> AdapterEvent {
        self.last_emitted = Self::goal_fingerprint(&goal);
        self.last_clear = None;
        self.current = Some(goal.clone());
        AdapterEvent::new(BerryEventPayload::GoalUpdated { goal })
    }

    fn clear(&mut self, goal_id: Option<String>, reason: &str) -> Vec<AdapterEvent> {
        let id = goal_id
            .filter(|id| !id.is_empty())
            .or_else(|| self.current.as_ref().map(|g| g.goal_id.clone()));
        let key = (id.clone().unwrap_or_default(), reason.to_string());
        if self.current.is_none() && self.last_clear.as_ref() == Some(&key) {
            return vec![];
        }
        self.current = None;
        self.last_emitted = None;
        self.last_clear = Some(key);
        vec![AdapterEvent::new(BerryEventPayload::GoalCleared {
            goal_id: id,
            reason: Some(reason.to_string()),
        })]
    }

    /// Handle one Claude stream-json `active_goal` / `goal_status` frame.
    pub fn handle_claude_frame(
        &mut self,
        frame: &Value,
        fallback_session: Option<&str>,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let frame_session = frame
            .get("session_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let thread = frame_session.or(fallback_session);
        match frame.get("type").and_then(Value::as_str) {
            Some("active_goal") => match frame.get("value") {
                Some(Value::Null) | None => {
                    let id = goal_id_for(thread, fallback_session);
                    self.clear(Some(id), "goal_cleared")
                }
                Some(Value::Object(snapshot)) => {
                    let objective = snapshot
                        .get("condition")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let Some(objective) = objective else {
                        return vec![];
                    };
                    let last_reason = snapshot
                        .get("last_reason")
                        .or_else(|| snapshot.get("lastReason"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    let status = if last_reason.is_some() {
                        "blocked"
                    } else {
                        "active"
                    };
                    // `tokens_at_start` is a start snapshot, not usage — never
                    // map it to tokens_used. Only an explicit `tokensUsed`
                    // (future/patched frames) counts as real usage.
                    let tokens_used = snapshot
                        .get("tokensUsed")
                        .or_else(|| snapshot.get("tokens_used"))
                        .and_then(finite_nonneg_i64);
                    let set_at = snapshot
                        .get("set_at")
                        .or_else(|| snapshot.get("setAt"))
                        .and_then(Value::as_i64);
                    let time_used_seconds =
                        read_number(snapshot, "timeUsedSeconds", "time_used_seconds").or_else(
                            || {
                                set_at.map(|set_at| {
                                    let elapsed_ms =
                                        now_ms.saturating_sub(set_at.saturating_mul(1000));
                                    (elapsed_ms.max(0)) / 1000
                                })
                            },
                        );
                    let created_at = read_number(snapshot, "createdAt", "created_at")
                        .or_else(|| set_at.map(|s| s.saturating_mul(1000)));
                    let token_budget = read_number(snapshot, "tokenBudget", "token_budget");
                    let iterations = read_number(snapshot, "iterations", "iterations")
                        .or_else(|| read_number(snapshot, "roundsStarted", "rounds_started"));
                    let snapshot = GoalSnapshot {
                        objective: objective.to_string(),
                        status: status.to_string(),
                        thread_id: thread.map(String::from),
                        token_budget,
                        tokens_used,
                        time_used_seconds,
                        iterations,
                        last_reason,
                        checks: read_number(snapshot, "checks", "checks"),
                        last_check: snapshot.get("lastCheck").filter(|v| !v.is_null()).cloned(),
                        created_at,
                        updated_at: Some(set_at.map(normalize_timestamp_ms).unwrap_or(now_ms)),
                    };
                    let record = goal_record_from_snapshot(
                        &snapshot,
                        "synthesized",
                        "weak",
                        fallback_session,
                        None,
                        now_ms,
                    );
                    self.emit_if_changed(record).into_iter().collect()
                }
                _ => vec![],
            },
            Some("goal_status") => {
                if frame.get("met").and_then(Value::as_bool) != Some(true) {
                    return vec![];
                }
                let mut out = Vec::new();
                if let Some(mut goal) = self.current.clone() {
                    goal.status = GoalStatus::Complete;
                    goal.updated_at = Some(now_ms);
                    let id = goal.goal_id.clone();
                    out.push(self.emit_force(goal));
                    out.extend(self.clear(Some(id), "goal_met"));
                } else if let Some(snapshot) = frame.get("goal").and_then(parse_goal_snapshot) {
                    let mut record = goal_record_from_snapshot(
                        &snapshot,
                        "synthesized",
                        "weak",
                        fallback_session,
                        None,
                        now_ms,
                    );
                    record.status = GoalStatus::Complete;
                    let id = record.goal_id.clone();
                    out.push(self.emit_force(record));
                    out.extend(self.clear(Some(id), "goal_met"));
                } else {
                    let id = goal_id_for(thread, fallback_session);
                    out.extend(self.clear(Some(id), "goal_met"));
                }
                out
            }
            _ => vec![],
        }
    }

    /// Handle a Codex `thread/goal/updated` notification.
    pub fn handle_codex_goal_updated(
        &mut self,
        params: &Value,
        turn_id: Option<&str>,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let Some(goal_value) = params.get("goal") else {
            return vec![];
        };
        if goal_value.is_null() {
            return self.handle_codex_goal_cleared(params);
        }
        let Some(map) = goal_value.as_object() else {
            return vec![];
        };
        let thread_id = params
            .get("threadId")
            .or_else(|| params.get("thread_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| read_optional_string(map, &["threadId", "thread_id"]));
        let Some(thread_id) = thread_id else {
            return vec![];
        };
        let Some(mut snapshot) = parse_goal_snapshot(goal_value) else {
            return vec![];
        };
        snapshot.thread_id = Some(thread_id.clone());
        let turn = params
            .get("turnId")
            .or_else(|| params.get("turn_id"))
            .and_then(Value::as_str)
            .map(String::from)
            .or_else(|| turn_id.map(String::from));
        let record = goal_record_from_snapshot(
            &snapshot,
            "provider_native",
            "strong",
            Some(&thread_id),
            turn.as_deref(),
            now_ms,
        );
        self.emit_if_changed(record).into_iter().collect()
    }

    /// Handle a Codex `thread/goal/cleared` notification.
    pub fn handle_codex_goal_cleared(&mut self, params: &Value) -> Vec<AdapterEvent> {
        let thread_id = params
            .get("threadId")
            .or_else(|| params.get("thread_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                params
                    .get("goal")
                    .and_then(|g| read_optional_string(g.as_object()?, &["threadId", "thread_id"]))
            });
        let id = thread_id.or_else(|| self.current.as_ref().map(|g| g.goal_id.clone()));
        let Some(id) = id else {
            return vec![];
        };
        self.clear(Some(id), "goal_cleared")
    }

    /// Handle a goal tool result (`create_goal` / `get_goal` / `update_goal`).
    #[allow(clippy::too_many_arguments)]
    pub fn handle_goal_tool_result(
        &mut self,
        tool_name: &str,
        output: &Value,
        is_error: bool,
        session_fallback: Option<&str>,
        turn_id: Option<&str>,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        if !is_goal_tool_name(tool_name) || is_error {
            return vec![];
        }
        match parse_goal_tool_result(output) {
            Some(GoalToolResult::Goal(snapshot)) => {
                let record = goal_record_from_snapshot(
                    snapshot.as_ref(),
                    "tool_result",
                    "weak",
                    session_fallback,
                    turn_id,
                    now_ms,
                );
                self.emit_if_changed(record).into_iter().collect()
            }
            Some(GoalToolResult::Empty) => {
                let id = self
                    .current
                    .as_ref()
                    .map(|g| g.goal_id.clone())
                    .unwrap_or_else(|| goal_id_for(None, session_fallback));
                self.clear(Some(id), "goal_cleared")
            }
            None => vec![],
        }
    }

    /// Handle an ACP dialect goal session update (`goal_update` /
    /// `goal_updated` / `goal`), whose payload follows the goal snapshot
    /// shape. Returns no events for a snapshot without objective/status.
    pub fn handle_acp_goal_update(
        &mut self,
        update: &Value,
        session_id: &str,
        turn_id: &str,
        origin: &str,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let payload = update
            .get("goal")
            .or_else(|| update.get("value"))
            .unwrap_or(update);
        let Some(snapshot) = parse_goal_snapshot(payload) else {
            return vec![];
        };
        let record = goal_record_from_snapshot(
            &snapshot,
            origin,
            "strong",
            Some(session_id),
            Some(turn_id),
            now_ms,
        );
        self.emit_if_changed(record).into_iter().collect()
    }

    /// Emit `goal.cleared` for an explicit ACP dialect clear update.
    pub fn handle_acp_goal_cleared(
        &mut self,
        update: &Value,
        session_id: &str,
    ) -> Vec<AdapterEvent> {
        let id = update
            .get("goalId")
            .or_else(|| update.get("goal_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| self.current.as_ref().map(|g| g.goal_id.clone()))
            .or_else(|| Some(format!("{session_id}:goal")));
        self.clear(id, "goal_cleared")
    }

    /// Turn ended: a still-active goal stays as-is in the last snapshot; no
    /// synthetic completion is emitted.
    pub fn flush(&mut self) -> Vec<AdapterEvent> {
        vec![]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn goal_tool_result_envelopes_match_legacy() {
        let goal = json!({
            "objective": "ship it", "status": "active", "threadId": "thread-1",
            "tokenBudget": null, "tokensUsed": 0, "timeUsedSeconds": 0,
            "createdAt": 1704067200, "updatedAt": 1704067200
        });
        for envelope in [
            json!({"goal": goal}),
            Value::String(json!({"goal": goal}).to_string()),
            json!({"output": json!({"goal": goal}).to_string()}),
            json!({"result": {"content": [{"type": "text", "text": json!({"goal": goal}).to_string()}]}}),
            json!([{"type": "text", "text": json!({"goal": goal}).to_string()}]),
            goal.clone(),
        ] {
            match parse_goal_tool_result(&envelope) {
                Some(GoalToolResult::Goal(snapshot)) => {
                    assert_eq!(snapshot.objective, "ship it");
                    assert_eq!(snapshot.status, "active");
                    assert_eq!(snapshot.thread_id.as_deref(), Some("thread-1"));
                }
                other => panic!("expected goal snapshot for {envelope}, got {other:?}"),
            }
        }
        assert_eq!(
            parse_goal_tool_result(&json!({"goal": null})),
            Some(GoalToolResult::Empty)
        );
        assert!(parse_goal_tool_result(&json!({"data": {"goal": goal}})).is_none());
        assert!(parse_goal_tool_result(&json!({"goal": {"objective": "x"}})).is_none());
    }

    #[test]
    fn claude_goal_frame_does_not_write_tokens_at_start() {
        let mut state = GoalState::new();
        let frame = json!({
            "type": "active_goal",
            "session_id": "cc-1",
            "value": {
                "condition": "finish the parser",
                "tokens_at_start": 5000,
                "set_at": 1_700_000_000
            }
        });
        let events = state.handle_claude_frame(&frame, Some("runner-sess"), 1_700_000_010_000);
        assert_eq!(events.len(), 1);
        match &events[0].payload {
            BerryEventPayload::GoalUpdated { goal } => {
                assert_eq!(goal.goal_id, "cc-1");
                assert_eq!(goal.objective, "finish the parser");
                assert_eq!(goal.status, GoalStatus::Active);
                assert_eq!(goal.origin.as_deref(), Some("synthesized"));
                assert_eq!(goal.confidence.as_deref(), Some("weak"));
                assert_eq!(goal.tokens_used, None);
                assert_eq!(goal.time_used_seconds, Some(10));
                assert_eq!(goal.created_at, Some(1_700_000_000_000));
            }
            other => panic!("expected goal.updated, got {other:?}"),
        }
        // Repeated identical frame is folded.
        assert!(
            state
                .handle_claude_frame(&frame, Some("runner-sess"), 1_700_000_011_000)
                .is_empty()
        );
    }

    #[test]
    fn claude_goal_status_met_completes_then_clears() {
        let mut state = GoalState::new();
        let _ = state.handle_claude_frame(
            &json!({"type": "active_goal", "session_id": "cc-1", "value": {"condition": "ship"}}),
            None,
            1,
        );
        let events = state.handle_claude_frame(
            &json!({"type": "goal_status", "met": true, "session_id": "cc-1"}),
            None,
            2,
        );
        assert_eq!(events.len(), 2);
        assert!(matches!(
            &events[0].payload,
            BerryEventPayload::GoalUpdated { goal }
                if goal.status == GoalStatus::Complete && goal.goal_id == "cc-1"
        ));
        assert!(matches!(
            &events[1].payload,
            BerryEventPayload::GoalCleared { goal_id: Some(id), reason: Some(reason) }
                if id == "cc-1" && reason == "goal_met"
        ));
        assert!(state.current.is_none());
        // met:false is ignored.
        assert!(
            state
                .handle_claude_frame(&json!({"type": "goal_status", "met": false}), None, 3)
                .is_empty()
        );
    }

    #[test]
    fn codex_goal_notifications_map_and_dedupe() {
        let mut state = GoalState::new();
        let params = json!({
            "threadId": "th-1",
            "turnId": "turn-1",
            "goal": {
                "threadId": "th-1",
                "objective": "ship goal support",
                "status": "active",
                "tokenBudget": 1000,
                "tokensUsed": 42,
                "timeUsedSeconds": 3
            }
        });
        let events = state.handle_codex_goal_updated(&params, None, 100);
        assert_eq!(events.len(), 1);
        match &events[0].payload {
            BerryEventPayload::GoalUpdated { goal } => {
                assert_eq!(goal.goal_id, "th-1");
                assert_eq!(goal.thread_id.as_deref(), Some("th-1"));
                assert_eq!(goal.turn_id.as_deref(), Some("turn-1"));
                assert_eq!(goal.status, GoalStatus::Active);
                assert_eq!(goal.origin.as_deref(), Some("provider_native"));
                assert_eq!(goal.confidence.as_deref(), Some("strong"));
                assert_eq!(goal.token_budget, Some(1000));
                assert_eq!(goal.tokens_used, Some(42));
            }
            other => panic!("expected goal.updated, got {other:?}"),
        }
        assert!(
            state
                .handle_codex_goal_updated(&params, None, 101)
                .is_empty()
        );
        let cleared = state.handle_codex_goal_cleared(&json!({"threadId": "th-1"}));
        assert_eq!(cleared.len(), 1);
        assert!(matches!(
            &cleared[0].payload,
            BerryEventPayload::GoalCleared { goal_id: Some(id), .. } if id == "th-1"
        ));
    }

    #[test]
    fn dsh_goal_tool_result_maps_phase_and_rounds() {
        let mut state = GoalState::new();
        let events = state.handle_goal_tool_result(
            "create_goal",
            &json!({"goal": {
                "objective": "Fix the parser",
                "phase": "paused",
                "roundsStarted": 2,
                "max_goal_rounds": 5,
                "tokens_used": 9
            }}),
            false,
            Some("sess-1"),
            Some("turn-1"),
            1000,
        );
        assert_eq!(events.len(), 1);
        match &events[0].payload {
            BerryEventPayload::GoalUpdated { goal } => {
                assert_eq!(goal.goal_id, "sess-1:goal");
                assert_eq!(goal.status, GoalStatus::Paused);
                assert_eq!(goal.origin.as_deref(), Some("tool_result"));
                assert_eq!(goal.confidence.as_deref(), Some("weak"));
                assert_eq!(goal.iterations, Some(2));
                assert_eq!(goal.token_budget, Some(5));
                assert_eq!(goal.tokens_used, Some(9));
            }
            other => panic!("expected goal.updated, got {other:?}"),
        }
        let cleared = state.handle_goal_tool_result(
            "update_goal",
            &json!({"goal": null}),
            false,
            Some("sess-1"),
            Some("turn-1"),
            1001,
        );
        assert!(matches!(
            &cleared[0].payload,
            BerryEventPayload::GoalCleared { goal_id: Some(id), .. } if id == "sess-1:goal"
        ));
        // Error results never project a goal.
        assert!(
            state
                .handle_goal_tool_result(
                    "create_goal",
                    &json!({"goal": {"objective": "x", "status": "active"}}),
                    true,
                    Some("sess-1"),
                    None,
                    1002,
                )
                .is_empty()
        );
    }
}
