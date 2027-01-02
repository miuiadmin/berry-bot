//! `SidebarViewModel` (W1-07 ②): pins/archive/lifecycle, directory + machine
//! grouping, unread / attention priority and search highlight over session
//! list rows. Reuses the shared `berry_protocol` rules (`session_list`,
//! `session_attention`, `session_order`, `session_search`) so the Web, Android
//! and iOS sidebars render the exact same view model.

use std::collections::{HashMap, HashSet};

use berry_protocol::session_attention::{
    AttachedJobFields, AttentionKind, ManualUnreadOverride, PinInProgressMode,
    SessionAttentionSummary, SessionReadStateFields, classify_session_attention,
    is_pinned_in_progress_session, session_is_unread, session_job_state,
};
use berry_protocol::session_list::{
    ListSummaryText, SessionGroup, SessionGroupRow, SessionListMetadata, SessionListRow,
    SessionMachineGroup, filter_session_ids_for_list_status, filter_working_session_ids,
    group_session_machines, group_session_rows, prepare_sidebar_session_ids,
};
use berry_protocol::session_order::{
    SessionOrderFields, compare_session_rows, compare_session_summaries,
};
use berry_protocol::session_search::{
    SessionSearchRow, build_session_search_index, tokenize_search_query,
};
use serde::{Deserialize, Serialize};

use super::is_empty_vec;

/// One sidebar input row: the union of the list row and attention summary
/// fields the sidebar reads. Unknown JSON fields are ignored.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarSessionRow {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
    #[serde(default)]
    pub flavor: Option<String>,
    #[serde(default)]
    pub worktree_label: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub last_user_message_at: Option<i64>,
    #[serde(default)]
    pub has_conversation_content: Option<bool>,
    #[serde(default)]
    pub agent_session_id: Option<String>,
    #[serde(default)]
    pub lifecycle_state: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub global_pinned: bool,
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
    pub attached_job: Option<AttachedJobFields>,
    #[serde(default)]
    pub attached_job_state: Option<String>,
    #[serde(default)]
    pub attached_job_live_until: Option<i64>,
}

impl SidebarSessionRow {
    /// Project a hub/sidebar `SessionListRow` into the sidebar input shape.
    pub fn from_list_row(row: &SessionListRow) -> Self {
        let meta = row.metadata.as_ref();
        Self {
            id: row.id.clone(),
            title: meta
                .and_then(|m| m.name.clone().or_else(|| m.prompt_title.clone()))
                .or_else(|| {
                    meta.and_then(|m| m.summary.as_ref())
                        .and_then(|s| s.text.clone())
                }),
            path: meta.and_then(|m| m.path.clone()),
            machine_id: meta.and_then(|m| m.machine_id.clone()),
            flavor: meta.and_then(|m| m.flavor.clone()),
            worktree_label: None,
            summary: meta
                .and_then(|m| m.summary.as_ref())
                .and_then(|s| s.text.clone()),
            created_at: 0,
            updated_at: row.updated_at,
            last_user_message_at: None,
            has_conversation_content: row.has_conversation_content,
            agent_session_id: meta.and_then(|m| m.agent_session_id.clone()),
            lifecycle_state: meta.and_then(|m| m.lifecycle_state.clone()),
            pinned: row.pinned,
            global_pinned: row.global_pinned,
            active: row.active,
            thinking: row.thinking,
            content_revision: 0,
            read_state: None,
            pending_request_kinds: Vec::new(),
            pending_requests_count: row.pending_requests_count,
            background_task_count: row.background_task_count,
            attached_job: row.attached_job.clone(),
            attached_job_state: row.attached_job_state.clone(),
            attached_job_live_until: row.attached_job_live_until,
        }
    }

    /// Merge the unread/attention fields from a hub attention summary.
    pub fn apply_attention(&mut self, summary: &SessionAttentionSummary) {
        self.active = summary.active;
        self.thinking = summary.thinking;
        self.content_revision = summary.content_revision;
        self.read_state = summary.read_state.clone();
        self.pending_request_kinds = summary.pending_request_kinds.clone();
        self.pending_requests_count = summary.pending_requests_count;
        self.background_task_count = summary.background_task_count;
        self.attached_job = summary.attached_job.clone();
        self.attached_job_state = summary.attached_job_state.clone();
        self.attached_job_live_until = summary.attached_job_live_until;
        if self.lifecycle_state.is_none() {
            self.lifecycle_state = summary
                .metadata
                .as_ref()
                .and_then(|meta| meta.lifecycle_state.clone());
        }
    }

    pub fn archived(&self) -> bool {
        self.lifecycle_state.as_deref() == Some("archived")
    }

    /// Display title: explicit title, then worktree label, then id.
    pub fn display_title(&self) -> String {
        self.title
            .clone()
            .filter(|text| !text.trim().is_empty())
            .or_else(|| {
                self.worktree_label
                    .clone()
                    .filter(|text| !text.trim().is_empty())
            })
            .unwrap_or_else(|| self.id.clone())
    }

    fn display_directory(&self) -> String {
        self.path
            .clone()
            .filter(|text| !text.trim().is_empty())
            .unwrap_or_else(|| "Other".to_string())
    }

    pub fn to_list_row(&self) -> SessionListRow {
        SessionListRow {
            id: self.id.clone(),
            active: self.active,
            thinking: self.thinking,
            pending_requests_count: self.pending_requests_count,
            background_task_count: self.background_task_count,
            pinned: self.pinned,
            global_pinned: self.global_pinned,
            updated_at: self.updated_at,
            has_conversation_content: self.has_conversation_content,
            metadata: Some(SessionListMetadata {
                path: self.path.clone(),
                name: self.title.clone(),
                summary: self
                    .summary
                    .clone()
                    .map(|text| ListSummaryText { text: Some(text) }),
                prompt_title: None,
                agent_session_id: self.agent_session_id.clone(),
                flavor: self.flavor.clone(),
                machine_id: self.machine_id.clone(),
                lifecycle_state: self.lifecycle_state.clone(),
            }),
            attached_job: self.attached_job.clone(),
            attached_job_state: self.attached_job_state.clone(),
            attached_job_live_until: self.attached_job_live_until,
        }
    }

    fn to_attention_summary(&self) -> SessionAttentionSummary {
        SessionAttentionSummary {
            id: self.id.clone(),
            active: self.active,
            thinking: self.thinking,
            content_revision: self.content_revision,
            read_state: self.read_state.clone(),
            pending_request_kinds: self.pending_request_kinds.clone(),
            pending_requests_count: self.pending_requests_count,
            background_task_count: self.background_task_count,
            metadata: Some(berry_protocol::session_attention::SessionMetadataFields {
                lifecycle_state: self.lifecycle_state.clone(),
            }),
            attached_job: self.attached_job.clone(),
            attached_job_state: self.attached_job_state.clone(),
            attached_job_live_until: self.attached_job_live_until,
        }
    }

    fn to_order_fields(&self) -> SessionOrderFields {
        SessionOrderFields {
            id: self.id.clone(),
            created_at: (self.created_at != 0).then_some(self.created_at),
            last_user_message_at: self.last_user_message_at,
            pinned: self.pinned,
            global_pinned: self.global_pinned,
            active: self.active,
            active_at: None,
            updated_at: (self.updated_at != 0).then_some(self.updated_at),
        }
    }

    fn to_group_row(&self) -> SessionGroupRow {
        SessionGroupRow {
            id: self.id.clone(),
            path: self.display_directory(),
            machine_id: self.machine_id.clone(),
            active: self.active,
            pinned: self.pinned || self.global_pinned,
            archived: self.archived(),
            created_at: self.created_at,
            last_user_message_at: self.last_user_message_at,
            active_at: None,
            updated_at: (self.updated_at != 0).then_some(self.updated_at),
        }
    }

    fn to_search_row(&self) -> SessionSearchRow {
        SessionSearchRow {
            id: self.id.clone(),
            title: self.display_title(),
            worktree_label: self.worktree_label.clone().unwrap_or_default(),
            summary: self.summary.clone().unwrap_or_default(),
            flavor: self.flavor.clone().unwrap_or_default(),
            machine: self.machine_id.clone().unwrap_or_default(),
            paths: self.path.clone().into_iter().collect::<Vec<String>>(),
        }
    }
}

/// Parameters controlling the sidebar projection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarParams {
    #[serde(default)]
    pub selected_id: Option<String>,
    #[serde(default)]
    pub search_query: String,
    #[serde(default = "default_sort")]
    pub sort: String,
    #[serde(default)]
    pub active_first: bool,
    #[serde(default = "default_list_status")]
    pub list_status: String,
    #[serde(default)]
    pub working_only: bool,
    #[serde(default = "default_pin_mode")]
    pub pin_in_progress: String,
    #[serde(default)]
    pub now: Option<i64>,
    #[serde(default)]
    pub last_seen_at: i64,
    #[serde(default)]
    pub manual_unread_given: bool,
    #[serde(default)]
    pub manual_unread_at: Option<i64>,
    #[serde(default)]
    pub tail_followed: bool,
    #[serde(default = "default_true")]
    pub group_by_directory: bool,
    #[serde(default)]
    pub archiving: Vec<String>,
    #[serde(default)]
    pub reopening: Vec<String>,
}

fn default_sort() -> String {
    "last-message".to_string()
}

fn default_list_status() -> String {
    "all".to_string()
}

fn default_pin_mode() -> String {
    "off".to_string()
}

fn default_true() -> bool {
    true
}

impl Default for SidebarParams {
    fn default() -> Self {
        Self {
            selected_id: None,
            search_query: String::new(),
            sort: default_sort(),
            active_first: false,
            list_status: default_list_status(),
            working_only: false,
            pin_in_progress: default_pin_mode(),
            now: None,
            last_seen_at: 0,
            manual_unread_given: false,
            manual_unread_at: None,
            tail_followed: false,
            group_by_directory: true,
            archiving: Vec::new(),
            reopening: Vec::new(),
        }
    }
}

/// One highlighted character span in the title (`start`/`end` in Unicode
/// scalar indices).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSpan {
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarRowView {
    pub id: String,
    pub title: String,
    pub directory: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flavor: Option<String>,
    pub pinned: bool,
    pub global_pinned: bool,
    pub archived: bool,
    pub active: bool,
    pub working: bool,
    pub unread: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention: Option<String>,
    pub priority: u32,
    pub in_progress: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_state: Option<String>,
    pub matched: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub title_highlight: Vec<TextSpan>,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_user_message_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarViewModel {
    pub rows: Vec<SidebarRowView>,
    pub groups: Vec<SessionGroup>,
    pub machine_groups: Vec<SessionMachineGroup>,
    pub total: usize,
    pub unread_count: usize,
    pub attention_count: usize,
}

fn attention_priority(kind: Option<AttentionKind>, job_state: Option<&str>, working: bool) -> u32 {
    let mut priority = match kind {
        Some(AttentionKind::Permission) => 100,
        Some(AttentionKind::Input) => 90,
        Some(AttentionKind::Unread) => 50,
        Some(AttentionKind::Background) => 40,
        _ => 0,
    };
    if job_state == Some("live") {
        priority = priority.max(80);
    } else if job_state == Some("stale") {
        priority = priority.max(20);
    }
    if working {
        priority = priority.max(30);
    }
    priority
}

/// Highlight spans for every plain search token in `text` (case-insensitive,
/// char indices). Wildcard patterns return no spans.
pub fn highlight_spans(text: &str, query: &str) -> Vec<TextSpan> {
    let trimmed = query.trim().to_lowercase();
    if trimmed.is_empty() || trimmed.contains('*') || trimmed.contains('?') {
        return Vec::new();
    }
    let tokens = tokenize_search_query(&trimmed);
    if tokens.is_empty() {
        return Vec::new();
    }
    let lower = text.to_lowercase();
    let mut spans: Vec<TextSpan> = Vec::new();
    for token in tokens {
        if token.is_empty() {
            continue;
        }
        let mut from = 0usize;
        while let Some(found) = lower[from..].find(&token) {
            let start_byte = from + found;
            let end_byte = start_byte + token.len();
            let start = lower[..start_byte].chars().count();
            let end = lower[..end_byte].chars().count();
            if spans.last().is_some_and(|prev| start < prev.end) {
                if let Some(last) = spans.last_mut() {
                    last.end = last.end.max(end);
                }
            } else {
                spans.push(TextSpan { start, end });
            }
            from = end_byte;
            if from >= lower.len() {
                break;
            }
        }
    }
    spans.sort_by_key(|span| span.start);
    spans
}

impl SidebarViewModel {
    /// Build the sidebar view model from session rows and parameters.
    pub fn build(rows: &[SidebarSessionRow], params: &SidebarParams) -> Self {
        let by_id: HashMap<&str, &SidebarSessionRow> =
            rows.iter().map(|row| (row.id.as_str(), row)).collect();
        let list_rows: Vec<SessionListRow> =
            rows.iter().map(SidebarSessionRow::to_list_row).collect();

        // 1. Dedup + drop empty draft stubs (shared list rules).
        let mut ids = prepare_sidebar_session_ids(&list_rows, params.selected_id.as_deref());

        // 2. Status / working lenses.
        let lens: HashSet<String> = if params.working_only {
            filter_working_session_ids(&list_rows, params.selected_id.as_deref())
                .into_iter()
                .collect()
        } else if params.list_status != "all" {
            filter_session_ids_for_list_status(
                &list_rows,
                &params.list_status,
                params.selected_id.as_deref(),
            )
            .into_iter()
            .collect()
        } else {
            ids.iter().cloned().collect()
        };
        ids.retain(|id| lens.contains(id));

        // 3. Search filtering + relevance scores.
        let search_rows: Vec<SessionSearchRow> =
            rows.iter().map(SidebarSessionRow::to_search_row).collect();
        let index = build_session_search_index(&search_rows, &params.search_query);
        let scores: HashMap<&str, f64> = index
            .scores
            .iter()
            .map(|entry| (entry.id.as_str(), entry.score))
            .collect();
        let matched: HashSet<&str> = index.matched_ids.iter().map(String::as_str).collect();
        let has_query = !params.search_query.trim().is_empty();
        if has_query {
            ids.retain(|id| matched.contains(id.as_str()));
        }

        // 4. Per-row attention / unread / job verdicts.
        let manual = if !params.manual_unread_given {
            ManualUnreadOverride::FromState
        } else if params.manual_unread_at.is_some() {
            ManualUnreadOverride::Marked
        } else {
            ManualUnreadOverride::None
        };
        let pin_mode = PinInProgressMode::from_str(&params.pin_in_progress);
        let now = params.now.unwrap_or(0);
        let mut views: Vec<SidebarRowView> = Vec::with_capacity(ids.len());
        for id in &ids {
            let Some(row) = by_id.get(id.as_str()).copied() else {
                continue;
            };
            let summary = row.to_attention_summary();
            let title = row.display_title();
            let unread =
                session_is_unread(&summary, params.last_seen_at, manual, params.tail_followed);
            let attention = classify_session_attention(
                &summary,
                params.last_seen_at,
                manual,
                params.tail_followed,
            );
            let job_state = session_job_state(&summary, params.now).map(JobPrimaryStateExt::as_str);
            let working = row.active && (row.thinking || row.background_task_count > 0);
            let in_progress =
                params.now.is_some() && is_pinned_in_progress_session(&summary, pin_mode, now);
            let priority = attention_priority(attention, job_state, working);
            views.push(SidebarRowView {
                id: row.id.clone(),
                title: title.clone(),
                directory: row.display_directory(),
                machine_id: row.machine_id.clone(),
                flavor: row.flavor.clone(),
                pinned: row.pinned,
                global_pinned: row.global_pinned,
                archived: row.archived(),
                active: row.active,
                working,
                unread,
                attention: attention.map(|kind| kind.as_str().to_string()),
                priority,
                in_progress,
                job_state: job_state.map(str::to_string),
                matched: has_query && matched.contains(row.id.as_str()),
                score: scores.get(row.id.as_str()).copied(),
                title_highlight: if has_query {
                    highlight_spans(&title, &params.search_query)
                } else {
                    Vec::new()
                },
                updated_at: row.updated_at,
                last_user_message_at: row.last_user_message_at,
                group_key: None,
                summary: row.summary.clone(),
            });
        }

        // 5. Ordering: in-progress pin > search relevance > shared row order.
        let order_fields: HashMap<String, SessionOrderFields> = rows
            .iter()
            .map(|row| (row.id.clone(), row.to_order_fields()))
            .collect();
        views.sort_by(|a, b| {
            if a.in_progress != b.in_progress {
                return if a.in_progress {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Greater
                };
            }
            if has_query {
                let score_a = a.score.unwrap_or(0.0);
                let score_b = b.score.unwrap_or(0.0);
                let by_score = score_b
                    .partial_cmp(&score_a)
                    .unwrap_or(std::cmp::Ordering::Equal);
                if by_score != std::cmp::Ordering::Equal {
                    return by_score;
                }
            }
            let a_fields = order_fields.get(&a.id).cloned().unwrap_or_default();
            let b_fields = order_fields.get(&b.id).cloned().unwrap_or_default();
            let order = if params.sort == "summary" {
                compare_session_summaries(&a_fields, &b_fields)
            } else {
                compare_session_rows(&a_fields, &b_fields, &params.sort, params.active_first)
            };
            order
                .cmp(&0)
                .then_with(|| b.priority.cmp(&a.priority))
                .then_with(|| a.id.cmp(&b.id))
        });

        // 6. Directory / machine grouping.
        let group_rows: Vec<SessionGroupRow> = rows
            .iter()
            .filter(|row| ids.contains(&row.id))
            .map(SidebarSessionRow::to_group_row)
            .collect();
        let archiving: HashSet<String> = params.archiving.iter().cloned().collect();
        let reopening: HashSet<String> = params.reopening.iter().cloned().collect();
        let groups = group_session_rows(
            &group_rows,
            &params.sort,
            params.active_first,
            &archiving,
            &reopening,
        );
        let machine_groups = group_session_machines(&groups);
        let group_by_id: HashMap<String, String> = groups
            .iter()
            .flat_map(|group| {
                group
                    .session_ids
                    .iter()
                    .map(move |id| (id.clone(), group.key.clone()))
            })
            .collect();
        for row in &mut views {
            row.group_key = group_by_id.get(&row.id).cloned();
        }
        if params.group_by_directory && !has_query {
            let position: HashMap<String, usize> = groups
                .iter()
                .flat_map(|group| group.session_ids.iter().cloned())
                .enumerate()
                .map(|(index, id)| (id, index))
                .collect();
            views.sort_by_key(|row| position.get(&row.id).copied().unwrap_or(usize::MAX));
        }

        let unread_count = views.iter().filter(|row| row.unread).count();
        let attention_count = views.iter().filter(|row| row.attention.is_some()).count();
        let total = views.len();
        Self {
            rows: views,
            groups,
            machine_groups,
            total,
            unread_count,
            attention_count,
        }
    }
}

struct JobPrimaryStateExt;

impl JobPrimaryStateExt {
    fn as_str(state: berry_protocol::session_attention::JobPrimaryState) -> &'static str {
        state.as_str()
    }
}
