use super::*;

impl SessionState {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn apply_stream_snapshot(
        &mut self,
        event: &BerryEvent,
        stream: &StreamRef,
        offset: u64,
        revision: u64,
        text: &str,
        item_id: Option<&String>,
        changes: &mut Vec<StateChange>,
    ) {
        let stream_id = stream.stream_id.clone();
        let existing = self.streams.get(&stream_id);
        if let Some(existing) = existing
            && revision < existing.revision
        {
            // Stale snapshot: keep what we have.
            return;
        }
        let mut buf = StreamBuffer::new(&stream_id, stream.kind, event.turn_id.clone(), event.seq);
        buf.text = text.to_string();
        buf.revision = revision;
        buf.offset = offset;
        buf.item_id = item_id
            .cloned()
            .or_else(|| existing.and_then(|b| b.item_id.clone()));
        if buf.turn_id.is_none() {
            buf.turn_id = existing.and_then(|b| b.turn_id.clone());
        }
        buf.needs_resync = false;
        self.streams.insert(stream_id.clone(), buf);
        changes.push(StateChange::StreamSnapshot {
            session_id: self.session_id.clone(),
            stream_id,
            kind: stream.kind,
            text: text.to_string(),
            revision,
        });
    }

    pub(super) fn apply_stream_delta(
        &mut self,
        event: &BerryEvent,
        stream: &StreamRef,
        offset: u64,
        delta: &str,
        revision: Option<u64>,
        changes: &mut Vec<StateChange>,
    ) {
        let stream_id = stream.stream_id.clone();
        let kind = stream.kind;
        let existing = self.streams.get(&stream_id);
        if let (Some(rev), Some(existing)) = (revision, existing)
            && rev < existing.revision
        {
            // Stale delta from an older revision: ignore.
            return;
        }
        // `offset` counts the whole stream from its start; a buffer seeded
        // from a snapshot window may hold only the tail of the text, so the
        // accumulated offset is tracked on the buffer rather than derived
        // from the text's length.
        let expected = existing.map(|b| b.offset).unwrap_or(0);
        if offset == expected {
            let buf = self.streams.entry(stream_id.clone()).or_insert_with(|| {
                StreamBuffer::new(&stream_id, kind, event.turn_id.clone(), event.seq)
            });
            buf.kind = kind;
            buf.text.push_str(delta);
            buf.offset += char_len(delta);
            if let Some(rev) = revision
                && rev > buf.revision
            {
                buf.revision = rev;
            }
            if buf.turn_id.is_none() && event.turn_id.is_some() {
                buf.turn_id = event.turn_id.clone();
            }
            buf.seq = event.seq;
            let new_offset = buf.offset;
            let new_revision = buf.revision;
            changes.push(StateChange::StreamDelta {
                session_id: self.session_id.clone(),
                stream_id,
                kind,
                offset: new_offset,
                delta: delta.to_string(),
                revision: new_revision,
            });
        } else {
            {
                let buf = self.streams.entry(stream_id.clone()).or_insert_with(|| {
                    StreamBuffer::new(&stream_id, kind, event.turn_id.clone(), event.seq)
                });
                buf.kind = kind;
                buf.needs_resync = true;
                buf.seq = event.seq;
            }
            let reason =
                format!("stream_offset_mismatch:{stream_id}:expected_{expected}_got_{offset}");
            self.mark_needs_resync(reason.clone());
            changes.push(StateChange::StreamDesync {
                session_id: self.session_id.clone(),
                stream_id,
            });
            changes.push(StateChange::NeedsResync {
                session_id: self.session_id.clone(),
                reason,
            });
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn apply_stream_settled(
        &mut self,
        event: &BerryEvent,
        kind: MessageKind,
        stream: &StreamRef,
        item_id: Option<&String>,
        final_text: &str,
        supersedes: Option<&String>,
        changes: &mut Vec<StateChange>,
    ) {
        let stream_id = stream.stream_id.clone();
        let buffered = self.streams.get(&stream_id);
        let base_msg_id = item_id
            .cloned()
            .or_else(|| buffered.and_then(|b| b.item_id.clone()))
            .or_else(|| {
                supersedes.and_then(|sid| self.streams.get(sid).and_then(|b| b.item_id.clone()))
            })
            .unwrap_or_else(|| stream_id.clone());
        let turn_id = event
            .turn_id
            .clone()
            .or_else(|| buffered.and_then(|b| b.turn_id.clone()))
            .or_else(|| {
                supersedes.and_then(|sid| self.streams.get(sid).and_then(|b| b.turn_id.clone()))
            });
        // A live settle never overwrites a replayed one that happens to reuse
        // the same item id (a forked session restarts agent-side turn ids at
        // `turn_1`, so its new `msg-turn_1` collides with copied history).
        // Settles of the same origin still replace, preserving re-settle
        // semantics; a live settle replaces the live message derived earlier
        // for the same base id.
        let incoming_replay = event.origin == Some(Origin::Replay);
        let derived_prefix = format!("{base_msg_id}#");
        let replace_id: Option<String> = if incoming_replay {
            self.messages
                .iter()
                .find(|m| m.id == base_msg_id && m.kind == kind && m.origin == Some(Origin::Replay))
                .map(|m| m.id.clone())
        } else {
            self.messages
                .iter()
                .find(|m| {
                    m.kind == kind
                        && m.origin != Some(Origin::Replay)
                        && (m.id == base_msg_id || m.id.starts_with(&derived_prefix))
                })
                .map(|m| m.id.clone())
        };
        let msg_id = match replace_id {
            Some(id) => id,
            None => {
                let mut candidate = base_msg_id.clone();
                if self.messages.iter().any(|m| m.id == candidate) {
                    let seq_part = event.seq.unwrap_or(0);
                    candidate = format!("{base_msg_id}#{seq_part}");
                    let mut n = 2;
                    while self.messages.iter().any(|m| m.id == candidate) {
                        candidate = format!("{base_msg_id}#{seq_part}#{n}");
                        n += 1;
                    }
                }
                candidate
            }
        };

        let remove_ids: Vec<String> = self
            .streams
            .iter()
            .filter(|(sid, buf)| {
                *sid == &stream_id
                    || supersedes.is_some_and(|s| s == *sid)
                    || buf.item_id.as_deref() == Some(msg_id.as_str())
            })
            .map(|(sid, _)| sid.clone())
            .collect();
        let mut removed = Vec::new();
        for sid in remove_ids {
            if self.streams.remove(&sid).is_some() {
                removed.push(sid);
            }
        }

        self.upsert_message(TimelineMessage {
            id: msg_id.clone(),
            role: MessageRole::Assistant,
            kind,
            text: final_text.to_string(),
            turn_id,
            seq: event.seq,
            timestamp: ts_opt(event.timestamp),
            stream_id: Some(stream_id.clone()),
            local_id: None,
            origin: event.origin,
        });

        for sid in removed {
            changes.push(StateChange::StreamRemoved {
                session_id: self.session_id.clone(),
                stream_id: sid,
            });
        }
        changes.push(StateChange::MessageSettled {
            session_id: self.session_id.clone(),
            item_id: msg_id,
            kind,
            text: final_text.to_string(),
            stream_id,
            supersedes_stream_id: supersedes.cloned(),
        });
    }

    /// Insert or replace a timeline message. Sequenced messages are kept in
    /// ascending `seq` order; unsequenced (locally-known user) messages are
    /// appended at the end at the time they are created.
    pub(super) fn upsert_message(&mut self, msg: TimelineMessage) {
        if let Some(existing) = self.messages.iter_mut().find(|m| m.id == msg.id) {
            *existing = msg;
            return;
        }
        let insert_at = match msg.seq {
            Some(seq) => self
                .messages
                .iter()
                .position(|m| m.seq.is_some_and(|s| s > seq))
                .unwrap_or(self.messages.len()),
            None => self.messages.len(),
        };
        self.messages.insert(insert_at, msg);
    }

    /// Ensure a user message exists for `local_id` (clientMessageId). Returns
    /// `Some((item_id, changed))` when created or its text changed.
    pub fn ensure_user_message(
        &mut self,
        local_id: &str,
        text: &str,
        timestamp: Option<i64>,
    ) -> Option<(String, bool)> {
        if let Some(existing) = self
            .messages
            .iter_mut()
            .find(|m| m.local_id.as_deref() == Some(local_id) || m.id == local_id)
        {
            if existing.text == text {
                return None;
            }
            existing.text = text.to_string();
            if timestamp.is_some() {
                existing.timestamp = timestamp;
            }
            return Some((existing.id.clone(), true));
        }
        let msg = TimelineMessage {
            id: local_id.to_string(),
            role: MessageRole::User,
            kind: MessageKind::Message,
            text: text.to_string(),
            turn_id: None,
            seq: None,
            timestamp,
            stream_id: None,
            local_id: Some(local_id.to_string()),
            origin: None,
        };
        self.messages.push(msg);
        Some((local_id.to_string(), true))
    }

    // -- permission / question helpers -------------------------------------

    pub(super) fn upsert_resolved_permission(&mut self, outcome: ResolvedPermission) {
        if let Some(existing) = self
            .resolved_permissions
            .iter_mut()
            .find(|p| p.request_id == outcome.request_id)
        {
            *existing = outcome;
        } else {
            self.resolved_permissions.push(outcome);
        }
    }

    pub(super) fn upsert_resolved_question(&mut self, outcome: ResolvedQuestion) {
        if let Some(existing) = self
            .resolved_questions
            .iter_mut()
            .find(|q| q.request_id == outcome.request_id)
        {
            *existing = outcome;
        } else {
            self.resolved_questions.push(outcome);
        }
    }

    // -- shared projection bookkeeping -------------------------------------

    /// Rebuild the canonical shared projection from the persisted mirror
    /// fields (used after deserialization / snapshot overlay).
    pub fn rebuild_projection_from_mirrors(&mut self) {
        let scheduled = std::mem::take(&mut self.projection.scheduled_tasks);
        let updated_at = self.projection.updated_at;
        let last_progress = self.projection.last_visible_progress_at;
        let mut workflows: Vec<WorkflowRecord> = self.workflows.values().cloned().collect();
        workflows.sort_by(|a, b| {
            a.started_at
                .unwrap_or(i64::MAX)
                .cmp(&b.started_at.unwrap_or(i64::MAX))
                .then_with(|| a.workflow_id.cmp(&b.workflow_id))
        });
        let mut background: Vec<BackgroundTaskRecord> = self.background.values().cloned().collect();
        background.sort_by(|a, b| a.task_id.cmp(&b.task_id));
        let mut subagents: Vec<SubagentRecord> = self.subagents.values().cloned().collect();
        subagents.sort_by(|a, b| a.agent_id.cmp(&b.agent_id));
        let mut pending_permissions: Vec<PermissionRequestRecord> =
            self.permissions.values().cloned().collect();
        pending_permissions.sort_by(|a, b| a.request_id.cmp(&b.request_id));
        let mut questions: Vec<QuestionRecord> = self.questions.values().cloned().collect();
        questions.sort_by(|a, b| a.request_id.cmp(&b.request_id));
        let mut prompts: Vec<PromptState> = self.prompts.values().cloned().collect();
        prompts.sort_by(|a, b| a.key.cmp(&b.key));
        let mut tools: Vec<ToolCallRecord> = Vec::with_capacity(self.tools.len());
        let mut seen: HashSet<&str> = HashSet::new();
        for id in &self.tools_order {
            if let Some(tool) = self.tools.get(id)
                && seen.insert(id.as_str())
            {
                tools.push(tool.clone());
            }
        }
        let mut leftovers: Vec<&ToolCallRecord> = self
            .tools
            .iter()
            .filter(|(id, _)| !seen.contains(id.as_str()))
            .map(|(_, tool)| tool)
            .collect();
        leftovers.sort_by(|a, b| a.call_id.cmp(&b.call_id));
        tools.extend(leftovers.into_iter().cloned());

        self.projection = berry_domain::SessionProjection {
            state: self.state.clone(),
            mode: self.mode.clone(),
            config: self.config.clone(),
            catalog: self.catalog.clone(),
            commands: self.commands.clone(),
            goal: self.goal.clone(),
            goal_commands: self.goal_commands.clone(),
            plan: self.plan.clone(),
            workflows,
            background,
            subagents,
            pending_permissions,
            questions,
            usage: self.usage.clone(),
            usage_round_summaries: self.usage_round_summaries.clone(),
            rate_limit: self.rate_limit.clone(),
            active_turn: self.active_turn.clone(),
            turns: self.turns.clone(),
            errors: self.errors.clone(),
            notices: self.notices.clone(),
            compactions: self.compactions.clone(),
            prompts,
            waiting: self.waiting.clone(),
            tools,
            images: self.images.clone(),
            diffs: self.diffs.clone(),
            files: self.files.clone(),
            scheduled_tasks: scheduled,
            updated_at,
            last_visible_progress_at: last_progress,
        };
        self.projection_ready = true;
    }

    pub(crate) fn ensure_projection(&mut self) {
        if !self.projection_ready {
            self.rebuild_projection_from_mirrors();
        }
    }

    pub(super) fn sync_workflows(&mut self) {
        self.workflows = self
            .projection
            .workflows
            .iter()
            .map(|workflow| (workflow.workflow_id.clone(), workflow.clone()))
            .collect();
    }

    pub(super) fn sync_background(&mut self) {
        self.background = self
            .projection
            .background
            .iter()
            .map(|task| (task.task_id.clone(), task.clone()))
            .collect();
    }

    pub(super) fn sync_subagents(&mut self) {
        self.subagents = self
            .projection
            .subagents
            .iter()
            .map(|subagent| (subagent.agent_id.clone(), subagent.clone()))
            .collect();
    }

    pub(super) fn sync_prompts(&mut self) {
        self.prompts = self
            .projection
            .prompts
            .iter()
            .map(|prompt| (prompt.key.clone(), prompt.clone()))
            .collect();
    }
}

// ---------------------------------------------------------------------------
// StateChange
// ---------------------------------------------------------------------------

/// Incremental notification describing one mutation produced by
/// [`apply_event`] (and the resync helpers). Every variant carries
/// `session_id` so multi-session consumers can route changes.
///
/// The enum is `Serialize + Deserialize` (internally tagged with `type`) so
/// FFI layers can forward it as JSON or map it to generated unions.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[allow(clippy::large_enum_variant)]
pub enum StateChange {
    SessionReset {
        session_id: String,
        epoch: i64,
    },
    SessionTitleChanged {
        session_id: String,
        title: String,
    },
    SessionStateChanged {
        session_id: String,
        state: String,
    },
    SessionModeChanged {
        session_id: String,
        mode: Option<String>,
        permission_mode: Option<String>,
        interaction_mode: Option<String>,
    },
    SessionConfigChanged {
        session_id: String,
        config: SessionConfigRecord,
    },
    SessionCommandsChanged {
        session_id: String,
    },
    CommandUpdated {
        session_id: String,
        command_id: String,
    },
    StreamSnapshot {
        session_id: String,
        stream_id: String,
        kind: StreamKind,
        text: String,
        revision: u64,
    },
    StreamDelta {
        session_id: String,
        stream_id: String,
        kind: StreamKind,
        offset: u64,
        delta: String,
        revision: u64,
    },
    StreamRemoved {
        session_id: String,
        stream_id: String,
    },
    StreamDesync {
        session_id: String,
        stream_id: String,
    },
    MessageSettled {
        session_id: String,
        item_id: String,
        kind: MessageKind,
        text: String,
        stream_id: String,
        supersedes_stream_id: Option<String>,
    },
    UserMessage {
        session_id: String,
        item_id: String,
        text: String,
    },
    ToolUpdated {
        session_id: String,
        call_id: String,
        status: ToolStatus,
        /// The merged tool record after this change (k2k3-13 / S-16): a
        /// consumer patches its card from here instead of re-reading the
        /// whole `SessionView`.
        record: ToolCallRecord,
    },
    TurnStarted {
        session_id: String,
        turn_id: String,
        trigger: Option<String>,
        model: Option<String>,
    },
    TurnUpdated {
        session_id: String,
        turn_id: String,
        status: Option<String>,
    },
    TurnEnded {
        session_id: String,
        turn_id: String,
        outcome: String,
    },
    PermissionRequested {
        session_id: String,
        request_id: String,
    },
    PermissionResolved {
        session_id: String,
        request_id: String,
        outcome: String,
    },
    PermissionCancelled {
        session_id: String,
        request_id: String,
        reason: Option<String>,
    },
    QuestionRequested {
        session_id: String,
        request_id: String,
    },
    QuestionResolved {
        session_id: String,
        request_id: String,
    },
    QuestionCancelled {
        session_id: String,
        request_id: String,
        reason: Option<String>,
    },
    PlanChanged {
        session_id: String,
        plan_id: String,
    },
    PlanRemoved {
        session_id: String,
        plan_id: String,
    },
    GoalChanged {
        session_id: String,
        goal_id: String,
        status: GoalStatus,
    },
    GoalCleared {
        session_id: String,
        goal_id: Option<String>,
        reason: Option<String>,
    },
    GoalCommand {
        session_id: String,
        action: String,
    },
    WorkflowChanged {
        session_id: String,
        workflow_id: String,
        status: String,
    },
    WorkflowRemoved {
        session_id: String,
        workflow_id: String,
    },
    BackgroundChanged {
        session_id: String,
        task_id: String,
        status: String,
    },
    BackgroundSnapshot {
        session_id: String,
        count: usize,
    },
    BackgroundLost {
        session_id: String,
        task_id: String,
        reason: Option<String>,
    },
    SubagentChanged {
        session_id: String,
        agent_id: String,
        status: String,
    },
    UsageChanged {
        session_id: String,
    },
    UsageRoundSummary {
        session_id: String,
        summary: Value,
    },
    RateLimitChanged {
        session_id: String,
        info: Value,
    },
    ErrorOccurred {
        session_id: String,
        error_id: String,
        kind: String,
        message: String,
    },
    ErrorRetry {
        session_id: String,
        error_id: Option<String>,
        attempt: Option<u32>,
        max_attempts: Option<u32>,
        retry_after_ms: Option<i64>,
    },
    ErrorResolved {
        session_id: String,
        error_id: Option<String>,
    },
    Notice {
        session_id: String,
        notice: NoticeItem,
    },
    CompactionChanged {
        session_id: String,
        compaction_id: Option<String>,
        status: String,
    },
    ArtifactImage {
        session_id: String,
        image_id: String,
    },
    ArtifactDiff {
        session_id: String,
        call_id: Option<String>,
        path: Option<String>,
    },
    ArtifactFile {
        session_id: String,
        file_id: String,
    },
    PromptUpdated {
        session_id: String,
        key: String,
        status: PromptStatus,
    },
    WaitChanged {
        session_id: String,
        waiting: bool,
        reason: Option<berry_protocol::PromptWaitReason>,
    },
    NeedsResync {
        session_id: String,
        reason: String,
    },
    SnapshotApplied {
        session_id: String,
        epoch: i64,
        cursor: Option<EventCursor>,
    },
}

// ---------------------------------------------------------------------------
// Free functions (the public pure API)
// ---------------------------------------------------------------------------

/// Apply one event to the client state. Pure and infallible.
pub fn apply_event(state: &mut ClientState, event: &BerryEvent) -> Vec<StateChange> {
    let session_id = event.session_id.clone();
    let session = state
        .sessions
        .entry(session_id.clone())
        .or_insert_with(|| SessionState::new(&session_id));
    session.apply(event)
}

/// Mark a session as needing a resync snapshot (e.g. after
/// `hub.snapshot-required` or `hub.event-gap`). Does not clear existing state;
/// call [`apply_snapshot`] or [`reset_session_for_resync`] when the snapshot
/// arrives / before refetching.
pub fn handle_snapshot_required(
    state: &mut ClientState,
    session_id: &str,
    reason: &str,
) -> Vec<StateChange> {
    let session = state
        .sessions
        .entry(session_id.to_string())
        .or_insert_with(|| SessionState::new(session_id));
    session.needs_resync = true;
    session.resync_reason = Some(reason.to_string());
    vec![StateChange::NeedsResync {
        session_id: session_id.to_string(),
        reason: reason.to_string(),
    }]
}

/// Clear a session's derived state and mark it for resync (cursor reset to
/// `None`, `needs_resync = true`). Use before pulling a fresh snapshot.
pub fn reset_session_for_resync(
    state: &mut ClientState,
    session_id: &str,
    reason: &str,
) -> Vec<StateChange> {
    let session = state
        .sessions
        .entry(session_id.to_string())
        .or_insert_with(|| SessionState::new(session_id));
    session.reset_for_resync(reason);
    vec![StateChange::NeedsResync {
        session_id: session_id.to_string(),
        reason: reason.to_string(),
    }]
}

/// Snapshot payload accepted by [`apply_snapshot`]. The hub's snapshot
/// endpoint is planned for M2; this is the client-side shape it should
/// populate. Mirrors the derived [`crate::view::SessionView`] data.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub session_id: String,
    #[serde(default)]
    pub epoch: i64,
    #[serde(default)]
    pub cursor: Option<EventCursor>,
    #[serde(default)]
    pub last_seq: i64,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub mode: Option<SessionModeInfo>,
    #[serde(default)]
    pub messages: Vec<TimelineMessage>,
    #[serde(default)]
    pub tools: Vec<ToolCallRecord>,
    #[serde(default)]
    pub pending_permissions: Vec<PermissionRequestRecord>,
    #[serde(default)]
    pub questions: Vec<QuestionRecord>,
    #[serde(default)]
    pub plan: Option<PlanRecord>,
    #[serde(default)]
    pub goal: Option<GoalRecord>,
    #[serde(default)]
    pub workflows: Vec<WorkflowRecord>,
    #[serde(default)]
    pub background: Vec<BackgroundTaskRecord>,
    #[serde(default)]
    pub subagents: Vec<SubagentRecord>,
    #[serde(default)]
    pub usage: Option<UsageRecord>,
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
}

/// Replace a session's state with an authoritative snapshot. Clears
/// `needs_resync` / `resync_reason`; replay should resume after
/// `snapshot.cursor`.
pub fn apply_snapshot(state: &mut ClientState, snapshot: &SessionSnapshot) -> Vec<StateChange> {
    let mut session = SessionState::new(&snapshot.session_id);
    session.epoch = snapshot.epoch;
    session.cursor = snapshot.cursor;
    session.last_seq = snapshot.last_seq;
    session.title = snapshot.title.clone();
    session.state = snapshot.state.clone();
    session.mode = snapshot.mode.clone();
    session.messages = snapshot.messages.clone();
    for tool in &snapshot.tools {
        if !session.tools.contains_key(&tool.call_id) {
            session.tools_order.push(tool.call_id.clone());
        }
        session.tools.insert(tool.call_id.clone(), tool.clone());
    }
    for request in &snapshot.pending_permissions {
        session
            .permissions
            .insert(request.request_id.clone(), request.clone());
    }
    for question in &snapshot.questions {
        session
            .questions
            .insert(question.request_id.clone(), question.clone());
    }
    session.plan = snapshot.plan.clone();
    session.goal = snapshot.goal.clone();
    for workflow in &snapshot.workflows {
        session
            .workflows
            .insert(workflow.workflow_id.clone(), workflow.clone());
    }
    for task in &snapshot.background {
        session
            .background
            .insert(task.task_id.clone(), task.clone());
    }
    for subagent in &snapshot.subagents {
        session
            .subagents
            .insert(subagent.agent_id.clone(), subagent.clone());
    }
    session.usage = snapshot.usage.clone();
    session.active_turn = snapshot.active_turn.clone();
    session.turns = snapshot.turns.clone();
    session.errors = snapshot.errors.clone();
    session.notices = snapshot.notices.clone();
    session.compactions = snapshot.compactions.clone();
    session.needs_resync = false;
    session.resync_reason = None;
    session.rebuild_projection_from_mirrors();

    let session_id = snapshot.session_id.clone();
    let epoch = snapshot.epoch;
    let cursor = snapshot.cursor;
    state.sessions.insert(session_id.clone(), session);
    vec![StateChange::SnapshotApplied {
        session_id,
        epoch,
        cursor,
    }]
}

/// Append (or update) a locally-known user message and return the resulting
/// notifications. Used by the optimistic send path (`send_prompt`) before the
/// hub echoes `prompt.queued`.
pub fn append_local_user_message(
    state: &mut ClientState,
    session_id: &str,
    local_id: &str,
    text: &str,
) -> Vec<StateChange> {
    let now = now_ms();
    let timestamp = if now == 0 { None } else { Some(now) };
    append_local_user_message_at(state, session_id, local_id, text, timestamp)
}

/// Like [`append_local_user_message`] but with an explicit timestamp (`None`
/// leaves the new message's timestamp unset). Useful on `wasm32-unknown-unknown`
/// where [`now_ms`] has no system clock and the host supplies the time.
pub fn append_local_user_message_at(
    state: &mut ClientState,
    session_id: &str,
    local_id: &str,
    text: &str,
    timestamp: Option<i64>,
) -> Vec<StateChange> {
    let session = state
        .sessions
        .entry(session_id.to_string())
        .or_insert_with(|| SessionState::new(session_id));
    let mut changes = Vec::new();
    if let Some((item_id, _changed)) = session.ensure_user_message(local_id, text, timestamp) {
        changes.push(StateChange::UserMessage {
            session_id: session_id.to_string(),
            item_id,
            text: text.to_string(),
        });
    }
    changes
}
