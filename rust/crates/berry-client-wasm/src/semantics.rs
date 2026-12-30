//! Pure shared semantics over JSON (K1-1 / K1-2): the shell calls these
//! instead of its own TS copies once the Berry Core wasm is loaded.
//!
//! The predicates live in `berry_protocol::session_order` and
//! `berry_protocol::session_attention`; this module only marshals JSON. All
//! outputs are plain JSON so the TypeScript side parses them without knowing
//! the wire shapes of the protocol types.

use berry_protocol::session_attention::{
    AttentionKind, JobPrimaryState, ManualUnreadOverride, PinInProgressMode,
    SessionAttentionSummary, attached_job_claim, classify_session_attention,
    has_agent_foreground_work, has_in_progress_job_session, has_running_attached_job,
    has_stale_attached_job, has_unarchived_job, is_agent_foreground_thinking,
    is_pinned_in_progress_session, session_is_unread, session_job_state,
};
use berry_protocol::session_order::{
    SessionOrderFields, compare_session_rows, compare_session_summaries,
};
use serde_json::{Value, json};

fn summary(summary_json: &str) -> Result<SessionAttentionSummary, String> {
    serde_json::from_str(summary_json).map_err(|err| format!("session summary: {err}"))
}

/// Sort session rows by the shared order:
/// `mode = "summary"` (`compare_session_summaries`: global pin > project pin >
/// recent user activity > created > id), `"created"` (`compare_session_rows`
/// with the created sort) or `"last-message"` (`compare_session_rows`).
/// `active_first` applies to the two row modes only.
pub fn sort_sessions_json(
    sessions_json: &str,
    mode: &str,
    active_first: bool,
) -> Result<String, String> {
    let rows: Vec<Value> =
        serde_json::from_str(sessions_json).map_err(|err| format!("sessions: {err}"))?;
    let mut typed: Vec<(SessionOrderFields, Value)> = Vec::with_capacity(rows.len());
    for row in rows {
        let row_text = serde_json::to_string(&row)
            .map_err(|err| format!("session order row encode: {err}"))?;
        let fields: SessionOrderFields = serde_json::from_str(&row_text)
            .map_err(|err| format!("session order fields: {err}"))?;
        typed.push((fields, row));
    }
    typed.sort_by(|(a, _), (b, _)| {
        let order = match mode {
            "summary" => compare_session_summaries(a, b),
            "created" => compare_session_rows(a, b, "created", active_first),
            _ => compare_session_rows(a, b, "last-message", active_first),
        };
        order.cmp(&0)
    });
    serde_json::to_string(&typed.into_iter().map(|(_, row)| row).collect::<Vec<_>>())
        .map_err(|err| err.to_string())
}

/// `{unread, attention}` for one row: what the old shell's `sessionIsUnread`
/// and `classifySessionAttention` answer. `manual_unread_given = false` means
/// the caller passed no override (fall back to the summary's own read state);
/// given with no value means an explicit null (no mark); given with a value
/// means an explicit mark.
pub fn session_attention_json(
    summary_json: &str,
    last_seen_at: i64,
    manual_unread_given: bool,
    manual_unread_at: Option<i64>,
    tail_followed: bool,
) -> Result<String, String> {
    let summary = summary(summary_json)?;
    let manual = if !manual_unread_given {
        ManualUnreadOverride::FromState
    } else if manual_unread_at.is_some() {
        ManualUnreadOverride::Marked
    } else {
        ManualUnreadOverride::None
    };
    let unread = session_is_unread(&summary, last_seen_at, manual, tail_followed);
    let attention = classify_session_attention(&summary, last_seen_at, manual, tail_followed)
        .map(AttentionKind::as_str);
    serde_json::to_string(&json!({"unread": unread, "attention": attention}))
        .map_err(|err| err.to_string())
}

/// The row's job verdict as of `now` on the hub's clock: `live`, `stale`,
/// `none`, or absent (`None`) when there is no clock sample.
pub fn session_job_state_json(
    summary_json: &str,
    now: Option<i64>,
) -> Result<Option<&'static str>, String> {
    let summary = summary(summary_json)?;
    Ok(session_job_state(&summary, now).map(JobPrimaryState::as_str))
}

/// `attachedJobClaim`: the verdict for a bare job row (no session summary).
pub fn attached_job_claim_json(
    job_json: &str,
    now: Option<i64>,
) -> Result<Option<&'static str>, String> {
    let trimmed = job_json.trim();
    let job: Option<berry_protocol::session_attention::AttachedJobFields> =
        if trimmed.is_empty() || trimmed == "null" {
            None
        } else {
            Some(serde_json::from_str(trimmed).map_err(|err| format!("attached job: {err}"))?)
        };
    Ok(attached_job_claim(job.as_ref(), now).map(JobPrimaryState::as_str))
}

/// Every "in progress" answer the sidebar asks of a row, in one object:
/// `hasRunningJob`, `hasUnarchivedJob`, `inProgressJob`, `staleJob`,
/// `foregroundThinking`, `foregroundWork`, `pinnedOff`, `pinnedJobs`,
/// `pinnedAll` (the pin modes: off / jobs / working & pending).
pub fn session_in_progress_json(summary_json: &str, now: i64) -> Result<String, String> {
    let summary = summary(summary_json)?;
    let flags = json!({
        "hasRunningJob": has_running_attached_job(&summary),
        "hasUnarchivedJob": has_unarchived_job(&summary),
        "inProgressJob": has_in_progress_job_session(&summary, now),
        "staleJob": has_stale_attached_job(&summary, now),
        "foregroundThinking": is_agent_foreground_thinking(&summary),
        "foregroundWork": has_agent_foreground_work(&summary),
        "pinnedOff": is_pinned_in_progress_session(&summary, PinInProgressMode::Off, now),
        "pinnedJobs": is_pinned_in_progress_session(&summary, PinInProgressMode::Jobs, now),
        "pinnedAll": is_pinned_in_progress_session(&summary, PinInProgressMode::All, now),
    });
    serde_json::to_string(&flags).map_err(|err| err.to_string())
}

// ---------------------------------------------------------------------------
// Sidebar list rules (K1-2: session_list)
// ---------------------------------------------------------------------------

use berry_protocol::session_list::{
    SessionGroup, SessionGroupRow, SessionListRow, bucket_running_session_ids,
    deduplicate_session_ids, filter_session_ids_for_list_status, filter_working_session_ids,
    group_session_machines, group_session_rows, is_sidebar_empty_session_stub,
    prepare_sidebar_session_ids, session_dedup_key, should_show_session_in_sidebar,
};

fn list_row(row_json: &str) -> Result<SessionListRow, String> {
    serde_json::from_str(row_json).map_err(|err| format!("session list row: {err}"))
}

fn list_rows(rows_json: &str) -> Result<Vec<SessionListRow>, String> {
    serde_json::from_str(rows_json).map_err(|err| format!("session list rows: {err}"))
}

fn ids_json(ids: Vec<String>) -> Result<String, String> {
    serde_json::to_string(&ids).map_err(|err| err.to_string())
}

/// Row ids kept by `deduplicateSessionsByAgentId`.
pub fn deduplicate_sessions_json(
    rows_json: &str,
    selected: Option<&str>,
) -> Result<String, String> {
    ids_json(deduplicate_session_ids(&list_rows(rows_json)?, selected))
}

/// Row ids kept by `prepareSidebarSessions`.
pub fn prepare_sidebar_sessions_json(
    rows_json: &str,
    selected: Option<&str>,
) -> Result<String, String> {
    ids_json(prepare_sidebar_session_ids(
        &list_rows(rows_json)?,
        selected,
    ))
}

/// Row ids kept by `filterSessionsForListStatus`.
pub fn filter_sessions_status_json(
    rows_json: &str,
    status: &str,
    selected: Option<&str>,
) -> Result<String, String> {
    ids_json(filter_session_ids_for_list_status(
        &list_rows(rows_json)?,
        status,
        selected,
    ))
}

/// Row ids kept by `filterWorkingSessionsOnly`.
pub fn filter_working_sessions_json(
    rows_json: &str,
    selected: Option<&str>,
) -> Result<String, String> {
    ids_json(filter_working_session_ids(&list_rows(rows_json)?, selected))
}

/// The duplicate key of a row (`None` when it has none).
pub fn session_dedup_key_json(row_json: &str) -> Result<Option<String>, String> {
    Ok(session_dedup_key(&list_row(row_json)?))
}

pub fn session_should_show_json(row_json: &str, selected: Option<&str>) -> Result<bool, String> {
    Ok(should_show_session_in_sidebar(
        &list_row(row_json)?,
        selected,
    ))
}

pub fn session_is_stub_json(row_json: &str) -> Result<bool, String> {
    Ok(is_sidebar_empty_session_stub(&list_row(row_json)?))
}

/// The In progress buckets (`jobs` / `working` / `pending`) as JSON id arrays.
pub fn bucket_running_sessions_json(
    rows_json: &str,
    mode: &str,
    now: i64,
) -> Result<String, String> {
    let buckets = bucket_running_session_ids(
        &list_rows(rows_json)?,
        PinInProgressMode::from_str(mode),
        now,
    );
    serde_json::to_string(&json!({
        "jobs": buckets.jobs,
        "working": buckets.working,
        "pending": buckets.pending,
    }))
    .map_err(|err| err.to_string())
}

// ---------------------------------------------------------------------------
// Session-list search (K1-2: session_search)
// ---------------------------------------------------------------------------

use berry_protocol::session_search::{
    SessionSearchRow, build_session_search_index, session_matches_query,
};

fn search_rows(rows_json: &str) -> Result<Vec<SessionSearchRow>, String> {
    serde_json::from_str(rows_json).map_err(|err| format!("session search rows: {err}"))
}

/// Relevance index for the session-list search, as `{matchedIds, scores}`.
pub fn session_search_index_json(rows_json: &str, query: &str) -> Result<String, String> {
    let index = build_session_search_index(&search_rows(rows_json)?, query);
    serde_json::to_string(&index).map_err(|err| err.to_string())
}

/// Whether one row matches a query (`sessionMatchesQuery`).
pub fn session_search_matches_json(row_json: &str, query: &str) -> Result<bool, String> {
    let row: SessionSearchRow =
        serde_json::from_str(row_json).map_err(|err| format!("session search row: {err}"))?;
    Ok(session_matches_query(&row, query))
}

// ---------------------------------------------------------------------------
// Sidebar grouping (K1-2: session_list groups)
// ---------------------------------------------------------------------------

use std::collections::HashSet;

/// `groupSessionsByDirectory`: groups and their ordered session ids as JSON.
/// `archiving_json` / `reopening_json` are JSON string arrays of settling ids.
pub fn group_sessions_json(
    rows_json: &str,
    sort: &str,
    active_first: bool,
    archiving_json: &str,
    reopening_json: &str,
) -> Result<String, String> {
    let rows: Vec<SessionGroupRow> =
        serde_json::from_str(rows_json).map_err(|err| format!("session group rows: {err}"))?;
    let archiving: HashSet<String> = serde_json::from_str(archiving_json)
        .map_err(|err| format!("session group archiving: {err}"))?;
    let reopening: HashSet<String> = serde_json::from_str(reopening_json)
        .map_err(|err| format!("session group reopening: {err}"))?;
    let groups = group_session_rows(&rows, sort, active_first, &archiving, &reopening);
    serde_json::to_string(&groups).map_err(|err| err.to_string())
}

/// `groupByMachine`: machine groups (in order) from directory groups as JSON.
pub fn group_session_machines_json(groups_json: &str) -> Result<String, String> {
    let groups: Vec<SessionGroup> =
        serde_json::from_str(groups_json).map_err(|err| format!("session groups: {err}"))?;
    let machines = group_session_machines(&groups);
    serde_json::to_string(&machines).map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sort_sessions_json_orders_like_the_golden() {
        let rows = json!([
            {"id": "new", "createdAt": 500, "lastUserMessageAt": 500},
            {"id": "project", "createdAt": 200, "pinned": true},
            {"id": "global", "createdAt": 100, "globalPinned": true}
        ]);
        let sorted: Value =
            serde_json::from_str(&sort_sessions_json(&rows.to_string(), "summary", false).unwrap())
                .unwrap();
        let ids: Vec<&str> = sorted
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["global", "project", "new"]);

        let rows = json!([
            {"id": "live", "active": true, "lastUserMessageAt": 100},
            {"id": "stopped", "active": false, "lastUserMessageAt": 500}
        ]);
        let sorted: Value = serde_json::from_str(
            &sort_sessions_json(&rows.to_string(), "last-message", true).unwrap(),
        )
        .unwrap();
        let ids: Vec<&str> = sorted
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["live", "stopped"]);
    }

    #[test]
    fn attention_and_progress_json_match_the_predicates() {
        let summary = json!({
            "id": "s", "active": true, "contentRevision": 5000,
            "readState": {"readRevision": 0, "manualUnread": false},
            "pendingRequestKinds": ["permission"], "pendingRequestsCount": 1
        })
        .to_string();
        let out: Value = serde_json::from_str(
            &session_attention_json(&summary, 1000, false, None, false).unwrap(),
        )
        .unwrap();
        assert_eq!(out["unread"], true);
        assert_eq!(out["attention"], "permission");

        let flags: Value =
            serde_json::from_str(&session_in_progress_json(&summary, 10_000).unwrap()).unwrap();
        assert_eq!(flags["foregroundThinking"], false);
        assert_eq!(flags["pinnedAll"], true);
        assert_eq!(flags["pinnedJobs"], false);

        assert_eq!(session_job_state_json(&summary, None).unwrap(), None);
        let with_job = json!({
            "id": "j", "attachedJob": {"status": "running", "heartbeatAt": 10_000 - 60_000}
        })
        .to_string();
        assert_eq!(
            session_job_state_json(&with_job, Some(10_000)).unwrap(),
            Some("live")
        );
        assert_eq!(
            attached_job_claim_json("null", Some(10_000)).unwrap(),
            Some("none")
        );
        assert_eq!(attached_job_claim_json("", None).unwrap(), None);
    }
}
