//! Store-level tests for the `session_state` projection (B-11) and the
//! D-03 mode columns / D-12 folding / fork-rewind consistency.

mod common;

use berry_protocol::{
    BackgroundTaskRecord, BerryEvent, BerryEventPayload, Channel, ErrorRecord, GoalRecord,
    GoalStatus, PermissionRequestRecord, PlanEntry, PlanRecord, QuestionRecord, SubagentRecord,
    ToolCallRecord, ToolStatus, UsageRecord, WorkflowPhase, WorkflowRecord,
};
use berry_store::{
    MAX_PROJECTED_ERRORS, MAX_PROJECTED_NOTICES, NewSession, SessionStateProjection, Store,
};
use common::TempDb;
use serde_json::json;

const SKIP: &str = "skipping projection_test: BERRY_TEST_MYSQL_URL is not set";

fn ev(id: &str, sid: &str, payload: BerryEventPayload) -> BerryEvent {
    BerryEvent::new(id, sid, Channel::State, payload)
}

async fn append(store: &Store, sid: &str, id: &str, payload: BerryEventPayload) -> BerryEvent {
    store
        .append_event(sid, ev(id, sid, payload))
        .await
        .expect("append event")
        .event
}

async fn make_session(store: &Store, agent: &str) -> String {
    store
        .create_session(NewSession {
            tag: Some("proj".into()),
            agent: Some(agent.into()),
            ..Default::default()
        })
        .await
        .expect("create session")
        .id
}

#[tokio::test]
async fn session_state_projects_full_event_stream() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "claude").await;

    // Lifecycle + mode.
    append(
        store,
        &sid,
        "e-state",
        BerryEventPayload::SessionStateChanged {
            state: "active".into(),
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-mode",
        BerryEventPayload::SessionModeChanged {
            mode: Some("build".into()),
            permission_mode: Some("plan".into()),
            interaction_mode: Some("default".into()),
        },
    )
    .await;

    // Turn lifecycle.
    let mut started = ev(
        "e-turn-start",
        &sid,
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: Some("glm-5.4".into()),
            attempt: Some(1),
        },
    );
    started.turn_id = Some("turn-1".into());
    store.append_event(&sid, started).await.unwrap();
    let mut updated = ev(
        "e-turn-upd",
        &sid,
        BerryEventPayload::TurnUpdated {
            status: Some("thinking".into()),
            data: Some(json!({"step": 2})),
        },
    );
    updated.turn_id = Some("turn-1".into());
    store.append_event(&sid, updated).await.unwrap();

    // Permission & question.
    append(
        store,
        &sid,
        "e-perm",
        BerryEventPayload::PermissionRequested {
            request: PermissionRequestRecord {
                request_id: "perm-1".into(),
                title: Some("Run command".into()),
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-q",
        BerryEventPayload::QuestionRequested {
            question: QuestionRecord {
                request_id: "q-1".into(),
                prompt: Some("Pick one".into()),
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-q-res",
        BerryEventPayload::QuestionResolved {
            request_id: "q-1".into(),
            answers: Some(json!({"choice": "A"})),
        },
    )
    .await;

    // Plan.
    append(
        store,
        &sid,
        "e-plan",
        BerryEventPayload::PlanUpdated {
            plan: PlanRecord {
                plan_id: "p-1".into(),
                kind: Some("proposed_plan".into()),
                status: Some("proposed".into()),
                entries: Some(vec![PlanEntry {
                    id: Some("1".into()),
                    content: "Do it".into(),
                    status: Some("pending".into()),
                    ..Default::default()
                }]),
                markdown: Some("# plan".into()),
                source: Some("codex".into()),
                ..Default::default()
            },
        },
    )
    .await;

    // Goal.
    append(
        store,
        &sid,
        "e-goal-cmd",
        BerryEventPayload::GoalCommand {
            action: "set".into(),
            objective: Some("ship it".into()),
            executed_locally: Some(false),
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-goal",
        BerryEventPayload::GoalUpdated {
            goal: GoalRecord {
                goal_id: "g-1".into(),
                objective: "ship it".into(),
                status: GoalStatus::Active,
                token_budget: Some(5000),
                origin: Some("synthesized".into()),
                ..Default::default()
            },
        },
    )
    .await;

    // Workflow lifecycle.
    append(
        store,
        &sid,
        "e-wf-start",
        BerryEventPayload::WorkflowStarted {
            workflow: WorkflowRecord {
                workflow_id: "wf-1".into(),
                name: Some("repo-audit".into()),
                status: String::new(),
                phases: vec![WorkflowPhase {
                    index: 0,
                    title: "Scan".into(),
                    detail: None,
                    status: None,
                }],
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-wf-done",
        BerryEventPayload::WorkflowCompleted {
            workflow: WorkflowRecord {
                workflow_id: "wf-1".into(),
                return_value: Some("ok".into()),
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-wf-rm",
        BerryEventPayload::WorkflowRemoved {
            workflow_id: "wf-1".into(),
        },
    )
    .await;

    // Background tasks.
    append(
        store,
        &sid,
        "e-bg-start",
        BerryEventPayload::BackgroundStarted {
            task: BackgroundTaskRecord {
                task_id: "bt-1".into(),
                kind: "command".into(),
                status: String::new(),
                label: Some("build".into()),
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-bg-attn",
        BerryEventPayload::BackgroundAttention {
            task: BackgroundTaskRecord {
                task_id: "bt-1".into(),
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-bg-finish",
        BerryEventPayload::BackgroundFinished {
            task: BackgroundTaskRecord {
                task_id: "bt-1".into(),
                exit_code: Some(0),
                ..Default::default()
            },
        },
    )
    .await;

    // Subagents.
    append(
        store,
        &sid,
        "e-sub",
        BerryEventPayload::SubagentStarted {
            subagent: SubagentRecord {
                agent_id: "sa-1".into(),
                title: Some("researcher".into()),
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-sub-done",
        BerryEventPayload::SubagentCompleted {
            subagent: SubagentRecord {
                agent_id: "sa-1".into(),
                ..Default::default()
            },
        },
    )
    .await;

    // Usage.
    append(
        store,
        &sid,
        "e-usage",
        BerryEventPayload::UsageUpdated {
            usage: UsageRecord {
                input_tokens: 100,
                output_tokens: 20,
                total_tokens: Some(120),
                model: Some("glm-5.4".into()),
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-usage-round",
        BerryEventPayload::UsageRoundSummary {
            summary: serde_json::from_value(json!({"round": 1})).expect("summary record"),
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-rate",
        BerryEventPayload::UsageRateLimit {
            info: berry_protocol::RateLimitRecord::from_json(json!({"remaining": 5})),
        },
    )
    .await;

    // Errors / notices (folded).
    append(
        store,
        &sid,
        "e-err",
        BerryEventPayload::ErrorOccurred {
            error: ErrorRecord {
                id: "err-1".into(),
                kind: "rate_limit".into(),
                message: "slow down".into(),
                code: Some("429".into()),
                retryable: Some(true),
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-err-retry",
        BerryEventPayload::ErrorRetry {
            error: None,
            attempt: Some(1),
            max_attempts: Some(3),
            retry_after_ms: Some(2000),
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-err-res",
        BerryEventPayload::ErrorResolved {
            error_id: Some("err-1".into()),
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-notice",
        BerryEventPayload::Notice {
            severity: Some("info".into()),
            title: Some("Heads up".into()),
            description: None,
            message: Some("hello".into()),
            code: None,
            source: None,
            data: None,
            in_transcript: None,
        },
    )
    .await;

    // Compaction.
    append(
        store,
        &sid,
        "e-comp-start",
        BerryEventPayload::CompactionStarted {
            compaction_id: Some("c-1".into()),
            trigger: Some("manual".into()),
            tokens_before: None,

            context_window: None,
            model: None,
            provider: None,
            source_command_id: None,
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-comp-sum",
        BerryEventPayload::CompactionSummary {
            compaction_id: Some("c-1".into()),
            summary: "short summary".into(),

            model: None,
            provider: None,
            usage: None,
            max_tokens: None,
            shadowed_range: None,
            shadowed_seqs: None,
            source_command_id: None,
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-comp-done",
        BerryEventPayload::CompactionCompleted {
            compaction_id: Some("c-1".into()),
            tokens_before: Some(9000),
            tokens_after: Some(2000),
            trigger: None,
            duration_ms: None,

            context_window: None,
            model: None,
            provider: None,
            summary_model: None,
            summary_provider: None,
            usage: None,
            source_command_id: None,
        },
    )
    .await;

    // Prompts / wait / artifacts / tools.
    append(
        store,
        &sid,
        "e-prompt-q",
        BerryEventPayload::PromptQueued {
            client_message_id: Some("cm-1".into()),
            local_id: None,
            text: Some("hello".into()),
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-prompt-c",
        BerryEventPayload::PromptConsumed {
            client_message_id: Some("cm-1".into()),
            local_id: None,
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-wait",
        BerryEventPayload::PromptWaitChanged {
            session_id: None,
            waiting: Some(true),
            reason: Some(berry_protocol::PromptWaitReason::AgentTurn),
            since: Some(1_000),
            turn_started_at: Some(1_100),
            last_progress_at: Some(1_200),
            attempts: None,
            machine_busy: None,
            machine_capacity: None,
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-img",
        BerryEventPayload::ArtifactImage {
            image_id: "img-1".into(),
            file_name: Some("a.png".into()),
            mime_type: Some("image/png".into()),
            source: None,
            path: None,
            status: None,
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-diff",
        BerryEventPayload::ArtifactDiff {
            call_id: Some("call-1".into()),
            path: Some("a.rs".into()),
            diff: Some("+x".into()),
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-tool",
        BerryEventPayload::ToolStarted {
            tool: ToolCallRecord {
                call_id: "call-1".into(),
                name: Some("bash".into()),
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-tool-done",
        BerryEventPayload::ToolCompleted {
            tool: ToolCallRecord {
                call_id: "call-1".into(),
                ..Default::default()
            },
        },
    )
    .await;

    // Turn end.
    let mut ended = ev(
        "e-turn-end",
        &sid,
        BerryEventPayload::TurnEnded {
            outcome: "completed".into(),
            stop_reason: Some("end_turn".into()),
            num_turns: Some(2),
            duration_ms: Some(1234),
            error: None,

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    );
    ended.turn_id = Some("turn-1".into());
    store.append_event(&sid, ended).await.unwrap();

    let state: SessionStateProjection = store
        .get_session_state(&sid)
        .await
        .expect("get state")
        .expect("state row exists");

    assert_eq!(state.state.as_deref(), Some("active"));
    let mode = state.mode.as_ref().expect("mode");
    assert_eq!(mode.mode.as_deref(), Some("build"));
    assert_eq!(mode.permission_mode.as_deref(), Some("plan"));
    assert_eq!(mode.interaction_mode.as_deref(), Some("default"));

    // Session row columns were kept in sync with session.mode.changed.
    let session = store.get_session(&sid).await.unwrap().unwrap();
    assert_eq!(session.permission_mode.as_deref(), Some("plan"));
    assert_eq!(session.interaction_mode.as_deref(), Some("default"));

    assert_eq!(state.pending_permissions.len(), 1);
    assert_eq!(state.pending_permissions[0].request_id, "perm-1");
    assert!(state.questions.is_empty(), "resolved question removed");

    let plan = state.plan.as_ref().expect("plan");
    assert_eq!(plan.plan_id, "p-1");
    assert_eq!(plan.entries.as_ref().unwrap()[0].content, "Do it");

    let goal = state.goal.as_ref().expect("goal");
    assert_eq!(goal.goal_id, "g-1");
    assert_eq!(goal.objective, "ship it");
    assert_eq!(goal.status, GoalStatus::Active);
    assert_eq!(goal.token_budget, Some(5000));
    assert_eq!(state.goal_commands.len(), 1);
    assert_eq!(state.goal_commands[0].action, "set");
    assert_eq!(state.goal_commands[0].objective.as_deref(), Some("ship it"));

    assert!(state.workflows.is_empty(), "removed workflow dropped");

    let bg = state
        .background
        .iter()
        .find(|t| t.task_id == "bt-1")
        .expect("bt-1");
    assert_eq!(bg.status, "completed");
    assert_eq!(bg.needs_user_action, Some(false));
    assert_eq!(bg.awaited, None);

    let sub = state
        .subagents
        .iter()
        .find(|s| s.agent_id == "sa-1")
        .expect("sa-1");
    assert_eq!(sub.status, "completed");

    assert_eq!(state.usage.as_ref().unwrap().total_tokens, Some(120));
    assert_eq!(state.usage_round_summaries.len(), 1);
    assert_eq!(state.rate_limit, Some(json!({"remaining": 5})));

    assert_eq!(state.errors.len(), 1);
    assert!(state.errors[0].resolved);
    assert_eq!(state.errors[0].retry.as_ref().unwrap().attempt, Some(1));
    assert_eq!(state.notices.len(), 1);
    assert_eq!(state.notices[0].title.as_deref(), Some("Heads up"));

    assert_eq!(state.compactions.len(), 1);
    assert_eq!(state.compactions[0].status, "completed");
    assert_eq!(
        state.compactions[0].summary.as_deref(),
        Some("short summary")
    );
    assert_eq!(state.compactions[0].tokens_after, Some(2000));

    assert_eq!(state.prompts.len(), 1);
    assert_eq!(state.prompts[0].key, "cm-1");
    assert_eq!(state.prompts[0].status, "consumed");
    assert_eq!(state.prompts[0].text.as_deref(), Some("hello"));
    assert!(state.waiting.as_ref().unwrap().waiting);

    assert_eq!(state.images.len(), 1);
    assert_eq!(state.diffs.len(), 1);
    assert_eq!(state.tools.len(), 1);
    assert_eq!(state.tools[0].status, ToolStatus::Completed);

    assert!(state.active_turn.is_none());
    assert_eq!(state.turns.len(), 1);
    let turn = &state.turns[0];
    assert_eq!(turn.turn_id, "turn-1");
    assert_eq!(turn.outcome.as_deref(), Some("completed"));
    assert_eq!(turn.model.as_deref(), Some("glm-5.4"));
    // A finished turn's status says how it ended (2b0cd4d7): it is no
    // longer left at the status its start gave it.
    assert_eq!(turn.status.as_deref(), Some("completed"));
    assert_eq!(turn.duration_ms, Some(1234));

    // Snapshot consistency: rebuilding from the event log yields the same
    // serialized projection as the incrementally-maintained row.
    let incremental = serde_json::to_value(&state).unwrap();
    let rebuilt = store.rebuild_session_state(&sid).await.expect("rebuild");
    assert_eq!(serde_json::to_value(&rebuilt).unwrap(), incremental);
    db.cleanup().await;
}

#[tokio::test]
async fn error_and_notice_folding_is_bounded_and_dedupes() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "claude").await;

    // 120 repeated identical errors fold into a single entry (latest wins).
    for i in 0..120 {
        let mut event = ev(
            &format!("e-rep-{i}"),
            &sid,
            BerryEventPayload::ErrorOccurred {
                error: ErrorRecord {
                    id: if i % 2 == 0 {
                        "stable-id".into()
                    } else {
                        String::new()
                    },
                    kind: "transport_error".into(),
                    message: "connection reset".into(),
                    code: Some("ECONNRESET".into()),
                    retryable: Some(true),
                    ..Default::default()
                },
            },
        );
        event.timestamp = 1000 + i;
        store.append_event(&sid, event).await.unwrap();
    }
    let state = store.get_session_state(&sid).await.unwrap().unwrap();
    assert_eq!(state.errors.len(), 1, "repeated errors must fold");
    assert_eq!(state.errors[0].seq, Some(120));
    assert_eq!(state.errors[0].timestamp, Some(1119));

    // Distinct error kinds are capped at MAX_PROJECTED_ERRORS.
    for i in 0..(MAX_PROJECTED_ERRORS as i64 + 10) {
        append(
            store,
            &sid,
            &format!("e-distinct-{i}"),
            BerryEventPayload::ErrorOccurred {
                error: ErrorRecord {
                    id: format!("err-{i}"),
                    kind: "provider_error".into(),
                    message: format!("distinct failure {i}"),
                    ..Default::default()
                },
            },
        )
        .await;
    }
    let state = store.get_session_state(&sid).await.unwrap().unwrap();
    assert_eq!(state.errors.len(), MAX_PROJECTED_ERRORS);
    // Oldest entries dropped; newest kept.
    assert_eq!(
        state.errors.last().unwrap().error.id,
        format!("err-{}", MAX_PROJECTED_ERRORS + 9)
    );

    // 80 identical notices fold into one entry.
    for i in 0..80 {
        append(
            store,
            &sid,
            &format!("e-notice-rep-{i}"),
            BerryEventPayload::Notice {
                severity: Some("warning".into()),
                title: Some("Retrying".into()),
                description: Some("attempt".into()),
                message: Some("still retrying".into()),
                code: None,
                source: None,
                data: None,
                in_transcript: None,
            },
        )
        .await;
    }
    let state = store.get_session_state(&sid).await.unwrap().unwrap();
    assert_eq!(state.notices.len(), 1);

    // Distinct notices are capped at MAX_PROJECTED_NOTICES.
    for i in 0..(MAX_PROJECTED_NOTICES + 10) {
        append(
            store,
            &sid,
            &format!("e-notice-distinct-{i}"),
            BerryEventPayload::Notice {
                severity: Some("info".into()),
                title: Some(format!("notice {i}")),
                description: None,
                message: None,
                code: None,
                source: None,
                data: None,
                in_transcript: None,
            },
        )
        .await;
    }
    let state = store.get_session_state(&sid).await.unwrap().unwrap();
    assert_eq!(state.notices.len(), MAX_PROJECTED_NOTICES);
    let expected_title = format!("notice {}", MAX_PROJECTED_NOTICES + 9);
    assert_eq!(
        state.notices.last().unwrap().title.as_deref(),
        Some(expected_title.as_str())
    );
    db.cleanup().await;
}

#[tokio::test]
async fn background_snapshot_attention_and_lost_projection() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "claude").await;

    append(
        store,
        &sid,
        "bg-1",
        BerryEventPayload::BackgroundStarted {
            task: BackgroundTaskRecord {
                task_id: "bt-1".into(),
                kind: "command".into(),
                status: String::new(),
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "bg-2",
        BerryEventPayload::BackgroundStarted {
            task: BackgroundTaskRecord {
                task_id: "bt-2".into(),
                kind: "monitor".into(),
                status: String::new(),
                ..Default::default()
            },
        },
    )
    .await;
    let state = store.get_session_state(&sid).await.unwrap().unwrap();
    assert_eq!(state.background.len(), 2);
    assert!(state.background.iter().all(|t| t.status == "running"));
    assert_eq!(state.background[0].task_id, "bt-1", "sorted by taskId");

    // Snapshot replaces the whole set.
    append(
        store,
        &sid,
        "bg-snap",
        BerryEventPayload::BackgroundSnapshot {
            tasks: vec![BackgroundTaskRecord {
                task_id: "bt-3".into(),
                kind: "command".into(),
                status: "running".into(),
                awaited: Some(true),
                ..Default::default()
            }],
        },
    )
    .await;
    let state = store.get_session_state(&sid).await.unwrap().unwrap();
    assert_eq!(state.background.len(), 1);
    assert_eq!(state.background[0].task_id, "bt-3");
    assert_eq!(state.background[0].awaited, Some(true));

    // Attention marks needsUserAction + waiting.
    append(
        store,
        &sid,
        "bg-attn",
        BerryEventPayload::BackgroundAttention {
            task: BackgroundTaskRecord {
                task_id: "bt-3".into(),
                ..Default::default()
            },
        },
    )
    .await;
    let state = store.get_session_state(&sid).await.unwrap().unwrap();
    assert_eq!(state.background[0].status, "waiting");
    assert_eq!(state.background[0].needs_user_action, Some(true));

    // Lost removes the task.
    append(
        store,
        &sid,
        "bg-lost",
        BerryEventPayload::BackgroundLost {
            task_id: "bt-3".into(),
            reason: Some("runner_offline".into()),
        },
    )
    .await;
    let state = store.get_session_state(&sid).await.unwrap().unwrap();
    // A real loss is kept as a terminal/lost task for the status/panel; only
    // `promoted` placeholder hand-offs are removed.
    assert_eq!(state.background.len(), 1);
    assert_eq!(state.background[0].status, "lost");
    db.cleanup().await;
}

#[tokio::test]
async fn fork_copies_projection_and_rewind_folds_what_it_keeps() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "claude").await;
    store
        .set_session_modes(&sid, Some("plan"), Some("default"))
        .await
        .unwrap();
    append(
        store,
        &sid,
        "f-goal",
        BerryEventPayload::GoalUpdated {
            goal: GoalRecord {
                goal_id: "g-1".into(),
                objective: "contains me".into(),
                status: GoalStatus::Active,
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "f-plan",
        BerryEventPayload::PlanUpdated {
            plan: PlanRecord {
                plan_id: "p-1".into(),
                kind: Some("proposed_plan".into()),
                status: None,
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "f-bg",
        BerryEventPayload::BackgroundStarted {
            task: BackgroundTaskRecord {
                task_id: "bt-1".into(),
                kind: "command".into(),
                status: "running".into(),
                ..Default::default()
            },
        },
    )
    .await;

    let fork = store
        .fork_session(&sid, Some("fork-proj".into()), None, None)
        .await
        .unwrap();
    assert_eq!(fork.permission_mode.as_deref(), Some("plan"));
    assert_eq!(fork.interaction_mode.as_deref(), Some("default"));
    let fork_state = store.get_session_state("fork-proj").await.unwrap().unwrap();
    assert_eq!(fork_state.goal.as_ref().unwrap().objective, "contains me");
    assert_eq!(fork_state.plan.as_ref().unwrap().plan_id, "p-1");
    assert_eq!(fork_state.background.len(), 1);
    assert_eq!(
        fork_state.mode.as_ref().unwrap().permission_mode.as_deref(),
        Some("plan")
    );
    // Fork projection matches rebuild from its copied log.
    assert_eq!(
        serde_json::to_value(&fork_state).unwrap(),
        serde_json::to_value(store.rebuild_session_state("fork-proj").await.unwrap()).unwrap()
    );

    // Rewind makes the source projection the fold of what it keeps of the log
    // (what a rebuild from that log gives), and retains session mode columns.
    store.rewind_session(&sid, 3).await.unwrap();
    let rewound = store.get_session_state(&sid).await.unwrap();
    assert_eq!(
        rewound
            .as_ref()
            .map(|state| serde_json::to_value(state).unwrap()),
        Some(serde_json::to_value(store.rebuild_session_state(&sid).await.unwrap()).unwrap())
    );
    let source = store.get_session(&sid).await.unwrap().unwrap();
    assert_eq!(source.permission_mode.as_deref(), Some("plan"));
    assert_eq!(source.interaction_mode.as_deref(), Some("default"));
    // What the kept log says stays said — all three events are before the cut —
    // and a new event folds in after them.
    append(
        store,
        &sid,
        "rw-1",
        BerryEventPayload::SessionStateChanged {
            state: "active".into(),
        },
    )
    .await;
    let fresh = store.get_session_state(&sid).await.unwrap().unwrap();
    assert_eq!(fresh.goal.as_ref().unwrap().objective, "contains me");
    assert_eq!(fresh.plan.as_ref().unwrap().plan_id, "p-1");
    assert_eq!(fresh.background.len(), 1);
    assert_eq!(fresh.state.as_deref(), Some("active"));
    db.cleanup().await
}

#[tokio::test]
async fn session_mode_columns_and_event_roundtrip() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "codex").await;

    let before = store.get_session(&sid).await.unwrap().unwrap();
    assert!(before.permission_mode.is_none());
    assert!(before.interaction_mode.is_none());

    let updated = store
        .set_session_modes(&sid, Some("yolo"), None)
        .await
        .unwrap();
    assert_eq!(updated.permission_mode.as_deref(), Some("yolo"));
    assert!(updated.interaction_mode.is_none());
    let dto = updated.to_dto();
    assert_eq!(dto.permission_mode.as_deref(), Some("yolo"));
    assert!(dto.interaction_mode.is_none());

    // Updating only interaction keeps permission unchanged.
    let updated = store
        .set_session_modes(&sid, None, Some("plan"))
        .await
        .unwrap();
    assert_eq!(updated.permission_mode.as_deref(), Some("yolo"));
    assert_eq!(updated.interaction_mode.as_deref(), Some("plan"));

    // A mode event from the runner also syncs the session columns and state.
    append(
        store,
        &sid,
        "mode-ev",
        BerryEventPayload::SessionModeChanged {
            mode: None,
            permission_mode: Some("read-only".into()),
            interaction_mode: None,
        },
    )
    .await;
    let after = store.get_session(&sid).await.unwrap().unwrap();
    assert_eq!(after.permission_mode.as_deref(), Some("read-only"));
    assert_eq!(after.interaction_mode.as_deref(), Some("plan"));
    let state = store.get_session_state(&sid).await.unwrap().unwrap();
    let mode = state.mode.unwrap();
    assert_eq!(mode.permission_mode.as_deref(), Some("read-only"));
    assert_eq!(mode.interaction_mode.as_deref(), Some("plan"));

    // Unknown session -> SessionNotFound.
    let err = store
        .set_session_modes("missing", Some("default"), None)
        .await;
    assert!(matches!(
        err,
        Err(berry_store::StoreError::SessionNotFound(_))
    ));
    db.cleanup().await;
}

#[tokio::test]
async fn projection_ignores_irrelevant_and_unknown_payloads() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "claude").await;
    // Message deltas are intentionally not part of session_state.
    store
        .append_event(
            &sid,
            ev(
                "delta-1",
                &sid,
                BerryEventPayload::MessageDelta {
                    stream: berry_protocol::StreamRef::text("s1"),
                    offset: 0,
                    delta: "hi".into(),
                    revision: None,
                },
            ),
        )
        .await
        .unwrap();
    // The state row is only written when an event actually changes the
    // projection; reading it reads as the empty projection either way.
    let state = store
        .get_session_state(&sid)
        .await
        .unwrap()
        .unwrap_or_default();
    assert!(state.goal.is_none());
    assert!(state.plan.is_none());
    assert!(state.workflows.is_empty());
    assert!(state.errors.is_empty());
    db.cleanup().await;
}
