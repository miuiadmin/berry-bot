//! Pure session attention / unread / in-progress semantics (K1-1): the one
//! Rust source the web shell (`sessionAttention.ts`, `sessionInProgress.ts`,
//! `attachedJob.ts`, `shared/src/sessionJobs.ts`) aligns to.
//!
//! `rust/schema/session-attention-golden.json` pins the cases both sides run.

use serde::{Deserialize, Serialize};

/// How long a running attached job may stay silent before it is a record
/// rather than work in progress.
pub const ATTACHED_JOB_STALE_MS: i64 = 15 * 60 * 1000;

/// A session's own read state as the summary carries it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionReadStateFields {
    #[serde(default)]
    pub read_revision: i64,
    #[serde(default)]
    pub manual_unread: bool,
}

/// The metadata keys these predicates read.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMetadataFields {
    #[serde(default)]
    pub lifecycle_state: Option<String>,
}

/// The attached-job fields the verdict reads (`attachedJob` on a list row).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachedJobFields {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub heartbeat_at: i64,
    #[serde(default)]
    pub latest_running_heartbeat_at: Option<i64>,
}

/// The fields of a session summary the predicates below read. Unknown fields
/// (model, metadata keys, …) are ignored; use [`SessionAttentionSummary`] for
/// whole rows.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionAttentionSummary {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub thinking: bool,
    #[serde(default)]
    pub content_revision: i64,
    #[serde(default)]
    pub read_state: Option<SessionReadStateFields>,
    #[serde(default)]
    pub pending_request_kinds: Vec<String>,
    #[serde(default)]
    pub pending_requests_count: i64,
    #[serde(default)]
    pub background_task_count: i64,
    #[serde(default)]
    pub metadata: Option<SessionMetadataFields>,
    #[serde(default)]
    pub attached_job: Option<AttachedJobFields>,
    /// The hub's `?jobStates=true` verdict (`live` / `stale` / `none`),
    /// absent when the row has none yet.
    #[serde(default)]
    pub attached_job_state: Option<String>,
    /// Hub-clock instant after which `live` stops being true.
    #[serde(default)]
    pub attached_job_live_until: Option<i64>,
}

/// What the caller's `manualUnreadAt` override says; mirrors the old shell's
/// `manualUnreadAt: number | null | undefined` (absent → fall back to the
/// summary's own read state).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[non_exhaustive]
pub enum ManualUnreadOverride {
    /// `manualUnreadAt` was not given: use `readState.manualUnread`.
    #[default]
    FromState,
    /// `manualUnreadAt` was a number: an explicit unread mark.
    Marked,
    /// `manualUnreadAt` was null: no mark.
    None,
}

/// The attention dot a list row shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum AttentionKind {
    Permission,
    Input,
    Background,
    Unread,
}

impl AttentionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            AttentionKind::Permission => "permission",
            AttentionKind::Input => "input",
            AttentionKind::Background => "background",
            AttentionKind::Unread => "unread",
        }
    }
}

/// What a job projection says about a session's work.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum JobPrimaryState {
    Live,
    Stale,
    None,
}

impl JobPrimaryState {
    pub fn as_str(self) -> &'static str {
        match self {
            JobPrimaryState::Live => "live",
            JobPrimaryState::Stale => "stale",
            JobPrimaryState::None => "none",
        }
    }
}

/// How loudly an in-progress session floats to the top.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum PinInProgressMode {
    Off,
    Jobs,
    All,
}

impl PinInProgressMode {
    #[allow(clippy::should_implement_trait)]
    pub fn from_str(raw: &str) -> PinInProgressMode {
        match raw {
            "jobs" => PinInProgressMode::Jobs,
            "all" => PinInProgressMode::All,
            _ => PinInProgressMode::Off,
        }
    }
}

// ---------------------------------------------------------------------------
// Unread / attention
// ---------------------------------------------------------------------------

/// New content in the session's transcript that the operator has not seen —
/// unless the operator is following the session's tail (the chat is open at
/// the bottom).
pub fn has_unseen_content(content_revision: i64, read_revision: i64, tail_followed: bool) -> bool {
    !tail_followed && content_revision > read_revision
}

fn manual_unread_effective(
    summary: &SessionAttentionSummary,
    manual: ManualUnreadOverride,
) -> bool {
    match manual {
        ManualUnreadOverride::Marked => true,
        ManualUnreadOverride::None => false,
        ManualUnreadOverride::FromState => summary
            .read_state
            .as_ref()
            .is_some_and(|state| state.manual_unread),
    }
}

pub fn session_is_unread(
    summary: &SessionAttentionSummary,
    last_seen_at: i64,
    manual: ManualUnreadOverride,
    tail_followed: bool,
) -> bool {
    let server_revision = summary
        .read_state
        .as_ref()
        .map(|state| state.read_revision)
        .unwrap_or(0);
    manual_unread_effective(summary, manual)
        || has_unseen_content(
            summary.content_revision,
            last_seen_at.max(server_revision),
            tail_followed,
        )
}

/// The attention dot: permission > input > unread > background. Requests left
/// on an archived (inactive) session can no longer be answered.
pub fn classify_session_attention(
    summary: &SessionAttentionSummary,
    last_seen_at: i64,
    manual: ManualUnreadOverride,
    tail_followed: bool,
) -> Option<AttentionKind> {
    let pending: &[String] = if summary.active {
        &summary.pending_request_kinds
    } else {
        &[]
    };
    if pending.iter().any(|kind| kind == "permission") {
        return Some(AttentionKind::Permission);
    }
    if pending.iter().any(|kind| kind == "input") {
        return Some(AttentionKind::Input);
    }
    if session_is_unread(summary, last_seen_at, manual, tail_followed) {
        return Some(AttentionKind::Unread);
    }
    if summary.active && summary.background_task_count > 0 {
        return Some(AttentionKind::Background);
    }
    None
}

// ---------------------------------------------------------------------------
// Attached jobs
// ---------------------------------------------------------------------------

pub fn is_attached_job_stale(job: &AttachedJobFields, now: i64) -> bool {
    now - job.heartbeat_at > ATTACHED_JOB_STALE_MS
}

/// Whether a running row is still work in progress: a running row whose
/// supervisor stopped reporting is a record, not work.
pub fn is_attached_job_live(job: Option<&AttachedJobFields>, now: i64) -> bool {
    let Some(job) = job else { return false };
    if job.status != "running" {
        return false;
    }
    let newest = AttachedJobFields {
        heartbeat_at: job.latest_running_heartbeat_at.unwrap_or(job.heartbeat_at),
        ..Default::default()
    };
    !is_attached_job_stale(&newest, now)
}

pub fn attached_job_primary_state(job: Option<&AttachedJobFields>, now: i64) -> JobPrimaryState {
    let Some(job) = job else {
        return JobPrimaryState::None;
    };
    if job.status != "running" {
        return JobPrimaryState::None;
    }
    if is_attached_job_live(Some(job), now) {
        JobPrimaryState::Live
    } else {
        JobPrimaryState::Stale
    }
}

/// The hub-clock instant a `live` projection stops being work in progress.
pub fn attached_job_live_until(job: Option<&AttachedJobFields>) -> Option<i64> {
    let job = job?;
    if job.status != "running" {
        return None;
    }
    Some(job.latest_running_heartbeat_at.unwrap_or(job.heartbeat_at) + ATTACHED_JOB_STALE_MS)
}

/// A verdict is a claim about the hub's work; with no clock sample there is no
/// claim (`None` is deliberately not "none" — that would say "Stopped").
pub fn attached_job_claim(
    job: Option<&AttachedJobFields>,
    now: Option<i64>,
) -> Option<JobPrimaryState> {
    now.map(|now| attached_job_primary_state(job, now))
}

/// A hub verdict ages by its deadline instead of being re-derived.
pub fn attached_job_state_holds(
    state: JobPrimaryState,
    live_until: Option<i64>,
    now: i64,
) -> JobPrimaryState {
    if state != JobPrimaryState::Live {
        return state;
    }
    match live_until {
        Some(until) if now > until => JobPrimaryState::Stale,
        _ => JobPrimaryState::Live,
    }
}

/// What a row's job says as of `now` on the hub's clock: the hub's verdict
/// when the row carries one, else the predicate's own answer.
pub fn session_job_state(
    summary: &SessionAttentionSummary,
    now: Option<i64>,
) -> Option<JobPrimaryState> {
    let now = now?;
    if let Some(state) = summary.attached_job_state.as_deref() {
        let parsed = match state {
            "live" => JobPrimaryState::Live,
            "stale" => JobPrimaryState::Stale,
            _ => JobPrimaryState::None,
        };
        return Some(attached_job_state_holds(
            parsed,
            summary.attached_job_live_until,
            now,
        ));
    }
    Some(attached_job_primary_state(
        summary.attached_job.as_ref(),
        now,
    ))
}

pub fn has_running_attached_job(summary: &SessionAttentionSummary) -> bool {
    summary
        .attached_job
        .as_ref()
        .is_some_and(|job| job.status == "running")
}

/// A process can outlive its session: the meter stays on the project row,
/// but an archived conversation does not move back into Active.
pub fn has_unarchived_job(summary: &SessionAttentionSummary) -> bool {
    let archived = summary
        .metadata
        .as_ref()
        .and_then(|meta| meta.lifecycle_state.as_deref())
        == Some("archived");
    !archived && has_running_attached_job(summary)
}

pub fn has_in_progress_job_session(summary: &SessionAttentionSummary, now: i64) -> bool {
    has_unarchived_job(summary)
        && session_job_state(summary, Some(now)) == Some(JobPrimaryState::Live)
}

pub fn has_stale_attached_job(summary: &SessionAttentionSummary, now: i64) -> bool {
    has_running_attached_job(summary)
        && session_job_state(summary, Some(now)) == Some(JobPrimaryState::Stale)
}

// ---------------------------------------------------------------------------
// Foreground work / in-progress bucket
// ---------------------------------------------------------------------------

/// The agent is working on a turn (and not only waiting on the operator).
pub fn is_agent_foreground_thinking(summary: &SessionAttentionSummary) -> bool {
    summary.active && summary.thinking && summary.pending_requests_count <= 0
}

pub fn has_agent_foreground_work(summary: &SessionAttentionSummary) -> bool {
    if !summary.active {
        return false;
    }
    if summary.background_task_count > 0 {
        return true;
    }
    is_agent_foreground_thinking(summary)
}

pub fn has_agent_in_progress_activity(summary: &SessionAttentionSummary) -> bool {
    summary.active && (has_agent_foreground_work(summary) || summary.pending_requests_count > 0)
}

/// Sessions that float into the pinned In progress section. Quiet connected
/// (socket up, idle) never floats.
pub fn is_pinned_in_progress_session(
    summary: &SessionAttentionSummary,
    mode: PinInProgressMode,
    now: i64,
) -> bool {
    match mode {
        PinInProgressMode::Off => false,
        PinInProgressMode::Jobs => has_in_progress_job_session(summary, now),
        PinInProgressMode::All => {
            has_in_progress_job_session(summary, now) || has_agent_in_progress_activity(summary)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const GOLDEN: &str = include_str!("../../../schema/session-attention-golden.json");

    fn summary(case: &Value, key: &str) -> SessionAttentionSummary {
        serde_json::from_value(case.get(key).cloned().unwrap_or(Value::Null))
            .unwrap_or_else(|err| panic!("summary: {err}"))
    }

    fn manual(case: &Value) -> ManualUnreadOverride {
        match case.get("manualUnreadAt") {
            None => ManualUnreadOverride::FromState,
            Some(Value::Null) => ManualUnreadOverride::None,
            Some(value) if value.as_i64().is_some() => ManualUnreadOverride::Marked,
            Some(_) => ManualUnreadOverride::FromState,
        }
    }

    fn bool_at(case: &Value, key: &str) -> bool {
        case.get(key).and_then(Value::as_bool).unwrap_or(false)
    }

    #[test]
    fn golden_session_attention_cases_match() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("golden json");
        for case in golden["cases"].as_array().expect("cases") {
            let name = case["name"].as_str().unwrap_or("");
            let kind = case["kind"].as_str().unwrap_or("");
            match kind {
                "unread" => {
                    let s = summary(case, "summary");
                    let got = session_is_unread(
                        &s,
                        case["lastSeenAt"].as_i64().unwrap_or(0),
                        manual(case),
                        bool_at(case, "tailFollowed"),
                    );
                    assert_eq!(got, bool_at(case, "expected"), "{name}");
                }
                "attention" => {
                    let s = summary(case, "summary");
                    let got = classify_session_attention(
                        &s,
                        case["lastSeenAt"].as_i64().unwrap_or(0),
                        manual(case),
                        bool_at(case, "tailFollowed"),
                    )
                    .map(AttentionKind::as_str);
                    let expected = case["expected"].as_str();
                    assert_eq!(got, expected, "{name}");
                }
                "job_claim" => {
                    let job = case.get("job").cloned().unwrap_or(Value::Null);
                    let job: Option<AttachedJobFields> = if job.is_null() {
                        None
                    } else {
                        Some(serde_json::from_value(job).expect("job"))
                    };
                    let now = case.get("now").and_then(Value::as_i64);
                    let got = attached_job_claim(job.as_ref(), now).map(JobPrimaryState::as_str);
                    assert_eq!(got, case["expected"].as_str(), "{name}");
                }
                "job_verdict" => {
                    let s = summary(case, "summary");
                    let now = case.get("now").and_then(Value::as_i64);
                    let got = session_job_state(&s, now).map(JobPrimaryState::as_str);
                    let expected = case["expected"].as_str();
                    assert_eq!(got, expected, "{name}");
                }
                "in_progress" => {
                    let s = summary(case, "summary");
                    let now = case["now"].as_i64().unwrap_or(0);
                    let expected = &case["expected"];
                    assert_eq!(
                        has_running_attached_job(&s),
                        expected["hasRunningJob"].as_bool().unwrap_or(false),
                        "{name}: hasRunningJob"
                    );
                    assert_eq!(
                        has_unarchived_job(&s),
                        expected["hasUnarchivedJob"].as_bool().unwrap_or(false),
                        "{name}: hasUnarchivedJob"
                    );
                    assert_eq!(
                        has_in_progress_job_session(&s, now),
                        expected["inProgressJob"].as_bool().unwrap_or(false),
                        "{name}: inProgressJob"
                    );
                    assert_eq!(
                        has_stale_attached_job(&s, now),
                        expected["staleJob"].as_bool().unwrap_or(false),
                        "{name}: staleJob"
                    );
                    assert_eq!(
                        is_agent_foreground_thinking(&s),
                        expected["foregroundThinking"].as_bool().unwrap_or(false),
                        "{name}: foregroundThinking"
                    );
                    assert_eq!(
                        has_agent_foreground_work(&s),
                        expected["foregroundWork"].as_bool().unwrap_or(false),
                        "{name}: foregroundWork"
                    );
                    for (mode, key) in [
                        (PinInProgressMode::Off, "pinnedOff"),
                        (PinInProgressMode::Jobs, "pinnedJobs"),
                        (PinInProgressMode::All, "pinnedAll"),
                    ] {
                        if let Some(want) = expected.get(key).and_then(Value::as_bool) {
                            assert_eq!(
                                is_pinned_in_progress_session(&s, mode, now),
                                want,
                                "{name}: {key}"
                            );
                        }
                    }
                }
                other => panic!("unknown golden kind {other}"),
            }
        }
    }
}
