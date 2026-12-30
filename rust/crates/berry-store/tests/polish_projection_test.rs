mod common;

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, CommandRunRecord, SessionCatalogRecord,
    SessionCommandRecord, SessionConfigRecord, UsageRecord,
};
use berry_store::{NewSession, Store};
use common::TempDb;
use serde_json::json;

const SKIP: &str = "skipping polish_projection_test: BERRY_TEST_MYSQL_URL is not set";

fn ev(id: &str, sid: &str, payload: BerryEventPayload) -> BerryEvent {
    BerryEvent::new(id, sid, Channel::State, payload)
}

async fn append(store: &Store, sid: &str, id: &str, payload: BerryEventPayload) {
    store
        .append_event(sid, ev(id, sid, payload))
        .await
        .expect("append event");
}

#[tokio::test]
async fn config_catalog_usage_and_commands_project_and_persist() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = store
        .create_session(NewSession {
            tag: Some("polish".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session")
        .id;

    let mut extra = serde_json::Map::new();
    extra.insert("vendorFlag".into(), json!(true));
    append(
        store,
        &sid,
        "e-config-1",
        BerryEventPayload::SessionConfigChanged {
            config: SessionConfigRecord {
                model: Some("glm-5.4".into()),
                permission_mode: Some("acceptEdits".into()),
                reasoning_effort: Some("high".into()),
                reason: Some("init".into()),
                extra,
                ..Default::default()
            },
        },
    )
    .await;
    // Partial update keeps the earlier model.
    append(
        store,
        &sid,
        "e-config-2",
        BerryEventPayload::SessionConfigChanged {
            config: SessionConfigRecord {
                reasoning_effort: Some("max".into()),
                reason: Some("settings".into()),
                ..Default::default()
            },
        },
    )
    .await;
    let state = store.get_session_state(&sid).await.unwrap().unwrap();
    let config = state.config.as_ref().expect("config snapshot");
    assert_eq!(config.model.as_deref(), Some("glm-5.4"));
    assert_eq!(config.reasoning_effort.as_deref(), Some("max"));
    assert_eq!(config.permission_mode.as_deref(), Some("acceptEdits"));
    assert_eq!(config.extra.get("vendorFlag"), Some(&json!(true)));
    assert_eq!(
        state
            .mode
            .as_ref()
            .and_then(|m| m.permission_mode.as_deref()),
        Some("acceptEdits")
    );
    let row = store.get_session(&sid).await.unwrap().unwrap();
    assert_eq!(row.model.as_deref(), Some("glm-5.4"));
    assert_eq!(row.permission_mode.as_deref(), Some("acceptEdits"));

    append(
        store,
        &sid,
        "e-catalog",
        BerryEventPayload::SessionCommandsChanged {
            catalog: SessionCatalogRecord {
                commands: vec![SessionCommandRecord {
                    name: "compact".into(),
                    description: Some("Compact context".into()),
                    kind: Some("slash_command".into()),
                    argument_hint: None,
                }],
                tools: vec!["Bash".into()],
                skills: vec!["pdf".into()],
                agents: vec![],
                mcp_servers: vec![json!({"name": "berry"})],
                models: vec![],
            },
        },
    )
    .await;

    append(
        store,
        &sid,
        "e-usage",
        BerryEventPayload::UsageUpdated {
            usage: UsageRecord {
                input_tokens: 100,
                output_tokens: 20,
                context_tokens: Some(300),
                context_window: Some(1000),
                ..Default::default()
            },
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-thinking",
        BerryEventPayload::UsageThinking {
            tokens: 42,
            delta: Some(5),
            model: Some("glm-5.4".into()),
        },
    )
    .await;

    append(
        store,
        &sid,
        "e-cmd-start",
        BerryEventPayload::CommandStarted {
            command_id: "cmd-1".into(),
            name: "compact".into(),
            args: Some("--focus=api".into()),
            source: Some("slash".into()),
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-cmd-done",
        BerryEventPayload::CommandCompleted {
            command_id: "cmd-1".into(),
            name: Some("compact".into()),
            outcome: "success".into(),
            output: Some("compacted".into()),
            source_event_seq: Some(9),
        },
    )
    .await;

    append(
        store,
        &sid,
        "e-notice",
        BerryEventPayload::Notice {
            severity: Some("warning".into()),
            title: Some("Config warning".into()),
            description: Some("ignored key".into()),
            message: None,
            code: Some("config_warning".into()),
            source: Some("codex".into()),
            data: Some(json!({"path": "config.toml"})),
            in_transcript: None,
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-image",
        BerryEventPayload::ArtifactImage {
            image_id: "img-1".into(),
            file_name: Some("a.png".into()),
            mime_type: Some("image/png".into()),
            source: None,
            path: Some("/tmp/a.png".into()),
            status: Some("generated".into()),
        },
    )
    .await;
    append(
        store,
        &sid,
        "e-comp-start",
        BerryEventPayload::CompactionStarted {
            compaction_id: Some("cmp-1".into()),
            trigger: Some("manual".into()),
            tokens_before: Some(900),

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
        "e-comp-done",
        BerryEventPayload::CompactionCompleted {
            compaction_id: Some("cmp-1".into()),
            tokens_before: Some(900),
            tokens_after: Some(200),
            trigger: Some("manual".into()),
            duration_ms: Some(1500),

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

    let state = store.get_session_state(&sid).await.unwrap().unwrap();
    let catalog = state.catalog.as_ref().expect("catalog");
    assert_eq!(catalog.commands[0].name, "compact");
    assert_eq!(catalog.tools, vec!["Bash"]);
    assert_eq!(catalog.mcp_servers.len(), 1);
    let usage = state.usage.as_ref().expect("usage");
    assert_eq!(usage.input_tokens, 100);
    assert_eq!(usage.context_tokens, Some(300));
    assert_eq!(usage.thought_tokens, Some(42));
    assert_eq!(usage.model.as_deref(), Some("glm-5.4"));
    let command: &CommandRunRecord = &state.commands[0];
    assert_eq!(command.command_id, "cmd-1");
    assert_eq!(command.outcome.as_deref(), Some("success"));
    assert_eq!(command.output.as_deref(), Some("compacted"));
    assert_eq!(command.source_event_seq, Some(9));
    assert_eq!(command.args.as_deref(), Some("--focus=api"));
    let notice = &state.notices[0];
    assert_eq!(notice.code.as_deref(), Some("config_warning"));
    assert_eq!(notice.source.as_deref(), Some("codex"));
    assert_eq!(notice.data, Some(json!({"path": "config.toml"})));
    let image = &state.images[0];
    assert_eq!(image.path.as_deref(), Some("/tmp/a.png"));
    assert_eq!(image.status.as_deref(), Some("generated"));
    let compaction = &state.compactions[0];
    assert_eq!(compaction.tokens_before, Some(900));
    assert_eq!(compaction.duration_ms, Some(1500));
    assert_eq!(compaction.trigger.as_deref(), Some("manual"));
}
