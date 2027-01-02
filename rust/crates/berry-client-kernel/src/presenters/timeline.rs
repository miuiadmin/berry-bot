//! `TimelineRenderModel` (W1-07 ①) and the incremental `TimelinePatch`.
//!
//! The model turns a [`SessionView`] into an ordered, stable `RenderItem[]`
//! (the single contract Web/Android/iOS render) and keeps it up to date by
//! emitting strongly-typed [`TimelinePatch`] operations aligned to the
//! reducer's event `seq`:
//!
//! * streaming deltas travel as {@link TimelinePatchOp::AppendText} (only the
//!   delta + row hash, never the whole tree);
//! * one changed card travels as one `UpsertItem` / `ToolInline` / `Streaming`;
//! * removed rows travel as `RemoveItem`;
//! * `Usage` / `Status` carry the side-channel projections;
//! * `Reset` + `resync: true` asks the shell to wait for a fresh snapshot.
//!
//! Folding rules: consecutive thinking messages collapse into one row, main
//! agent tools fold into a `tool_group:main` header (subagent tools nest
//! under their `subagent:<agentId>` row), and `rowKey`/`rowHash` are stable
//! (64-bit FNV-1a over the canonical JSON of the item without `rowHash`).

use std::collections::{HashMap, HashSet};

use berry_protocol::{
    BackgroundTaskRecord, BerryEvent, EventCursor, GoalRecord, PermissionRequestRecord, PlanRecord,
    QuestionRecord, SessionStatus, StreamKind, SubagentRecord, ToolCallRecord, ToolStatus,
    UsageRecord, WorkflowRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{is_empty_vec, is_false};
use crate::state::{
    ClientState, CompactionItem, DiffArtifact, ErrorEntry, FileArtifact, MessageKind, MessageRole,
    NoticeItem, StateChange, StreamBuffer, apply_event,
};
use crate::view::SessionView;

/// Lightweight projection of one reducer [`StateChange`] that the incremental
/// timeline patch actually reacts to.
///
/// Keeping this separate from `StateChange` means the Wasm shell can feed
/// `StateChange[]` JSON through a tiny hand-written scanner instead of
/// deserializing the whole ~50-variant enum (and its nested records) into
/// Wasm (W1-02/W1-07 size budget).
#[derive(Debug, Clone, PartialEq)]
pub enum TimelineChange {
    NeedsResync {
        reason: String,
    },
    StreamDelta {
        stream_id: String,
        offset: u64,
        delta: String,
        revision: u64,
    },
    ToolUpdated {
        call_id: String,
    },
    UsageChanged,
    RateLimitChanged {
        info: Value,
    },
    UsageRoundSummary {
        summary: Value,
    },
    StreamDesync,
    Other,
}

impl TimelineChange {
    /// Project a typed reducer change into the minimal signal.
    pub fn from_state_change(change: &StateChange) -> Self {
        match change {
            StateChange::NeedsResync { reason, .. } => Self::NeedsResync {
                reason: reason.clone(),
            },
            StateChange::StreamDelta {
                stream_id,
                offset,
                delta,
                revision,
                ..
            } => Self::StreamDelta {
                stream_id: stream_id.clone(),
                offset: *offset,
                delta: delta.clone(),
                revision: *revision,
            },
            StateChange::ToolUpdated { call_id, .. } => Self::ToolUpdated {
                call_id: call_id.clone(),
            },
            StateChange::UsageChanged { .. } => Self::UsageChanged,
            StateChange::RateLimitChanged { info, .. } => {
                Self::RateLimitChanged { info: info.clone() }
            }
            StateChange::UsageRoundSummary { summary, .. } => Self::UsageRoundSummary {
                summary: summary.clone(),
            },
            StateChange::StreamDesync { .. } => Self::StreamDesync,
            _ => Self::Other,
        }
    }
}

/// Contract version of the `RenderItem[]` payload.
pub const TIMELINE_RENDER_CONTRACT: u32 = 1;

/// Kind of one [`RenderItem`] (shared `RenderItem[]` contract).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RenderItemKind {
    UserMessage,
    AssistantMessage,
    Thinking,
    ToolGroup,
    Tool,
    Subagent,
    Workflow,
    Background,
    Plan,
    Goal,
    Permission,
    Question,
    Notice,
    Error,
    Compaction,
    File,
    Diff,
}

/// One rendered timeline row. `rowHash` changes whenever anything the shell
/// draws for this row changes; the incremental patch uses it to decide whether
/// a row needs an upsert at all.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderItem {
    pub row_key: String,
    pub row_hash: String,
    pub kind: RenderItemKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub streaming: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_row_key: Option<String>,
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub child_keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
}

impl RenderItem {
    fn new(row_key: impl Into<String>, kind: RenderItemKind) -> Self {
        Self {
            row_key: row_key.into(),
            row_hash: String::new(),
            kind,
            title: None,
            text: None,
            role: None,
            streaming: false,
            status: None,
            turn_id: None,
            seq: None,
            timestamp: None,
            stream_id: None,
            call_id: None,
            tool_kind: None,
            agent_id: None,
            workflow_id: None,
            parent_row_key: None,
            child_keys: Vec::new(),
            data: None,
            meta: None,
        }
    }

    /// Recompute `rowHash` from the row content (ignoring `rowHash` itself).
    pub fn finalize(&mut self) {
        self.row_hash = row_hash_of(self);
    }
}

/// Hash of a row with `rowHash` cleared.
pub fn row_hash_of(item: &RenderItem) -> String {
    let mut copy = item.clone();
    copy.row_hash.clear();
    super::stable_hash(&copy)
}

// Reuse the same compact JSON serializer already instantiated for the wire
// types (instead of adding a second serde_json `Value` serializer per record
// type); the parsed `Value` is byte-identical.
fn json_value<T: Serialize>(value: &T) -> Option<Value> {
    serde_json::to_string(value)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
}

fn enum_wire<T: Serialize>(value: &T) -> Option<String> {
    serde_json::to_string(value)
        .ok()
        .map(|text| text.trim_matches('"').to_string())
}

fn value_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Object(map) => map
            .get("text")
            .or_else(|| map.get("content"))
            .and_then(Value::as_str)
            .map(str::to_string),
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().filter_map(value_text).collect();
            (!parts.is_empty()).then(|| parts.join("\n"))
        }
        _ => None,
    }
}

fn stream_kind_wire(kind: StreamKind) -> &'static str {
    match kind {
        StreamKind::Reasoning => "reasoning",
        _ => "text",
    }
}

fn tool_row(tool: &ToolCallRecord, parent: Option<String>) -> RenderItem {
    let mut row = RenderItem::new(format!("tool:{}", tool.call_id), RenderItemKind::Tool);
    row.title = tool
        .title
        .clone()
        .or_else(|| tool.name.clone())
        .or_else(|| tool.native_name.clone());
    row.text = tool
        .error
        .clone()
        .or_else(|| tool.output.as_ref().and_then(value_text));
    row.status = enum_wire(&tool.status);
    row.call_id = Some(tool.call_id.clone());
    row.tool_kind = enum_wire(&tool.kind);
    row.agent_id = tool.agent_id.clone();
    row.parent_row_key = parent;
    row.timestamp = tool.started_at.or(tool.completed_at);
    row.meta = Some(json!({
        "startedAt": tool.started_at,
        "completedAt": tool.completed_at,
        "durationMs": tool.duration_ms,
        "exitCode": tool.exit_code,
        "progress": tool.progress,
        "scope": tool.scope,
    }));
    row.data = json_value(tool);
    row
}

fn build_rows(view: &SessionView, window: Option<usize>) -> Vec<RenderItem> {
    let mut rows: Vec<RenderItem> = Vec::new();

    // 1. Finalized messages; consecutive thinking blocks merge into one row.
    let mut thinking_row: Option<usize> = None;
    for message in &view.messages {
        if message.kind == MessageKind::Thinking
            && let Some(index) = thinking_row
        {
            let row = &mut rows[index];
            let text = row.text.get_or_insert_with(String::new);
            if !text.is_empty() && !message.text.is_empty() {
                text.push_str("\n\n");
            }
            text.push_str(&message.text);
            let meta = row.meta.get_or_insert_with(|| json!({"itemIds": []}));
            if let Some(ids) = meta.get_mut("itemIds").and_then(Value::as_array_mut) {
                ids.push(Value::String(message.id.clone()));
            }
            row.finalize();
            continue;
        }
        let kind = match (message.kind, message.role) {
            (MessageKind::Thinking, _) => RenderItemKind::Thinking,
            (MessageKind::Message, MessageRole::User) => RenderItemKind::UserMessage,
            (MessageKind::Message, _) => RenderItemKind::AssistantMessage,
        };
        let key = if kind == RenderItemKind::Thinking {
            format!("thinking:{}", message.id)
        } else {
            format!("msg:{}", message.id)
        };
        let mut row = RenderItem::new(key, kind);
        row.role = Some(message.role.as_str().to_string());
        row.text = Some(message.text.clone());
        row.turn_id = message.turn_id.clone();
        row.seq = message.seq;
        row.timestamp = message.timestamp;
        row.stream_id = message.stream_id.clone();
        if kind == RenderItemKind::Thinking {
            row.meta = Some(json!({"itemIds": [message.id.clone()]}));
            row.finalize();
            let index = rows.len();
            rows.push(row);
            thinking_row = Some(index);
            continue;
        }
        thinking_row = None;
        row.finalize();
        rows.push(row);
    }

    // 2. In-flight streams (sorted by streamId for determinism).
    let mut streams: Vec<&StreamBuffer> = view.streams.iter().collect();
    streams.sort_by(|a, b| a.stream_id.cmp(&b.stream_id));
    for stream in streams {
        let kind = if matches!(stream.kind, StreamKind::Reasoning) {
            RenderItemKind::Thinking
        } else {
            RenderItemKind::AssistantMessage
        };
        let mut row = RenderItem::new(format!("stream:{}", stream.stream_id), kind);
        row.role = Some("assistant".to_string());
        row.text = Some(stream.text.clone());
        row.streaming = true;
        row.stream_id = Some(stream.stream_id.clone());
        row.turn_id = stream.turn_id.clone();
        row.seq = stream.seq;
        if stream.needs_resync {
            row.status = Some("needs_resync".to_string());
        }
        row.meta = Some(json!({
            "streamKind": stream_kind_wire(stream.kind),
            "offset": stream.offset,
            "revision": stream.revision,
        }));
        row.finalize();
        rows.push(row);
    }

    // 3. Tools: main-agent run folds into one toolGroup; subagent tools nest
    //    under their subagent card.
    let mut main_tools: Vec<&ToolCallRecord> = Vec::new();
    let mut subagent_tools: HashMap<&str, Vec<&ToolCallRecord>> = HashMap::new();
    for tool in &view.tools {
        match tool.agent_id.as_deref().filter(|id| !id.trim().is_empty()) {
            Some(agent_id) => subagent_tools.entry(agent_id).or_default().push(tool),
            None => main_tools.push(tool),
        }
    }
    if !main_tools.is_empty() {
        let children: Vec<String> = main_tools
            .iter()
            .map(|tool| format!("tool:{}", tool.call_id))
            .collect();
        let mut group = RenderItem::new("tool_group:main", RenderItemKind::ToolGroup);
        group.child_keys = children;
        group.meta = Some(json!({"count": main_tools.len()}));
        group.finalize();
        rows.push(group);
        for tool in &main_tools {
            let mut row = tool_row(tool, None);
            row.finalize();
            rows.push(row);
        }
    }

    let mut subagents: Vec<&SubagentRecord> = view.subagents.iter().collect();
    subagents.sort_by(|a, b| a.agent_id.cmp(&b.agent_id));
    for subagent in subagents {
        let child_tools = subagent_tools
            .get(subagent.agent_id.as_str())
            .cloned()
            .unwrap_or_default();
        let parent_key = format!("subagent:{}", subagent.agent_id);
        let mut row = RenderItem::new(parent_key.clone(), RenderItemKind::Subagent);
        row.title = subagent
            .title
            .clone()
            .or_else(|| subagent.name.clone())
            .or_else(|| subagent.agent_type.clone());
        row.text = subagent
            .live_text
            .clone()
            .or_else(|| subagent.result.clone());
        row.status = Some(subagent.status.clone());
        row.agent_id = Some(subagent.agent_id.clone());
        row.turn_id = subagent.turn_id.clone();
        row.timestamp = subagent.started_at;
        row.child_keys = child_tools
            .iter()
            .map(|tool| format!("tool:{}", tool.call_id))
            .collect();
        row.data = json_value(subagent);
        row.finalize();
        rows.push(row);
        for tool in child_tools {
            let mut tool_entry = tool_row(tool, Some(parent_key.clone()));
            tool_entry.finalize();
            rows.push(tool_entry);
        }
    }

    // 4. Workflows.
    let mut workflows: Vec<&WorkflowRecord> = view.workflows.iter().collect();
    workflows.sort_by(|a, b| {
        a.started_at
            .unwrap_or(i64::MAX)
            .cmp(&b.started_at.unwrap_or(i64::MAX))
            .then_with(|| a.workflow_id.cmp(&b.workflow_id))
    });
    for workflow in workflows {
        let mut row = RenderItem::new(
            format!("workflow:{}", workflow.workflow_id),
            RenderItemKind::Workflow,
        );
        row.title = workflow
            .name
            .clone()
            .or_else(|| workflow.description.clone());
        row.text = workflow
            .return_value
            .clone()
            .or_else(|| workflow.error.clone());
        row.status = (!workflow.status.is_empty()).then(|| workflow.status.clone());
        row.workflow_id = Some(workflow.workflow_id.clone());
        row.turn_id = workflow.turn_id.clone();
        row.timestamp = workflow.started_at.or(workflow.updated_at);
        row.data = json_value(workflow);
        row.finalize();
        rows.push(row);
    }

    // 5. Background tasks.
    let mut background: Vec<&BackgroundTaskRecord> = view.background.iter().collect();
    background.sort_by(|a, b| a.task_id.cmp(&b.task_id));
    for task in background {
        let mut row = RenderItem::new(
            format!("background:{}", task.task_id),
            RenderItemKind::Background,
        );
        row.title = task
            .label
            .clone()
            .or_else(|| task.description.clone())
            .or_else(|| task.command.clone());
        row.text = task.result.clone();
        row.status = (!task.status.is_empty()).then(|| task.status.clone());
        row.turn_id = task.turn_id.clone();
        row.timestamp = task.started_at.or(task.settled_at);
        row.data = json_value(task);
        row.finalize();
        rows.push(row);
    }

    // 6. Plan / goal cards.
    if let Some(plan) = &view.plan {
        rows.push(plan_row(plan));
    }
    if let Some(goal) = &view.goal {
        rows.push(goal_row(goal));
    }

    // 7. Pending permissions / questions.
    let mut permissions: Vec<&PermissionRequestRecord> = view.pending_permissions.iter().collect();
    permissions.sort_by(|a, b| a.request_id.cmp(&b.request_id));
    for request in permissions {
        let mut row = RenderItem::new(
            format!("permission:{}", request.request_id),
            RenderItemKind::Permission,
        );
        row.title = request
            .title
            .clone()
            .or_else(|| request.kind.clone())
            .or_else(|| request.tool_call_id.clone());
        row.text = request.description.clone();
        row.status = Some("pending".to_string());
        row.call_id = request.tool_call_id.clone();
        row.turn_id = request.turn_id.clone();
        row.data = json_value(request);
        row.finalize();
        rows.push(row);
    }
    let mut questions: Vec<&QuestionRecord> = view.questions.iter().collect();
    questions.sort_by(|a, b| a.request_id.cmp(&b.request_id));
    for question in questions {
        let mut row = RenderItem::new(
            format!("question:{}", question.request_id),
            RenderItemKind::Question,
        );
        row.title = question.title.clone().or_else(|| question.prompt.clone());
        row.text = question.prompt.clone();
        row.status = Some("pending".to_string());
        row.call_id = question.tool_call_id.clone();
        row.turn_id = question.turn_id.clone();
        row.data = json_value(question);
        row.finalize();
        rows.push(row);
    }

    // 8. Notices / errors / compactions.
    for notice in &view.notices {
        rows.push(notice_row(notice));
    }
    for (index, entry) in view.errors.iter().enumerate() {
        rows.push(error_row(entry, index));
    }
    for compaction in &view.compactions {
        rows.push(compaction_row(compaction));
    }

    // 9. File / diff artifact cards.
    for file in &view.files {
        rows.push(file_row(file));
    }
    for (index, diff) in view.diffs.iter().enumerate() {
        rows.push(diff_row(diff, index));
    }

    // Window dedup: keep the newest `max` rows (tail), never duplicates.
    if let Some(max) = window
        && max > 0
        && rows.len() > max
    {
        rows.drain(0..rows.len() - max);
    }
    rows
}

fn plan_row(plan: &PlanRecord) -> RenderItem {
    let mut row = RenderItem::new(format!("plan:{}", plan.plan_id), RenderItemKind::Plan);
    row.title = plan.kind.clone().or_else(|| Some("plan".to_string()));
    row.text = plan.explanation.clone().or_else(|| plan.markdown.clone());
    row.status = plan.status.clone();
    row.turn_id = plan.turn_id.clone();
    row.timestamp = plan.updated_at;
    row.data = json_value(plan);
    row.finalize();
    row
}

fn goal_row(goal: &GoalRecord) -> RenderItem {
    let mut row = RenderItem::new(format!("goal:{}", goal.goal_id), RenderItemKind::Goal);
    row.title = Some(goal.objective.clone());
    row.status = enum_wire(&goal.status);
    row.turn_id = goal.turn_id.clone();
    row.timestamp = goal.updated_at.or(goal.created_at);
    row.data = json_value(goal);
    row.finalize();
    row
}

fn notice_row(notice: &NoticeItem) -> RenderItem {
    let mut row = RenderItem::new(format!("notice:{}", notice.id), RenderItemKind::Notice);
    row.title = notice.title.clone().or_else(|| notice.code.clone());
    row.text = notice
        .message
        .clone()
        .or_else(|| notice.description.clone());
    row.status = notice.severity.clone();
    row.turn_id = notice.turn_id.clone();
    row.seq = notice.seq;
    row.timestamp = notice.timestamp;
    row.data = json_value(notice);
    row.finalize();
    row
}

fn error_row(entry: &ErrorEntry, index: usize) -> RenderItem {
    let id = if entry.error.id.trim().is_empty() {
        format!("idx{index}")
    } else {
        entry.error.id.clone()
    };
    let mut row = RenderItem::new(format!("error:{id}"), RenderItemKind::Error);
    row.title = Some(entry.error.kind.clone());
    row.text = Some(entry.error.message.clone());
    row.status = Some(if entry.resolved {
        "resolved".to_string()
    } else {
        "unresolved".to_string()
    });
    row.seq = entry.seq;
    row.timestamp = entry.timestamp;
    row.data = json_value(entry);
    row.finalize();
    row
}

fn compaction_row(compaction: &CompactionItem) -> RenderItem {
    let mut row = RenderItem::new(
        format!("compaction:{}", compaction.id),
        RenderItemKind::Compaction,
    );
    row.text = compaction
        .summary
        .clone()
        .or_else(|| compaction.error.clone());
    row.status = Some(compaction.status.clone());
    row.seq = compaction.seq;
    row.timestamp = compaction.timestamp.or(compaction.started_at);
    row.data = json_value(compaction);
    row.finalize();
    row
}

fn file_row(file: &FileArtifact) -> RenderItem {
    let mut row = RenderItem::new(format!("file:{}", file.file_id), RenderItemKind::File);
    row.title = Some(file.filename.clone());
    row.text = file.caption.clone().or_else(|| file.title.clone());
    row.turn_id = file.turn_id.clone();
    row.timestamp = file.timestamp;
    row.meta = Some(json!({
        "mimeType": file.mime_type,
        "size": file.size,
        "sha256": file.sha256,
        "expiresAt": file.expires_at,
        "callId": file.call_id,
    }));
    row.data = json_value(file);
    row.finalize();
    row
}

fn diff_row(diff: &DiffArtifact, index: usize) -> RenderItem {
    let id = diff
        .call_id
        .clone()
        .or_else(|| diff.path.clone())
        .unwrap_or_else(|| format!("idx{index}"));
    let mut row = RenderItem::new(format!("diff:{id}"), RenderItemKind::Diff);
    row.title = diff.path.clone();
    row.text = diff.diff.clone();
    row.turn_id = diff.turn_id.clone();
    row.timestamp = diff.timestamp;
    row.call_id = diff.call_id.clone();
    row.data = json_value(diff);
    row.finalize();
    row
}

// ---------------------------------------------------------------------------
// Incremental patch
// ---------------------------------------------------------------------------

/// One strongly-typed incremental operation over the shell's `RenderItem[]`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum TimelinePatchOp {
    /// Streaming delta: append `delta` to one existing row and accept its new
    /// `rowHash`; `offset`/`revision` are the stream buffer counters.
    AppendText {
        row_key: String,
        delta: String,
        offset: u64,
        revision: u64,
        row_hash: String,
    },
    /// Replace (or insert) one complete row.
    UpsertItem { item: RenderItem },
    /// Drop one row by key.
    RemoveItem { row_key: String },
    /// Inline tool update: one changed tool row only (`callId` identifies it).
    ToolInline { call_id: String, item: RenderItem },
    /// Streaming baseline (snapshot / newly started stream) for one row.
    Streaming { item: RenderItem },
    /// Usage / rate-limit side channel update.
    Usage {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<UsageRecord>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rate_limit: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        round_summary: Option<Value>,
    },
    /// Unified session status snapshot delta.
    Status { status: Box<SessionStatus> },
    /// Clear the shell timeline; wait for the next snapshot / upserts.
    Reset {
        epoch: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

impl PartialEq for TimelinePatchOp {
    fn eq(&self, other: &Self) -> bool {
        serde_json::to_value(self).ok() == serde_json::to_value(other).ok()
    }
}

/// Strongly-typed incremental timeline patch aligned to the reducer event seq.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelinePatch {
    pub session_id: String,
    pub epoch: i64,
    /// Last applied session `lastSeq` (event `seq`).
    pub head_seq: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<EventCursor>,
    /// True when the shell must reset and wait for a fresh snapshot.
    #[serde(default, skip_serializing_if = "is_false")]
    pub resync: bool,
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub ops: Vec<TimelinePatchOp>,
}

impl TimelinePatch {
    pub fn is_empty(&self) -> bool {
        self.ops.is_empty() && !self.resync
    }

    /// Replay this patch onto a shell's row list (also used by tests to prove
    /// incremental patches converge to the full model).
    pub fn apply_to_rows(&self, rows: &mut Vec<RenderItem>) {
        for op in &self.ops {
            match op {
                TimelinePatchOp::Reset { .. } => rows.clear(),
                TimelinePatchOp::RemoveItem { row_key } => {
                    rows.retain(|row| row.row_key != *row_key);
                }
                TimelinePatchOp::UpsertItem { item }
                | TimelinePatchOp::ToolInline { item, .. }
                | TimelinePatchOp::Streaming { item } => {
                    match rows.iter_mut().find(|row| row.row_key == item.row_key) {
                        Some(existing) => *existing = item.clone(),
                        None => rows.push(item.clone()),
                    }
                }
                TimelinePatchOp::AppendText {
                    row_key,
                    delta,
                    offset,
                    revision,
                    row_hash,
                } => {
                    if let Some(row) = rows.iter_mut().find(|row| row.row_key == *row_key) {
                        row.text.get_or_insert_with(String::new).push_str(delta);
                        if let Some(meta) = row.meta.as_mut().and_then(Value::as_object_mut) {
                            meta.insert("offset".to_string(), json!(offset));
                            meta.insert("revision".to_string(), json!(revision));
                        }
                        row.row_hash = row_hash.clone();
                    }
                }
                TimelinePatchOp::Usage { .. } | TimelinePatchOp::Status { .. } => {}
            }
        }
    }
}

/// Incremental `RenderItem[]` model for one session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineRenderModel {
    pub session_id: String,
    pub epoch: i64,
    pub head_seq: i64,
    #[serde(default)]
    pub cursor: Option<EventCursor>,
    #[serde(default)]
    pub window: Option<usize>,
    #[serde(default)]
    pub rows: Vec<RenderItem>,
    #[serde(skip)]
    status_json: String,
}

impl TimelineRenderModel {
    /// An empty model seeded before the first event of a session (used when
    /// live events arrive before any snapshot/model was created).
    pub fn empty(session_id: impl Into<String>, window: Option<usize>) -> Self {
        Self {
            session_id: session_id.into(),
            epoch: 0,
            head_seq: 0,
            cursor: None,
            window,
            rows: Vec::new(),
            status_json: String::new(),
        }
    }

    /// Build the full model from a session view (initial snapshot).
    pub fn from_view(view: &SessionView, window: Option<usize>) -> Self {
        Self {
            session_id: view.session_id.clone(),
            epoch: view.epoch,
            head_seq: view.last_seq,
            cursor: view.cursor,
            window,
            rows: build_rows(view, window),
            status_json: status_signature(&view.status),
        }
    }

    /// Apply one reducer event to the client state and return the incremental
    /// patch for this session (`headSeq` is the event's seq). Events for other
    /// sessions yield an empty patch.
    pub fn apply_event(&mut self, state: &mut ClientState, event: &BerryEvent) -> TimelinePatch {
        let changes = apply_event(state, event);
        if event.session_id != self.session_id {
            return self.empty_patch();
        }
        let Some(session) = state.sessions.get(&self.session_id) else {
            return self.empty_patch();
        };
        let view = session.to_view();
        self.apply_changes(&view, &changes)
    }

    fn empty_patch(&self) -> TimelinePatch {
        TimelinePatch {
            session_id: self.session_id.clone(),
            epoch: self.epoch,
            head_seq: self.head_seq,
            cursor: self.cursor,
            resync: false,
            ops: Vec::new(),
        }
    }

    /// Apply the reducer's changes (against the already-updated `view`) and
    /// return only what changed. Never resends unchanged rows.
    pub fn apply_changes(&mut self, view: &SessionView, changes: &[StateChange]) -> TimelinePatch {
        let events: Vec<TimelineChange> = changes
            .iter()
            .map(TimelineChange::from_state_change)
            .collect();
        self.apply_change_events(view, &events)
    }

    /// Apply lightweight change signals (see [`TimelineChange`]). Used by the
    /// Wasm shell with a hand-parsed `StateChange[]` stream.
    pub fn apply_change_events(
        &mut self,
        view: &SessionView,
        changes: &[TimelineChange],
    ) -> TimelinePatch {
        if changes.is_empty() {
            self.sync_meta(view);
            return self.empty_patch();
        }

        let mut ops: Vec<TimelinePatchOp> = Vec::new();
        let previous_epoch = self.epoch;
        let epoch_changed = view.epoch != previous_epoch;
        if epoch_changed {
            ops.push(TimelinePatchOp::Reset {
                epoch: view.epoch,
                reason: Some("epoch_changed".to_string()),
            });
            self.rows.clear();
        }

        let mut dirty = epoch_changed;
        let mut resync_reason: Option<String> = None;
        let mut usage_touched = false;
        let mut rate_limit_update: Option<Value> = None;
        let mut round_summary_update: Option<Value> = None;
        let mut tool_changed: HashSet<String> = HashSet::new();

        for change in changes {
            match change {
                TimelineChange::NeedsResync { reason } => {
                    resync_reason = Some(reason.clone());
                }
                TimelineChange::StreamDelta {
                    stream_id,
                    offset,
                    delta,
                    revision,
                } => {
                    if let Some(index) = self.rows.iter().position(|row| {
                        row.streaming && row.stream_id.as_deref() == Some(stream_id)
                    }) {
                        let row = &mut self.rows[index];
                        row.text.get_or_insert_with(String::new).push_str(delta);
                        if let Some(meta) = row.meta.as_mut().and_then(Value::as_object_mut) {
                            meta.insert("offset".to_string(), json!(offset));
                            meta.insert("revision".to_string(), json!(revision));
                        }
                        row.finalize();
                        ops.push(TimelinePatchOp::AppendText {
                            row_key: row.row_key.clone(),
                            delta: delta.clone(),
                            offset: *offset,
                            revision: *revision,
                            row_hash: row.row_hash.clone(),
                        });
                    } else {
                        dirty = true;
                    }
                }
                TimelineChange::ToolUpdated { call_id } => {
                    tool_changed.insert(call_id.clone());
                    dirty = true;
                }
                TimelineChange::UsageChanged => {
                    usage_touched = true;
                }
                TimelineChange::RateLimitChanged { info } => {
                    rate_limit_update = Some(info.clone());
                }
                TimelineChange::UsageRoundSummary { summary } => {
                    round_summary_update = Some(summary.clone());
                }
                TimelineChange::StreamDesync => {
                    dirty = true;
                }
                TimelineChange::Other => {
                    dirty = true;
                }
            }
        }

        if let Some(reason) = resync_reason {
            self.rows.clear();
            ops.push(TimelinePatchOp::Reset {
                epoch: view.epoch,
                reason: Some(reason),
            });
            self.sync_meta(view);
            self.status_json = status_signature(&view.status);
            return TimelinePatch {
                session_id: view.session_id.clone(),
                epoch: view.epoch,
                head_seq: view.last_seq,
                cursor: view.cursor,
                resync: true,
                ops,
            };
        }

        if dirty {
            let new_rows = build_rows(view, self.window);
            let old_by_key: HashMap<&str, &RenderItem> = self
                .rows
                .iter()
                .map(|row| (row.row_key.as_str(), row))
                .collect();
            let new_keys: HashSet<&str> = new_rows.iter().map(|row| row.row_key.as_str()).collect();

            if !epoch_changed {
                for old in &self.rows {
                    if !new_keys.contains(old.row_key.as_str()) {
                        ops.push(TimelinePatchOp::RemoveItem {
                            row_key: old.row_key.clone(),
                        });
                    }
                }
            }
            for row in &new_rows {
                let unchanged = old_by_key
                    .get(row.row_key.as_str())
                    .is_some_and(|old| old.row_hash == row.row_hash);
                if unchanged {
                    continue;
                }
                let op = match row.kind {
                    RenderItemKind::Tool
                        if row
                            .call_id
                            .as_ref()
                            .is_some_and(|id| tool_changed.contains(id)) =>
                    {
                        TimelinePatchOp::ToolInline {
                            call_id: row.call_id.clone().unwrap_or_default(),
                            item: row.clone(),
                        }
                    }
                    _ if row.streaming => TimelinePatchOp::Streaming { item: row.clone() },
                    _ => TimelinePatchOp::UpsertItem { item: row.clone() },
                };
                ops.push(op);
            }
            self.rows = new_rows;
        }

        if usage_touched || rate_limit_update.is_some() || round_summary_update.is_some() {
            ops.push(TimelinePatchOp::Usage {
                usage: usage_touched.then(|| view.usage.clone()).flatten(),
                rate_limit: rate_limit_update,
                round_summary: round_summary_update,
            });
        }

        let status_json = status_signature(&view.status);
        if status_json != self.status_json {
            self.status_json = status_json;
            ops.push(TimelinePatchOp::Status {
                status: Box::new(view.status.clone()),
            });
        }

        self.sync_meta(view);
        TimelinePatch {
            session_id: view.session_id.clone(),
            epoch: view.epoch,
            head_seq: view.last_seq,
            cursor: view.cursor,
            resync: false,
            ops,
        }
    }

    fn sync_meta(&mut self, view: &SessionView) {
        self.session_id = view.session_id.clone();
        self.epoch = view.epoch;
        self.head_seq = view.last_seq;
        self.cursor = view.cursor;
    }

    /// Full model JSON (`rows` + `headSeq`) for a snapshot/reload.
    pub fn snapshot_json(&self) -> Result<String, String> {
        serde_json::to_string(self).map_err(|err| err.to_string())
    }
}

/// Status fingerprint ignoring the per-event `updatedAt` clock so streaming
/// and tool traffic does not emit a `Status` op on every event.
fn status_signature(status: &SessionStatus) -> String {
    let mut normalized = status.clone();
    normalized.updated_at = 0;
    serde_json::to_string(&normalized).unwrap_or_default()
}

/// Render the full `RenderItem[]` for a session view without keeping a model.
pub fn render_timeline(view: &SessionView, window: Option<usize>) -> Vec<RenderItem> {
    build_rows(view, window)
}

/// Tool status helper re-exported for golden tests.
pub fn tool_status_wire(status: ToolStatus) -> Option<String> {
    enum_wire(&status)
}
