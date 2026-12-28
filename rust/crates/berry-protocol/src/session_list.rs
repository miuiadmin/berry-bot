//! Pure sidebar list rules (K1-2): which rows are shown, which duplicate wins,
//! which lens keeps a row. The one Rust source the web shell's `SessionList`
//! rules align to; `rust/schema/session-list-golden.json` pins the cases both
//! sides run.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::session_order::{SessionOrderFields, compare_session_rows, get_session_sort_key};

use crate::session_attention::{
    AttachedJobFields, PinInProgressMode, SessionAttentionSummary, has_agent_foreground_work,
    has_running_attached_job as has_running_job, is_pinned_in_progress_session,
};

/// Metadata keys the list rules read.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListSummaryText {
    #[serde(default)]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListMetadata {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub summary: Option<ListSummaryText>,
    #[serde(default)]
    pub prompt_title: Option<String>,
    #[serde(default)]
    pub agent_session_id: Option<String>,
    #[serde(default)]
    pub flavor: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
    #[serde(default)]
    pub lifecycle_state: Option<String>,
}

/// The session summary fields the list rules read.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListRow {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub thinking: bool,
    #[serde(default)]
    pub pending_requests_count: i64,
    #[serde(default)]
    pub background_task_count: i64,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub global_pinned: bool,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub has_conversation_content: Option<bool>,
    #[serde(default)]
    pub metadata: Option<SessionListMetadata>,
    #[serde(default)]
    pub attached_job: Option<AttachedJobFields>,
    #[serde(default)]
    pub attached_job_state: Option<String>,
    #[serde(default)]
    pub attached_job_live_until: Option<i64>,
}

/// Agent flavors whose native session ids live in one machine's local store.
const MACHINE_LOCAL_AGENT_FLAVORS: &[&str] = &["codex", "claude", "pi", "opencode"];

fn non_empty_trimmed(value: Option<&str>) -> bool {
    value.map(str::trim).is_some_and(|text| !text.is_empty())
}

fn has_session_title_signal(row: &SessionListRow) -> bool {
    let Some(meta) = &row.metadata else {
        return false;
    };
    non_empty_trimmed(meta.name.as_deref())
        || meta
            .summary
            .as_ref()
            .and_then(|summary| summary.text.as_deref())
            .is_some_and(|text| !text.trim().is_empty())
        || non_empty_trimmed(meta.prompt_title.as_deref())
}

/// The duplicate key of a row, or `None` when it has no native agent session id.
pub fn session_dedup_key(row: &SessionListRow) -> Option<String> {
    let meta = row.metadata.as_ref()?;
    let agent_id = meta.agent_session_id.as_deref()?.trim();
    if agent_id.is_empty() {
        return None;
    }
    let flavor = meta.flavor.as_deref().unwrap_or("unknown");
    if MACHINE_LOCAL_AGENT_FLAVORS.contains(&flavor) {
        if let Some(machine_id) = meta.machine_id.as_deref() {
            return Some(format!("{flavor}:{machine_id}:{agent_id}"));
        }
    }
    Some(format!("{flavor}:{agent_id}"))
}

fn has_running_attached_job(row: &SessionListRow) -> bool {
    row.attached_job
        .as_ref()
        .is_some_and(|job| job.status == "running")
}

fn has_unarchived_job(row: &SessionListRow) -> bool {
    let archived = row
        .metadata
        .as_ref()
        .and_then(|meta| meta.lifecycle_state.as_deref())
        == Some("archived");
    !archived && has_running_attached_job(row)
}

fn has_foreground_work(row: &SessionListRow) -> bool {
    if !row.active {
        return false;
    }
    if row.background_task_count > 0 {
        return true;
    }
    row.thinking && row.pending_requests_count <= 0
}

/// Deduplicate rows sharing a native agent session id; returns the kept row
/// ids in the order the shell's `deduplicateSessionsByAgentId` produces: rows
/// without a key first (in input order), then each group's winner (first-seen
/// group order) followed by its qualifying duplicates.
pub fn deduplicate_session_ids(rows: &[SessionListRow], selected: Option<&str>) -> Vec<String> {
    let mut result: Vec<String> = Vec::new();
    let mut groups: Vec<(String, Vec<usize>)> = Vec::new();
    let mut group_index: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    for (index, row) in rows.iter().enumerate() {
        match session_dedup_key(row) {
            None => result.push(row.id.clone()),
            Some(key) => {
                let group = match group_index.get(&key) {
                    Some(&group) => group,
                    None => {
                        let group = groups.len();
                        group_index.insert(key.clone(), group);
                        groups.push((key, Vec::new()));
                        group
                    }
                };
                groups[group].1.push(index);
            }
        }
    }
    for (_, mut members) in groups {
        members.sort_by(|&left, &right| {
            let a = &rows[left];
            let b = &rows[right];
            if a.active != b.active {
                return if a.active {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Greater
                };
            }
            if selected == Some(a.id.as_str()) {
                return std::cmp::Ordering::Less;
            }
            if selected == Some(b.id.as_str()) {
                return std::cmp::Ordering::Greater;
            }
            if a.global_pinned != b.global_pinned {
                return if a.global_pinned {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Greater
                };
            }
            if a.pinned != b.pinned {
                return if a.pinned {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Greater
                };
            }
            b.updated_at.cmp(&a.updated_at)
        });
        let Some(&winner_index) = members.first() else {
            continue;
        };
        result.push(rows[winner_index].id.clone());
        for &member in &members[1..] {
            let row = &rows[member];
            let live_claude = row.active
                && row
                    .metadata
                    .as_ref()
                    .and_then(|meta| meta.flavor.as_deref())
                    == Some("claude");
            if has_running_attached_job(row) || live_claude {
                result.push(row.id.clone());
            }
        }
    }
    result
}

/// An inactive row with no native session id and no title signal: a draft stub
/// the sidebar hides.
pub fn is_sidebar_empty_session_stub(row: &SessionListRow) -> bool {
    if row.active || row.has_conversation_content == Some(true) {
        return false;
    }
    let Some(meta) = &row.metadata else {
        return true;
    };
    if non_empty_trimmed(meta.agent_session_id.as_deref()) {
        return false;
    }
    if has_session_title_signal(row) {
        return false;
    }
    true
}

/// Whether the sidebar shows the row.
pub fn should_show_session_in_sidebar(row: &SessionListRow, selected: Option<&str>) -> bool {
    if selected == Some(row.id.as_str()) {
        return true;
    }
    if row.active || row.pinned || row.global_pinned || has_running_attached_job(row) {
        return true;
    }
    !is_sidebar_empty_session_stub(row)
}

/// `prepareSidebarSessions`: deduplicate, then drop hidden stubs.
pub fn prepare_sidebar_session_ids(rows: &[SessionListRow], selected: Option<&str>) -> Vec<String> {
    let by_id: std::collections::HashMap<&str, &SessionListRow> =
        rows.iter().map(|row| (row.id.as_str(), row)).collect();
    deduplicate_session_ids(rows, selected)
        .into_iter()
        .filter(|id| {
            by_id
                .get(id.as_str())
                .is_some_and(|row| should_show_session_in_sidebar(row, selected))
        })
        .collect()
}

/// "Active sessions only": keep the selected row and rows with a running
/// attached job even when not active.
fn filter_active_ids(rows: &[SessionListRow], selected: Option<&str>) -> Vec<String> {
    rows.iter()
        .filter(|row| row.active || selected == Some(row.id.as_str()) || has_unarchived_job(row))
        .map(|row| row.id.clone())
        .collect()
}

/// The list-view status lens: all / active / archived / (anything else =
/// inactive). The selected row is always kept.
pub fn filter_session_ids_for_list_status(
    rows: &[SessionListRow],
    status: &str,
    selected: Option<&str>,
) -> Vec<String> {
    match status {
        "all" => rows.iter().map(|row| row.id.clone()).collect(),
        "active" => filter_active_ids(rows, selected),
        "archived" => rows
            .iter()
            .filter(|row| {
                selected == Some(row.id.as_str())
                    || (row
                        .metadata
                        .as_ref()
                        .and_then(|meta| meta.lifecycle_state.as_deref())
                        == Some("archived")
                        && !has_unarchived_job(row))
            })
            .map(|row| row.id.clone())
            .collect(),
        _ => rows
            .iter()
            .filter(|row| {
                selected == Some(row.id.as_str()) || (!row.active && !has_unarchived_job(row))
            })
            .map(|row| row.id.clone())
            .collect(),
    }
}

/// "Working only" lens: the selected row and rows with foreground work.
pub fn filter_working_session_ids(rows: &[SessionListRow], selected: Option<&str>) -> Vec<String> {
    rows.iter()
        .filter(|row| selected == Some(row.id.as_str()) || has_foreground_work(row))
        .map(|row| row.id.clone())
        .collect()
}

// ---------------------------------------------------------------------------
// Directory / machine grouping (K1-2 `groupSessionsByDirectory`,
// `groupByMachine`)
// ---------------------------------------------------------------------------

/// The machine key used when a row names no machine.
pub const UNKNOWN_MACHINE_ID: &str = "__unknown__";

/// One row as the sidebar grouping reads it. The shell resolves `path`
/// (worktrees to their base, `"Other"` when none) and `archived`
/// (`metadata.lifecycleState === 'archived'`) before handing rows over.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionGroupRow {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub machine_id: Option<String>,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub last_user_message_at: Option<i64>,
    #[serde(default)]
    pub active_at: Option<i64>,
    #[serde(default)]
    pub updated_at: Option<i64>,
}

/// One directory group and its ordered sessions.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionGroup {
    pub key: String,
    pub directory: String,
    pub machine_id: Option<String>,
    pub session_ids: Vec<String>,
    pub latest_order_at: i64,
    pub has_active_session: bool,
    pub has_pinned_session: bool,
    pub archived_only: bool,
}

/// One machine's groups, as `groupByMachine` presents them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMachineGroup {
    pub machine_id: Option<String>,
    pub group_keys: Vec<String>,
    pub total_sessions: usize,
    pub has_active_session: bool,
    pub has_pinned_session: bool,
    pub latest_order_at: i64,
}

fn group_order_fields(
    row: &SessionGroupRow,
    archiving: bool,
    reopening: bool,
) -> SessionOrderFields {
    SessionOrderFields {
        id: row.id.clone(),
        created_at: Some(row.created_at),
        last_user_message_at: row.last_user_message_at,
        pinned: row.pinned,
        global_pinned: false,
        // A settling row is ranked as what it was before the click.
        active: if archiving {
            true
        } else if reopening {
            false
        } else {
            row.active
        },
        active_at: row.active_at,
        updated_at: row.updated_at,
    }
}

fn with_archived(
    row: &SessionGroupRow,
    archiving: &HashSet<String>,
    reopening: &HashSet<String>,
) -> bool {
    if archiving.contains(&row.id) {
        false
    } else {
        reopening.contains(&row.id) || row.archived
    }
}

/// Descending `order`, ascending `key` as the tiebreak.
pub fn compare_desc_with_key_tiebreak(
    a_order: i64,
    a_key: &str,
    b_order: i64,
    b_key: &str,
) -> Ordering {
    match b_order.cmp(&a_order) {
        Ordering::Equal => a_key.cmp(b_key),
        other => other,
    }
}

/// `groupSessionsByDirectory`: groups by `(machineId ?? UNKNOWN)::path` in
/// first-appearance order, then sorts rows in each group (shared row order
/// with settling rows ranked as they were, then pinned first and archived
/// last), and sorts groups (pinned session first; in `created` without
/// active-first an archived-only group sinks; active-first floats active
/// groups; then latest order key desc, key asc).
pub fn group_session_rows(
    rows: &[SessionGroupRow],
    sort: &str,
    active_first: bool,
    archiving: &HashSet<String>,
    reopening: &HashSet<String>,
) -> Vec<SessionGroup> {
    struct Pending<'a> {
        key: String,
        directory: String,
        machine_id: Option<String>,
        rows: Vec<&'a SessionGroupRow>,
    }
    let mut order: Vec<String> = Vec::new();
    let mut pending: HashMap<String, Pending<'_>> = HashMap::new();
    for row in rows {
        let key = format!(
            "{}::{}",
            row.machine_id.as_deref().unwrap_or(UNKNOWN_MACHINE_ID),
            row.path
        );
        if !pending.contains_key(&key) {
            order.push(key.clone());
            pending.insert(
                key.clone(),
                Pending {
                    key: key.clone(),
                    directory: row.path.clone(),
                    machine_id: row.machine_id.clone(),
                    rows: Vec::new(),
                },
            );
        }
        if let Some(group) = pending.get_mut(&key) {
            group.rows.push(row);
        }
    }
    let mut groups: Vec<SessionGroup> = order
        .into_iter()
        .filter_map(|key| pending.remove(&key))
        .map(|group| {
            let mut ranked: Vec<&SessionGroupRow> = group.rows.clone();
            let order_fields = |row: &SessionGroupRow| {
                group_order_fields(
                    row,
                    archiving.contains(&row.id),
                    reopening.contains(&row.id),
                )
            };
            ranked.sort_by(|a, b| {
                compare_session_rows(&order_fields(a), &order_fields(b), sort, active_first).cmp(&0)
            });
            ranked.sort_by(|a, b| {
                if a.pinned != b.pinned {
                    return if a.pinned {
                        Ordering::Less
                    } else {
                        Ordering::Greater
                    };
                }
                let archived_a = with_archived(a, archiving, reopening);
                let archived_b = with_archived(b, archiving, reopening);
                if archived_a != archived_b {
                    return if archived_a {
                        Ordering::Greater
                    } else {
                        Ordering::Less
                    };
                }
                Ordering::Equal
            });
            let latest_order_at = group.rows.iter().fold(0i64, |max, row| {
                max.max(get_session_sort_key(
                    &group_order_fields(row, false, false),
                    sort,
                ))
            });
            let runs = |row: &SessionGroupRow| {
                archiving.contains(&row.id) || (row.active && !reopening.contains(&row.id))
            };
            let has_active_session = group.rows.iter().any(|row| runs(row));
            let has_pinned_session = group.rows.iter().any(|row| row.pinned);
            let archived_only = group
                .rows
                .iter()
                .all(|row| with_archived(row, archiving, reopening) && !runs(row));
            SessionGroup {
                key: group.key,
                directory: group.directory,
                machine_id: group.machine_id,
                session_ids: ranked.iter().map(|row| row.id.clone()).collect(),
                latest_order_at,
                has_active_session,
                has_pinned_session,
                archived_only,
            }
        })
        .collect();
    groups.sort_by(|a, b| {
        if a.has_pinned_session != b.has_pinned_session {
            return if a.has_pinned_session {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
        if sort == "created" && !active_first && a.archived_only != b.archived_only {
            return if a.archived_only {
                Ordering::Greater
            } else {
                Ordering::Less
            };
        }
        if active_first && a.has_active_session != b.has_active_session {
            return if a.has_active_session {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
        compare_desc_with_key_tiebreak(a.latest_order_at, &a.key, b.latest_order_at, &b.key)
    });
    groups
}

/// `groupByMachine`: groups by machine in first-appearance order, then
/// pinned machine first and latest order key desc, machine key asc.
pub fn group_session_machines(groups: &[SessionGroup]) -> Vec<SessionMachineGroup> {
    let mut order: Vec<String> = Vec::new();
    let mut machines: HashMap<String, SessionMachineGroup> = HashMap::new();
    for group in groups {
        let key = group
            .machine_id
            .clone()
            .unwrap_or_else(|| UNKNOWN_MACHINE_ID.to_string());
        if !machines.contains_key(&key) {
            order.push(key.clone());
            machines.insert(
                key.clone(),
                SessionMachineGroup {
                    machine_id: group.machine_id.clone(),
                    ..SessionMachineGroup::default()
                },
            );
        }
        if let Some(machine) = machines.get_mut(&key) {
            machine.group_keys.push(group.key.clone());
            machine.total_sessions += group.session_ids.len();
            if group.has_active_session {
                machine.has_active_session = true;
            }
            if group.has_pinned_session {
                machine.has_pinned_session = true;
            }
            if group.latest_order_at > machine.latest_order_at {
                machine.latest_order_at = group.latest_order_at;
            }
        }
    }
    let mut out: Vec<SessionMachineGroup> = order
        .into_iter()
        .filter_map(|key| machines.remove(&key))
        .collect();
    out.sort_by(|a, b| {
        if a.has_pinned_session != b.has_pinned_session {
            return if a.has_pinned_session {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
        let a_key = a
            .machine_id
            .clone()
            .unwrap_or_else(|| UNKNOWN_MACHINE_ID.to_string());
        let b_key = b
            .machine_id
            .clone()
            .unwrap_or_else(|| UNKNOWN_MACHINE_ID.to_string());
        compare_desc_with_key_tiebreak(a.latest_order_at, &a_key, b.latest_order_at, &b_key)
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const GOLDEN: &str = include_str!("../../../schema/session-list-golden.json");

    fn rows(case: &Value) -> Vec<SessionListRow> {
        serde_json::from_value(case["sessions"].clone()).expect("sessions")
    }

    fn ids_to_strings(value: Option<&Value>) -> Vec<String> {
        value
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|item| item.as_str().unwrap_or_default().to_string())
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn golden_session_list_cases_match() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("golden json");
        for case in golden["cases"].as_array().expect("cases") {
            let name = case["name"].as_str().unwrap_or("");
            let kind = case["kind"].as_str().unwrap_or("");
            let selected = case.get("selected").and_then(Value::as_str);
            match kind {
                "dedup_key" => {
                    let row: SessionListRow =
                        serde_json::from_value(case["session"].clone()).expect("session");
                    assert_eq!(
                        session_dedup_key(&row),
                        case["expected"].as_str().map(str::to_string),
                        "{name}"
                    );
                }
                "dedupe" => {
                    assert_eq!(
                        deduplicate_session_ids(&rows(case), selected),
                        ids_to_strings(case.get("expected")),
                        "{name}"
                    );
                }
                "stub" => {
                    let row: SessionListRow =
                        serde_json::from_value(case["session"].clone()).expect("session");
                    assert_eq!(
                        is_sidebar_empty_session_stub(&row),
                        case["expected"].as_bool().unwrap_or(false),
                        "{name}"
                    );
                }
                "show" => {
                    let row: SessionListRow =
                        serde_json::from_value(case["session"].clone()).expect("session");
                    assert_eq!(
                        should_show_session_in_sidebar(&row, selected),
                        case["expected"].as_bool().unwrap_or(false),
                        "{name}"
                    );
                }
                "prepare" => {
                    assert_eq!(
                        prepare_sidebar_session_ids(&rows(case), selected),
                        ids_to_strings(case.get("expected")),
                        "{name}"
                    );
                }
                "status_filter" => {
                    let status = case["status"].as_str().unwrap_or("all");
                    assert_eq!(
                        filter_session_ids_for_list_status(&rows(case), status, selected),
                        ids_to_strings(case.get("expected")),
                        "{name}"
                    );
                }
                "working_filter" => {
                    assert_eq!(
                        filter_working_session_ids(&rows(case), selected),
                        ids_to_strings(case.get("expected")),
                        "{name}"
                    );
                }
                "running_buckets" => {
                    let mode = PinInProgressMode::from_str(case["mode"].as_str().unwrap_or("off"));
                    let buckets = bucket_running_session_ids(
                        &rows(case),
                        mode,
                        case["now"].as_i64().unwrap_or(0),
                    );
                    assert_eq!(
                        buckets.jobs,
                        ids_to_strings(case["expected"].get("jobs")),
                        "{name}: jobs"
                    );
                    assert_eq!(
                        buckets.working,
                        ids_to_strings(case["expected"].get("working")),
                        "{name}: working"
                    );
                    assert_eq!(
                        buckets.pending,
                        ids_to_strings(case["expected"].get("pending")),
                        "{name}: pending"
                    );
                }
                other => panic!("unknown golden kind {other}"),
            }
        }
    }

    #[test]
    fn golden_session_group_cases_match() {
        const GROUPS: &str = include_str!("../../../schema/session-groups-golden.json");
        let golden: Value = serde_json::from_str(GROUPS).expect("groups golden json");
        let cases = golden["cases"].as_array().expect("cases");
        assert!(!cases.is_empty());
        for case in cases {
            let name = case["name"].as_str().unwrap_or("case");
            let rows: Vec<SessionGroupRow> =
                serde_json::from_value(case["rows"].clone()).expect("group rows");
            let order = &case["order"];
            let sort = order["sort"].as_str().unwrap_or("last-message");
            let active_first = order["activeFirst"].as_bool().unwrap_or(false);
            let archiving: HashSet<String> =
                serde_json::from_value(case["archiving"].clone()).unwrap_or_default();
            let reopening: HashSet<String> =
                serde_json::from_value(case["reopening"].clone()).unwrap_or_default();
            let groups = group_session_rows(&rows, sort, active_first, &archiving, &reopening);
            let expected: Vec<SessionGroup> =
                serde_json::from_value(case["expected"].clone()).expect("expected groups");
            assert_eq!(groups, expected, "{name}");
            let machines = group_session_machines(&groups);
            let mut total = 0usize;
            for machine in &machines {
                total += machine.total_sessions;
            }
            assert_eq!(total, rows.len(), "{name}: machines cover every row once");
            let machine_keys: Vec<String> = machines
                .iter()
                .map(|machine| {
                    machine
                        .machine_id
                        .clone()
                        .unwrap_or_else(|| UNKNOWN_MACHINE_ID.to_string())
                })
                .collect();
            let mut unique = machine_keys.clone();
            unique.sort();
            unique.dedup();
            assert_eq!(
                unique.len(),
                machine_keys.len(),
                "{name}: one machine group each"
            );
        }
    }
}

/// Row ids the In progress section splits into its three buckets.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunningBucketIds {
    pub jobs: Vec<String>,
    pub working: Vec<String>,
    pub pending: Vec<String>,
}

impl SessionListRow {
    fn as_attention(&self) -> SessionAttentionSummary {
        SessionAttentionSummary {
            id: self.id.clone(),
            active: self.active,
            thinking: self.thinking,
            content_revision: 0,
            read_state: None,
            pending_request_kinds: Vec::new(),
            pending_requests_count: self.pending_requests_count,
            background_task_count: self.background_task_count,
            metadata: Some(crate::session_attention::SessionMetadataFields {
                lifecycle_state: self
                    .metadata
                    .as_ref()
                    .and_then(|meta| meta.lifecycle_state.clone()),
            }),
            attached_job: self.attached_job.clone(),
            attached_job_state: self.attached_job_state.clone(),
            attached_job_live_until: self.attached_job_live_until,
        }
    }
}

/// `bucketRunningSessions` classification (K1-1/K1-2): pinned rows and rows
/// with no in-progress activity stay out; working (foreground work) →
/// `working`; active + pending requests (without foreground work) → `pending`;
/// an idle running attached job → `jobs`. Order within a bucket is the
/// caller's (the shell sorts each bucket).
pub fn bucket_running_session_ids(
    rows: &[SessionListRow],
    mode: PinInProgressMode,
    now: i64,
) -> RunningBucketIds {
    let mut buckets = RunningBucketIds::default();
    if mode == PinInProgressMode::Off {
        return buckets;
    }
    for row in rows {
        if row.global_pinned || row.pinned {
            continue;
        }
        let attention = row.as_attention();
        if !is_pinned_in_progress_session(&attention, mode, now) {
            continue;
        }
        let agent_working = has_agent_foreground_work(&attention);
        let agent_pending = row.active && row.pending_requests_count > 0 && !agent_working;
        if agent_working {
            buckets.working.push(row.id.clone());
        } else if agent_pending {
            // Operator action outranks the Jobs meter when both apply.
            buckets.pending.push(row.id.clone());
        } else if has_running_job(&attention) {
            // Outliving job while the agent is idle — not foreground work.
            buckets.jobs.push(row.id.clone());
        }
    }
    buckets
}
