//! Hub snapshot `state` payload (`GET /api/v1/sessions/{id}/snapshot` →
//! `state`) and its overlay onto the client state machine.
//!
//! The hub persists a `session_state` projection folded from the session's
//! current-epoch event log (store `SessionStateProjection`). Its field names
//! are camelCase and mirror [`crate::view::SessionView`], so a client that
//! only replayed the snapshot's `recentEvents` window (or has no events at
//! all) can overlay this projection as the authoritative baseline at the
//! snapshot cursor.
//!
//! Merge semantics: the projection is applied onto the live [`SessionState`]
//! *after* `recentEvents` replay. It replaces the derived fields (goal, plan,
//! workflows, background, subagents, usage, turns, errors, notices,
//! compactions, prompts, tools, artifacts, ...) while leaving timeline
//! fields (`messages`, `streams`) and client-only resolution logs untouched.
//! Events that arrive after the snapshot cursor are then applied normally on
//! top of the overlaid baseline.
//!
//! This module also holds the transport-free [`RemoteSnapshot`] shape and
//! [`apply_remote_snapshot`], the single implementation of the REST snapshot
//! flow shared by the native `BerryClient::sync_from_snapshot` and the wasm
//! `applyRemoteSnapshotJson` export.

use std::fmt;

use berry_protocol::{
    BackgroundTaskRecord, BerryEvent, BerryEventPayload, CommandRunRecord, EventCursor, GoalRecord,
    PermissionRequestRecord, PlanRecord, QuestionRecord, SessionCatalogRecord, SessionConfigRecord,
    SessionDto, StreamKind, SubagentRecord, ToolCallRecord, UsageRecord, WorkflowRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::state::{
    ClientState, CompactionItem, DiffArtifact, ErrorEntry, FileArtifact, GoalCommandInfo,
    ImageArtifact, NoticeItem, PromptState, PromptStatus, PromptWaitState, SessionModeInfo,
    SessionState, StateChange, StreamBuffer, TurnState, apply_event, reset_session_for_resync,
};

/// Authoritative session snapshot returned by
/// `GET /api/v1/sessions/:id/snapshot?limit=`:
/// `{session, cursor, recentEvents, state?}`. `recentEvents` are the last
/// `limit` events of the session's current epoch in ascending `seq` order and
/// `cursor` is the position to resume streaming after them. `state` (B6h) is
/// the hub's folded `session_state` projection (`SnapshotState`), absent on
/// older hubs.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSnapshot {
    pub session: SessionDto,
    pub cursor: EventCursor,
    #[serde(default)]
    pub recent_events: Vec<BerryEvent>,
    /// Streams in flight at the snapshot: the whole text each has so far,
    /// so a stream whose early deltas are older than `recentEvents` still
    /// starts complete.
    #[serde(default)]
    pub active_streams: Vec<SnapshotActiveStream>,
    #[serde(default)]
    pub state: Option<SnapshotState>,
}

/// One stream in flight carried by a snapshot.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotActiveStream {
    #[serde(default)]
    pub stream_id: String,
    #[serde(default)]
    pub kind: Option<StreamKind>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub offset: Option<u64>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub seq: Option<i64>,
}

/// Error returned by [`apply_remote_snapshot`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteSnapshotError {
    /// The snapshot's `session.id` did not match the requested `session_id`
    /// (state was left untouched).
    SessionMismatch { expected: String, actual: String },
}

impl fmt::Display for RemoteSnapshotError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RemoteSnapshotError::SessionMismatch { expected, actual } => write!(
                f,
                "snapshot sessionId '{actual}' does not match session_id '{expected}'"
            ),
        }
    }
}

impl std::error::Error for RemoteSnapshotError {}

/// Apply an authoritative REST snapshot (`RemoteSnapshot`:
/// `{session, cursor, recentEvents, state?}`) to `state` for `session_id`.
///
/// The whole flow is one pure call so observers never see a half-rebuilt
/// session:
/// 1. validate `snapshot.session.id == session_id` (on mismatch return
///    [`RemoteSnapshotError::SessionMismatch`] without touching `state`);
/// 2. reset the session's derived state (`reset_session_for_resync`, reason
///    `"snapshot_sync"`);
/// 3. apply every `recentEvents` entry in order;
/// 4. overlay `snapshot.state` when present; older hubs omit it, in which
///    case the mode is seeded from the snapshot DTO's `permissionMode` /
///    `interactionMode`;
/// 5. seat the title from `snapshot.session.title` when present;
/// 6. re-seat epoch/cursor/lastSeq at `snapshot.cursor` and clear
///    `needs_resync` / `resync_reason`;
/// 7. append a final [`StateChange::SnapshotApplied`] carrying the cursor.
///
/// Returns the ordered changes (reset, every applied event's changes, final
/// `SnapshotApplied`) and the number of `recentEvents` entries applied.
pub fn apply_remote_snapshot(
    state: &mut ClientState,
    session_id: &str,
    snapshot: &RemoteSnapshot,
) -> Result<(Vec<StateChange>, usize), RemoteSnapshotError> {
    if snapshot.session.id != session_id {
        return Err(RemoteSnapshotError::SessionMismatch {
            expected: session_id.to_string(),
            actual: snapshot.session.id.clone(),
        });
    }
    let cursor = snapshot.cursor;
    let mut changes = reset_session_for_resync(state, session_id, "snapshot_sync");
    // A recent-events window can begin in the middle of a stream (the runner
    // only keeps sending deltas; the stream started before the window). Seed
    // such a stream at the offset its first delta carries so replay appends
    // from there instead of flagging a desync for the part older than the
    // window. Streams whose first event is a snapshot or starts at zero need
    // no seed.
    if let Some(session) = state.sessions.get_mut(session_id) {
        // Seat the snapshot's epoch before replay so the first event does not
        // reset the volatile state (and wipe the seeded streams below).
        session.epoch = cursor.epoch;
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        for event in &snapshot.recent_events {
            match &event.payload {
                BerryEventPayload::MessageDelta { stream, offset, .. }
                | BerryEventPayload::ThinkingDelta { stream, offset, .. } => {
                    if seen.insert(stream.stream_id.clone()) && *offset > 0 {
                        let mut buf = StreamBuffer::new(
                            &stream.stream_id,
                            stream.kind,
                            event.turn_id.clone(),
                            event.seq,
                        );
                        buf.offset = *offset;
                        session.streams.insert(stream.stream_id.clone(), buf);
                    }
                }
                BerryEventPayload::MessageSnapshot { stream, .. }
                | BerryEventPayload::ThinkingSnapshot { stream, .. } => {
                    seen.insert(stream.stream_id.clone());
                }
                _ => {}
            }
        }
    }
    let mut applied = 0usize;
    for event in &snapshot.recent_events {
        changes.extend(apply_event(state, event));
        applied += 1;
    }
    let session = state
        .sessions
        .entry(session_id.to_string())
        .or_insert_with(|| SessionState::new(session_id));
    if let Some(snapshot_state) = &snapshot.state {
        session.apply_snapshot_state(snapshot_state);
    }
    // Whole-text baselines for streams still in flight. They supersede the
    // partial buffers the recent-events replay seeded from mid-stream deltas.
    for stream in &snapshot.active_streams {
        if stream.stream_id.trim().is_empty() {
            continue;
        }
        let kind = stream.kind.unwrap_or(StreamKind::Text);
        let text = stream.text.clone().unwrap_or_default();
        let offset = stream.offset.unwrap_or_else(|| text.chars().count() as u64);
        let mut buf =
            StreamBuffer::new(&stream.stream_id, kind, stream.turn_id.clone(), stream.seq);
        buf.text = text.clone();
        buf.offset = offset;
        buf.seq = stream.seq;
        session.streams.insert(stream.stream_id.clone(), buf);
        changes.push(StateChange::StreamSnapshot {
            session_id: session_id.to_string(),
            stream_id: stream.stream_id.clone(),
            kind,
            text,
            revision: 0,
        });
    }
    if let Some(title) = &snapshot.session.title {
        session.title = Some(title.clone());
    }
    // Older hubs without `state`: seed the mode from the session DTO columns
    // so `permissionMode` / `interactionMode` are not lost.
    if snapshot.state.is_none()
        && (snapshot.session.permission_mode.is_some()
            || snapshot.session.interaction_mode.is_some())
    {
        let mode = session.mode.get_or_insert_default();
        if snapshot.session.permission_mode.is_some() {
            mode.permission_mode = snapshot.session.permission_mode.clone();
        }
        if snapshot.session.interaction_mode.is_some() {
            mode.interaction_mode = snapshot.session.interaction_mode.clone();
        }
    }
    session.set_cursor(cursor);
    changes.push(StateChange::SnapshotApplied {
        session_id: session_id.to_string(),
        epoch: cursor.epoch,
        cursor: Some(cursor),
    });
    Ok((changes, applied))
}

/// One prompt delivery entry in the hub snapshot projection. `status` is a
/// wire string (the hub stores it untyped); unknown values degrade to
/// [`PromptStatus::Indeterminate`] instead of failing the whole snapshot.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotPromptEntry {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub client_message_id: Option<String>,
    #[serde(default)]
    pub local_id: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub verdict: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

impl SnapshotPromptEntry {
    /// Convert to the client-core [`PromptState`] (unknown status string →
    /// [`PromptStatus::Indeterminate`]).
    pub fn to_prompt_state(&self) -> PromptState {
        PromptState {
            key: self.key.clone(),
            client_message_id: self.client_message_id.clone(),
            local_id: self.local_id.clone(),
            text: self.text.clone(),
            status: PromptStatus::from_wire(&self.status).unwrap_or(PromptStatus::Indeterminate),
            reason: self.reason.clone(),
            verdict: self.verdict.clone(),
            timestamp: self.timestamp,
            seq: self.seq,
        }
    }
}

/// The hub's `snapshot.state` projection (`SessionStateProjection` JSON).
///
/// Every field is optional / defaulted so partial or future shapes still
/// deserialize; unknown fields are ignored by serde.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotState {
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub mode: Option<SessionModeInfo>,
    #[serde(default)]
    pub config: Option<SessionConfigRecord>,
    #[serde(default)]
    pub catalog: Option<SessionCatalogRecord>,
    #[serde(default)]
    pub commands: Vec<CommandRunRecord>,
    #[serde(default)]
    pub goal: Option<GoalRecord>,
    #[serde(default)]
    pub goal_commands: Vec<GoalCommandInfo>,
    #[serde(default)]
    pub plan: Option<PlanRecord>,
    #[serde(default)]
    pub workflows: Vec<WorkflowRecord>,
    #[serde(default)]
    pub background: Vec<BackgroundTaskRecord>,
    #[serde(default)]
    pub subagents: Vec<SubagentRecord>,
    #[serde(default)]
    pub pending_permissions: Vec<PermissionRequestRecord>,
    #[serde(default)]
    pub questions: Vec<QuestionRecord>,
    #[serde(default)]
    pub usage: Option<UsageRecord>,
    #[serde(default)]
    pub usage_round_summaries: Vec<Value>,
    #[serde(default)]
    pub rate_limit: Option<Value>,
    #[serde(default)]
    pub active_turn: Option<TurnState>,
    #[serde(default)]
    pub turns: Vec<TurnState>,
    #[serde(default)]
    pub errors: Vec<ErrorEntry>,
    #[serde(default)]
    pub notices: Vec<NoticeItem>,
    #[serde(default)]
    pub compactions: Vec<CompactionItem>,
    #[serde(default)]
    pub prompts: Vec<SnapshotPromptEntry>,
    #[serde(default)]
    pub waiting: Option<PromptWaitState>,
    #[serde(default)]
    pub tools: Vec<ToolCallRecord>,
    #[serde(default)]
    pub images: Vec<ImageArtifact>,
    #[serde(default)]
    pub diffs: Vec<DiffArtifact>,
    #[serde(default)]
    pub files: Vec<FileArtifact>,
}

fn normalized_mode(mode: &SessionModeInfo) -> Option<SessionModeInfo> {
    if mode.mode.is_none() && mode.permission_mode.is_none() && mode.interaction_mode.is_none() {
        None
    } else {
        Some(mode.clone())
    }
}

impl SessionState {
    /// Overlay a hub snapshot `state` projection onto this session.
    ///
    /// The projection is authoritative for the fields it carries; timeline
    /// fields (`messages`, `streams`), client-only resolution logs
    /// (`resolved_permissions`, `resolved_questions`, `last_error_retry`),
    /// `title`, cursor/epoch/seen ids and resync flags are left untouched.
    pub fn apply_snapshot_state(&mut self, snapshot: &SnapshotState) {
        if let Some(state) = &snapshot.state {
            self.state = Some(state.clone());
        }
        if let Some(mode) = &snapshot.mode {
            self.mode = normalized_mode(mode);
        }
        self.config = snapshot.config.clone();
        self.catalog = snapshot.catalog.clone();
        self.commands = snapshot.commands.clone();
        self.goal = snapshot.goal.clone();
        self.goal_commands = snapshot.goal_commands.clone();
        self.plan = snapshot.plan.clone();
        self.workflows = snapshot
            .workflows
            .iter()
            .map(|workflow| (workflow.workflow_id.clone(), workflow.clone()))
            .collect();
        self.background = snapshot
            .background
            .iter()
            .map(|task| (task.task_id.clone(), task.clone()))
            .collect();
        self.subagents = snapshot
            .subagents
            .iter()
            .map(|subagent| (subagent.agent_id.clone(), subagent.clone()))
            .collect();
        self.permissions = snapshot
            .pending_permissions
            .iter()
            .map(|request| (request.request_id.clone(), request.clone()))
            .collect();
        self.questions = snapshot
            .questions
            .iter()
            .map(|question| (question.request_id.clone(), question.clone()))
            .collect();
        self.usage = snapshot.usage.clone();
        self.usage_round_summaries = snapshot.usage_round_summaries.clone();
        self.rate_limit = snapshot.rate_limit.clone();
        self.active_turn = snapshot.active_turn.clone();
        self.turns = snapshot.turns.clone();
        // Snapshot projections written before turn-end closing existed can
        // carry workflows/subagents still marked running for an ended turn and
        // old template-literal labels; reconcile them before status is built.
        self.reconcile_snapshot_threads();
        self.errors = snapshot.errors.clone();
        self.notices = snapshot.notices.clone();
        self.compactions = snapshot.compactions.clone();
        self.waiting = snapshot.waiting.clone();
        self.tools.clear();
        self.tools_order.clear();
        for tool in &snapshot.tools {
            if !self.tools.contains_key(&tool.call_id) {
                self.tools_order.push(tool.call_id.clone());
            }
            self.tools.insert(tool.call_id.clone(), tool.clone());
        }
        self.images = snapshot.images.clone();
        self.diffs = snapshot.diffs.clone();
        self.files = snapshot.files.clone();
        self.prompts.clear();
        for entry in &snapshot.prompts {
            if entry.key.is_empty() {
                continue;
            }
            self.prompts
                .insert(entry.key.clone(), entry.to_prompt_state());
        }
        self.rebuild_projection_from_mirrors();
        self.rebuild_status_state();
    }

    fn reconcile_snapshot_threads(&mut self) {
        let ended: Vec<(String, Option<i64>, String, Option<String>)> = self
            .turns
            .iter()
            .filter(|turn| turn.ended_at.is_some() || turn.outcome.is_some())
            .map(|turn| {
                (
                    turn.turn_id.clone(),
                    turn.ended_at.or(turn.started_at),
                    turn.outcome
                        .clone()
                        .unwrap_or_else(|| "completed".to_string()),
                    turn.stop_reason.clone(),
                )
            })
            .collect();
        let latest = ended.last().cloned();
        let active_none = self.active_turn.is_none();
        for workflow in self.workflows.values_mut() {
            berry_protocol::sanitize_workflow_record(workflow);
            if berry_protocol::workflow_status_is_terminal(&workflow.status) {
                continue;
            }
            let info = match workflow.turn_id.as_deref() {
                Some(id) => ended.iter().rev().find(|(tid, ..)| tid == id).cloned(),
                None if active_none => latest.clone(),
                None => None,
            };
            if let Some((_, ended_at, outcome, stop_reason)) = info {
                let close_background =
                    outcome != "completed" || stop_reason.as_deref() == Some("runner_restarted");
                berry_protocol::close_workflow_record(workflow, ended_at, close_background);
            }
        }
        for subagent in self.subagents.values_mut() {
            berry_protocol::sanitize_subagent_record(subagent);
            if berry_protocol::subagent_status_is_terminal(&subagent.status) {
                continue;
            }
            let info = match subagent.turn_id.as_deref() {
                Some(id) => ended.iter().rev().find(|(tid, ..)| tid == id).cloned(),
                None if active_none => latest.clone(),
                None => None,
            };
            if let Some((_, ended_at, _, _)) = info {
                berry_protocol::close_subagent_record(subagent, ended_at);
            }
        }
        // Light snapshots keep only the last few turns, so a record from an
        // older (pruned) turn has no ended-turn entry to match. A subagent or
        // foreground workflow whose turn is not the active one cannot still
        // be working; close it so a stale “Agent working” row does not
        // survive when its turn fell off the snapshot window.
        let active_id = self.active_turn.as_ref().map(|turn| turn.turn_id.clone());
        for workflow in self.workflows.values_mut() {
            if berry_protocol::workflow_status_is_terminal(&workflow.status)
                || workflow.status == "backgrounded"
            {
                continue;
            }
            let stale = match workflow.turn_id.as_deref() {
                Some(id) => active_id.as_deref() != Some(id),
                None => active_id.is_none(),
            };
            if stale {
                berry_protocol::close_workflow_record(workflow, None, false);
            }
        }
        for subagent in self.subagents.values_mut() {
            if berry_protocol::subagent_status_is_terminal(&subagent.status) {
                continue;
            }
            let stale = match subagent.turn_id.as_deref() {
                Some(id) => active_id.as_deref() != Some(id),
                None => active_id.is_none(),
            };
            if stale {
                berry_protocol::close_subagent_record(subagent, None);
            }
        }
    }
}

/// Overlay a hub snapshot `state` projection onto a session in `state`
/// (creating the session entry when unknown). Timeline/stream state already
/// derived from `recentEvents` is preserved. Clears `needs_resync` /
/// `resync_reason` (the projection is the authoritative snapshot baseline).
///
/// Returns a single [`StateChange::SnapshotApplied`] carrying the session's
/// current epoch/cursor so listeners re-render.
pub fn apply_snapshot_state(
    state: &mut ClientState,
    session_id: &str,
    snapshot_state: &SnapshotState,
) -> Vec<StateChange> {
    let session = state
        .sessions
        .entry(session_id.to_string())
        .or_insert_with(|| SessionState::new(session_id));
    session.apply_snapshot_state(snapshot_state);
    session.needs_resync = false;
    session.resync_reason = None;
    vec![StateChange::SnapshotApplied {
        session_id: session_id.to_string(),
        epoch: session.epoch,
        cursor: session.cursor,
    }]
}
