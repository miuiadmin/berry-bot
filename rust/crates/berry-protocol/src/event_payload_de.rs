//! Hand-written streaming `Deserialize` for [`super::BerryEventPayload`].
//!
//! The derived serde implementation for an internally tagged enum buffers the
//! whole payload in `serde`'s private `Content` tree and re-deserializes each
//! variant through `ContentDeserializer`; compiling that for every variant pulls
//! ~430 KB of duplicated visitor code into the browser wasm (`2.2-W1-02`).
//! This module reads the `type` tag straight from the map and hands the remaining
//! entries to a per-variant field struct, so the wire format and defaults stay
//! identical without the intermediate content buffer. When the tag is not the
//! first field (e.g. a `serde_json::Value` map), entries are re-ordered through
//! the streaming reader instead, which keeps `serde_json::value::de` out of the
//! per-type monomorphizations.

use serde::de::value::MapAccessDeserializer;
use serde::de::{self, IgnoredAny, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

use super::{BerryEventPayload, PromptWaitReason};
use crate::records::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnStartedFields {
    trigger: Option<String>,
    started_modes: Option<Value>,
    model: Option<String>,
    attempt: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnUpdatedFields {
    status: Option<String>,
    data: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnEndedFields {
    outcome: String,
    stop_reason: Option<String>,
    num_turns: Option<u32>,
    duration_ms: Option<i64>,
    error: Option<String>,
    error_id: Option<String>,
    error_kind: Option<String>,
    exit_code: Option<i64>,
    signal: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionStateChangedFields {
    state: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionModeChangedFields {
    mode: Option<String>,
    permission_mode: Option<String>,
    interaction_mode: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionConfigChangedFields {
    config: SessionConfigRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionModelChangedFields {
    transition: ModelTransitionRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentStatusChangedFields {
    status: AgentStatusRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionCommandsChangedFields {
    catalog: SessionCatalogRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionTitleChangedFields {
    title: String,
    previous_title: Option<String>,
    actor: Option<String>,
    reason: Option<String>,
    cleared: Option<bool>,
    applied: Option<bool>,
    locked: Option<bool>,
    rename_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandStartedFields {
    command_id: String,
    name: String,
    args: Option<String>,
    source: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandCompletedFields {
    command_id: String,
    name: Option<String>,
    outcome: String,
    output: Option<String>,
    source_event_seq: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageSnapshotFields {
    stream: StreamRef,
    offset: u64,
    revision: u64,
    text: String,
    item_id: Option<String>,
    live: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageDeltaFields {
    stream: StreamRef,
    offset: u64,
    delta: String,
    revision: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageSettledFields {
    stream: StreamRef,
    item_id: Option<String>,
    final_text: String,
    supersedes_stream_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThinkingSnapshotFields {
    stream: StreamRef,
    offset: u64,
    revision: u64,
    text: String,
    item_id: Option<String>,
    live: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThinkingDeltaFields {
    stream: StreamRef,
    offset: u64,
    delta: String,
    revision: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThinkingSettledFields {
    stream: StreamRef,
    item_id: Option<String>,
    final_text: String,
    supersedes_stream_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolStartedFields {
    tool: ToolCallRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolUpdatedFields {
    tool: ToolCallRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolOutputFields {
    tool: ToolCallRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolDiffFields {
    tool: ToolCallRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolCompletedFields {
    tool: ToolCallRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolFailedFields {
    tool: ToolCallRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolCancelledFields {
    tool: ToolCallRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionRequestedFields {
    request: PermissionRequestRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionResolvedFields {
    request_id: String,
    option_id: Option<String>,
    outcome: String,
    resolved_by: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionCancelledFields {
    request_id: String,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuestionRequestedFields {
    question: QuestionRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuestionResolvedFields {
    request_id: String,
    answers: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuestionCancelledFields {
    request_id: String,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlanUpdatedFields {
    plan: PlanRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlanRemovedFields {
    plan_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalCommandFields {
    action: String,
    objective: Option<String>,
    executed_locally: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalUpdatedFields {
    goal: GoalRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalClearedFields {
    goal_id: Option<String>,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubagentStartedFields {
    subagent: SubagentRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubagentUpdatedFields {
    subagent: SubagentRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubagentCompletedFields {
    subagent: SubagentRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubagentFailedFields {
    subagent: SubagentRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubagentCancelledFields {
    subagent: SubagentRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkflowStartedFields {
    workflow: WorkflowRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkflowUpdatedFields {
    workflow: WorkflowRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkflowBackgroundedFields {
    workflow: WorkflowRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkflowCompletedFields {
    workflow: WorkflowRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkflowFailedFields {
    workflow: WorkflowRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkflowCancelledFields {
    workflow: WorkflowRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkflowRemovedFields {
    workflow_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundStartedFields {
    task: BackgroundTaskRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundUpdatedFields {
    task: BackgroundTaskRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundFinishedFields {
    task: BackgroundTaskRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundSnapshotFields {
    tasks: Vec<BackgroundTaskRecord>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundLostFields {
    task_id: String,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundAttentionFields {
    task: BackgroundTaskRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageUpdatedFields {
    usage: UsageRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageRoundSummaryFields {
    summary: UsageRoundSummaryRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageRateLimitFields {
    info: RateLimitRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageThinkingFields {
    tokens: i64,
    delta: Option<i64>,
    model: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ErrorOccurredFields {
    error: ErrorRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ErrorRetryFields {
    error: Option<ErrorRecord>,
    attempt: Option<u32>,
    max_attempts: Option<u32>,
    retry_after_ms: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ErrorResolvedFields {
    error_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoticeFields {
    severity: Option<String>,
    title: Option<String>,
    description: Option<String>,
    message: Option<String>,
    code: Option<String>,
    source: Option<String>,
    data: Option<Value>,
    in_transcript: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompactionStartedFields {
    compaction_id: Option<String>,
    trigger: Option<String>,
    tokens_before: Option<i64>,
    context_window: Option<i64>,
    model: Option<String>,
    provider: Option<String>,
    source_command_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompactionSummaryFields {
    compaction_id: Option<String>,
    summary: String,
    model: Option<String>,
    provider: Option<String>,
    usage: Option<serde_json::Value>,
    max_tokens: Option<i64>,
    shadowed_range: Option<serde_json::Value>,
    shadowed_seqs: Option<Vec<i64>>,
    source_command_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompactionCompletedFields {
    compaction_id: Option<String>,
    tokens_before: Option<i64>,
    tokens_after: Option<i64>,
    trigger: Option<String>,
    duration_ms: Option<i64>,
    context_window: Option<i64>,
    model: Option<String>,
    provider: Option<String>,
    summary_model: Option<String>,
    summary_provider: Option<String>,
    usage: Option<serde_json::Value>,
    source_command_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompactionFailedFields {
    compaction_id: Option<String>,
    error: String,
    trigger: Option<String>,
    error_kind: Option<String>,
    error_id: Option<String>,
    tokens_before: Option<i64>,
    model: Option<String>,
    provider: Option<String>,
    retryable: Option<bool>,
    source_command_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArtifactImageFields {
    image_id: String,
    file_name: Option<String>,
    mime_type: Option<String>,
    source: Option<Value>,
    path: Option<String>,
    status: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArtifactDiffFields {
    call_id: Option<String>,
    path: Option<String>,
    diff: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArtifactFileFields {
    file_id: String,
    filename: String,
    mime_type: String,
    size: i64,
    sha256: Option<String>,
    title: Option<String>,
    caption: Option<String>,
    expires_at: Option<i64>,
    call_id: Option<String>,
    display_mode: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    duration_ms: Option<i64>,
    poster_file_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptQueuedFields {
    client_message_id: Option<String>,
    local_id: Option<String>,
    text: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptConsumedFields {
    client_message_id: Option<String>,
    local_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptSteeredFields {
    client_message_id: Option<String>,
    local_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptCancelledFields {
    client_message_id: Option<String>,
    local_id: Option<String>,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptRequeuedFields {
    client_message_id: Option<String>,
    local_id: Option<String>,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptIndeterminateFields {
    client_message_id: Option<String>,
    local_id: Option<String>,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptDeliveryVerifiedFields {
    client_message_id: Option<String>,
    local_id: Option<String>,
    verdict: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionTasksChangedFields {
    session_id: Option<String>,
    task_id: Option<String>,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptWaitChangedFields {
    session_id: Option<String>,
    waiting: Option<bool>,
    reason: Option<PromptWaitReason>,
    since: Option<i64>,
    turn_started_at: Option<i64>,
    last_progress_at: Option<i64>,
    attempts: Option<u32>,
    machine_busy: Option<u32>,
    machine_capacity: Option<u32>,
}

impl<'de> Deserialize<'de> for BerryEventPayload {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct PayloadVisitor;

        impl<'de> Visitor<'de> for PayloadVisitor {
            type Value = BerryEventPayload;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a BerryEventPayload object with a `type` tag")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let Some(first_key) = map.next_key::<String>()? else {
                    return Err(de::Error::missing_field("type"));
                };
                if first_key == "type" {
                    let tag: String = map.next_value()?;
                    return dispatch(&tag, map);
                }
                // The tag is not first (e.g. `serde_json::Value` maps iterate
                // in key order). Collect the entries as values, put `type`
                // first and re-enter through the streaming string reader so no
                // extra per-type `serde_json::value::de` copies are compiled.
                let mut entries: Vec<(String, Value)> = Vec::new();
                let first_value: Value = map.next_value()?;
                entries.push((first_key, first_value));
                let mut tag: Option<String> = None;
                while let Some(key) = map.next_key::<String>()? {
                    let value: Value = map.next_value()?;
                    if key == "type" {
                        let as_str = value.as_str().ok_or_else(|| {
                            de::Error::custom("BerryEventPayload `type` must be a string")
                        })?;
                        tag = Some(as_str.to_string());
                    } else {
                        entries.push((key, value));
                    }
                }
                let tag = tag.ok_or_else(|| de::Error::missing_field("type"))?;
                let mut text = String::from("{\"type\":");
                let encoded_tag = serde_json::to_string(&tag).map_err(de::Error::custom)?;
                text.push_str(&encoded_tag);
                for (key, value) in entries {
                    text.push(',');
                    text.push_str(&serde_json::to_string(&key).map_err(de::Error::custom)?);
                    text.push(':');
                    text.push_str(&serde_json::to_string(&value).map_err(de::Error::custom)?);
                }
                text.push('}');
                serde_json::from_str::<BerryEventPayload>(&text).map_err(de::Error::custom)
            }
        }

        deserializer.deserialize_map(PayloadVisitor)
    }
}

fn dispatch<'de, A: MapAccess<'de>>(tag: &str, mut map: A) -> Result<BerryEventPayload, A::Error> {
    match tag {
        "turn.started" => {
            let v = TurnStartedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::TurnStarted {
                trigger: v.trigger,
                started_modes: v.started_modes,
                model: v.model,
                attempt: v.attempt,
            })
        }
        "turn.updated" => {
            let v = TurnUpdatedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::TurnUpdated {
                status: v.status,
                data: v.data,
            })
        }
        "turn.ended" => {
            let v = TurnEndedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::TurnEnded {
                outcome: v.outcome,
                stop_reason: v.stop_reason,
                num_turns: v.num_turns,
                duration_ms: v.duration_ms,
                error: v.error,
                error_id: v.error_id,
                error_kind: v.error_kind,
                exit_code: v.exit_code,
                signal: v.signal,
            })
        }
        "session.state.changed" => {
            let v = SessionStateChangedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::SessionStateChanged { state: v.state })
        }
        "session.mode.changed" => {
            let v = SessionModeChangedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::SessionModeChanged {
                mode: v.mode,
                permission_mode: v.permission_mode,
                interaction_mode: v.interaction_mode,
            })
        }
        "session.config.changed" => {
            let v = SessionConfigChangedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::SessionConfigChanged { config: v.config })
        }
        "session.model.changed" => {
            let v = SessionModelChangedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::SessionModelChanged {
                transition: v.transition,
            })
        }
        "agent.status.changed" => {
            let v = AgentStatusChangedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::AgentStatusChanged { status: v.status })
        }
        "session.commands.changed" => {
            let v = SessionCommandsChangedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::SessionCommandsChanged { catalog: v.catalog })
        }
        "session.title.changed" => {
            let v = SessionTitleChangedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::SessionTitleChanged {
                title: v.title,
                previous_title: v.previous_title,
                actor: v.actor,
                reason: v.reason,
                cleared: v.cleared,
                applied: v.applied,
                locked: v.locked,
                rename_id: v.rename_id,
            })
        }
        "command.started" => {
            let v = CommandStartedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::CommandStarted {
                command_id: v.command_id,
                name: v.name,
                args: v.args,
                source: v.source,
            })
        }
        "command.completed" => {
            let v = CommandCompletedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::CommandCompleted {
                command_id: v.command_id,
                name: v.name,
                outcome: v.outcome,
                output: v.output,
                source_event_seq: v.source_event_seq,
            })
        }
        "message.snapshot" => {
            let v = MessageSnapshotFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::MessageSnapshot {
                stream: v.stream,
                offset: v.offset,
                revision: v.revision,
                text: v.text,
                item_id: v.item_id,
                live: v.live,
            })
        }
        "message.delta" => {
            let v = MessageDeltaFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::MessageDelta {
                stream: v.stream,
                offset: v.offset,
                delta: v.delta,
                revision: v.revision,
            })
        }
        "message.settled" => {
            let v = MessageSettledFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::MessageSettled {
                stream: v.stream,
                item_id: v.item_id,
                final_text: v.final_text,
                supersedes_stream_id: v.supersedes_stream_id,
            })
        }
        "thinking.snapshot" => {
            let v = ThinkingSnapshotFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ThinkingSnapshot {
                stream: v.stream,
                offset: v.offset,
                revision: v.revision,
                text: v.text,
                item_id: v.item_id,
                live: v.live,
            })
        }
        "thinking.delta" => {
            let v = ThinkingDeltaFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ThinkingDelta {
                stream: v.stream,
                offset: v.offset,
                delta: v.delta,
                revision: v.revision,
            })
        }
        "thinking.settled" => {
            let v = ThinkingSettledFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ThinkingSettled {
                stream: v.stream,
                item_id: v.item_id,
                final_text: v.final_text,
                supersedes_stream_id: v.supersedes_stream_id,
            })
        }
        "tool.started" => {
            let v = ToolStartedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ToolStarted { tool: v.tool })
        }
        "tool.updated" => {
            let v = ToolUpdatedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ToolUpdated { tool: v.tool })
        }
        "tool.output" => {
            let v = ToolOutputFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ToolOutput { tool: v.tool })
        }
        "tool.diff" => {
            let v = ToolDiffFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ToolDiff { tool: v.tool })
        }
        "tool.completed" => {
            let v = ToolCompletedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ToolCompleted { tool: v.tool })
        }
        "tool.failed" => {
            let v = ToolFailedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ToolFailed { tool: v.tool })
        }
        "tool.cancelled" => {
            let v = ToolCancelledFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ToolCancelled { tool: v.tool })
        }
        "permission.requested" => {
            let v = PermissionRequestedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PermissionRequested { request: v.request })
        }
        "permission.resolved" => {
            let v = PermissionResolvedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PermissionResolved {
                request_id: v.request_id,
                option_id: v.option_id,
                outcome: v.outcome,
                resolved_by: v.resolved_by,
            })
        }
        "permission.cancelled" => {
            let v = PermissionCancelledFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PermissionCancelled {
                request_id: v.request_id,
                reason: v.reason,
            })
        }
        "question.requested" => {
            let v = QuestionRequestedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::QuestionRequested {
                question: v.question,
            })
        }
        "question.resolved" => {
            let v = QuestionResolvedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::QuestionResolved {
                request_id: v.request_id,
                answers: v.answers,
            })
        }
        "question.cancelled" => {
            let v = QuestionCancelledFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::QuestionCancelled {
                request_id: v.request_id,
                reason: v.reason,
            })
        }
        "plan.updated" => {
            let v = PlanUpdatedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PlanUpdated { plan: v.plan })
        }
        "plan.removed" => {
            let v = PlanRemovedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PlanRemoved { plan_id: v.plan_id })
        }
        "goal.command" => {
            let v = GoalCommandFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::GoalCommand {
                action: v.action,
                objective: v.objective,
                executed_locally: v.executed_locally,
            })
        }
        "goal.updated" => {
            let v = GoalUpdatedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::GoalUpdated { goal: v.goal })
        }
        "goal.cleared" => {
            let v = GoalClearedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::GoalCleared {
                goal_id: v.goal_id,
                reason: v.reason,
            })
        }
        "subagent.started" => {
            let v = SubagentStartedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::SubagentStarted {
                subagent: v.subagent,
            })
        }
        "subagent.updated" => {
            let v = SubagentUpdatedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::SubagentUpdated {
                subagent: v.subagent,
            })
        }
        "subagent.completed" => {
            let v = SubagentCompletedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::SubagentCompleted {
                subagent: v.subagent,
            })
        }
        "subagent.failed" => {
            let v = SubagentFailedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::SubagentFailed {
                subagent: v.subagent,
            })
        }
        "subagent.cancelled" => {
            let v = SubagentCancelledFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::SubagentCancelled {
                subagent: v.subagent,
            })
        }
        "workflow.started" => {
            let v = WorkflowStartedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::WorkflowStarted {
                workflow: v.workflow,
            })
        }
        "workflow.updated" => {
            let v = WorkflowUpdatedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::WorkflowUpdated {
                workflow: v.workflow,
            })
        }
        "workflow.backgrounded" => {
            let v = WorkflowBackgroundedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::WorkflowBackgrounded {
                workflow: v.workflow,
            })
        }
        "workflow.completed" => {
            let v = WorkflowCompletedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::WorkflowCompleted {
                workflow: v.workflow,
            })
        }
        "workflow.failed" => {
            let v = WorkflowFailedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::WorkflowFailed {
                workflow: v.workflow,
            })
        }
        "workflow.cancelled" => {
            let v = WorkflowCancelledFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::WorkflowCancelled {
                workflow: v.workflow,
            })
        }
        "workflow.removed" => {
            let v = WorkflowRemovedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::WorkflowRemoved {
                workflow_id: v.workflow_id,
            })
        }
        "background.started" => {
            let v = BackgroundStartedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::BackgroundStarted { task: v.task })
        }
        "background.updated" => {
            let v = BackgroundUpdatedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::BackgroundUpdated { task: v.task })
        }
        "background.finished" => {
            let v = BackgroundFinishedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::BackgroundFinished { task: v.task })
        }
        "background.snapshot" => {
            let v = BackgroundSnapshotFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::BackgroundSnapshot { tasks: v.tasks })
        }
        "background.lost" => {
            let v = BackgroundLostFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::BackgroundLost {
                task_id: v.task_id,
                reason: v.reason,
            })
        }
        "background.attention" => {
            let v = BackgroundAttentionFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::BackgroundAttention { task: v.task })
        }
        "usage.updated" => {
            let v = UsageUpdatedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::UsageUpdated { usage: v.usage })
        }
        "usage.round_summary" => {
            let v = UsageRoundSummaryFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::UsageRoundSummary { summary: v.summary })
        }
        "usage.rate_limit" => {
            let v = UsageRateLimitFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::UsageRateLimit { info: v.info })
        }
        "usage.thinking" => {
            let v = UsageThinkingFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::UsageThinking {
                tokens: v.tokens,
                delta: v.delta,
                model: v.model,
            })
        }
        "error.occurred" => {
            let v = ErrorOccurredFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ErrorOccurred { error: v.error })
        }
        "error.retry" => {
            let v = ErrorRetryFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ErrorRetry {
                error: v.error,
                attempt: v.attempt,
                max_attempts: v.max_attempts,
                retry_after_ms: v.retry_after_ms,
            })
        }
        "error.resolved" => {
            let v = ErrorResolvedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ErrorResolved {
                error_id: v.error_id,
            })
        }
        "notice" => {
            let v = NoticeFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::Notice {
                severity: v.severity,
                title: v.title,
                description: v.description,
                message: v.message,
                code: v.code,
                source: v.source,
                data: v.data,
                in_transcript: v.in_transcript,
            })
        }
        "context.compaction.started" => {
            let v = CompactionStartedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::CompactionStarted {
                compaction_id: v.compaction_id,
                trigger: v.trigger,
                tokens_before: v.tokens_before,
                context_window: v.context_window,
                model: v.model,
                provider: v.provider,
                source_command_id: v.source_command_id,
            })
        }
        "context.compaction.summary" => {
            let v = CompactionSummaryFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::CompactionSummary {
                compaction_id: v.compaction_id,
                summary: v.summary,
                model: v.model,
                provider: v.provider,
                usage: v.usage,
                max_tokens: v.max_tokens,
                shadowed_range: v.shadowed_range,
                shadowed_seqs: v.shadowed_seqs,
                source_command_id: v.source_command_id,
            })
        }
        "context.compaction.completed" => {
            let v = CompactionCompletedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::CompactionCompleted {
                compaction_id: v.compaction_id,
                tokens_before: v.tokens_before,
                tokens_after: v.tokens_after,
                trigger: v.trigger,
                duration_ms: v.duration_ms,
                context_window: v.context_window,
                model: v.model,
                provider: v.provider,
                summary_model: v.summary_model,
                summary_provider: v.summary_provider,
                usage: v.usage,
                source_command_id: v.source_command_id,
            })
        }
        "context.compaction.failed" => {
            let v = CompactionFailedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::CompactionFailed {
                compaction_id: v.compaction_id,
                error: v.error,
                trigger: v.trigger,
                error_kind: v.error_kind,
                error_id: v.error_id,
                tokens_before: v.tokens_before,
                model: v.model,
                provider: v.provider,
                retryable: v.retryable,
                source_command_id: v.source_command_id,
            })
        }
        "artifact.image" => {
            let v = ArtifactImageFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ArtifactImage {
                image_id: v.image_id,
                file_name: v.file_name,
                mime_type: v.mime_type,
                source: v.source,
                path: v.path,
                status: v.status,
            })
        }
        "artifact.diff" => {
            let v = ArtifactDiffFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ArtifactDiff {
                call_id: v.call_id,
                path: v.path,
                diff: v.diff,
            })
        }
        "artifact.file" => {
            let v = ArtifactFileFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::ArtifactFile {
                file_id: v.file_id,
                filename: v.filename,
                mime_type: v.mime_type,
                size: v.size,
                sha256: v.sha256,
                title: v.title,
                caption: v.caption,
                expires_at: v.expires_at,
                call_id: v.call_id,
                display_mode: v.display_mode,
                width: v.width,
                height: v.height,
                duration_ms: v.duration_ms,
                poster_file_id: v.poster_file_id,
            })
        }
        "prompt.queued" => {
            let v = PromptQueuedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PromptQueued {
                client_message_id: v.client_message_id,
                local_id: v.local_id,
                text: v.text,
            })
        }
        "prompt.consumed" => {
            let v = PromptConsumedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PromptConsumed {
                client_message_id: v.client_message_id,
                local_id: v.local_id,
            })
        }
        "prompt.steered" => {
            let v = PromptSteeredFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PromptSteered {
                client_message_id: v.client_message_id,
                local_id: v.local_id,
            })
        }
        "prompt.cancelled" => {
            let v = PromptCancelledFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PromptCancelled {
                client_message_id: v.client_message_id,
                local_id: v.local_id,
                reason: v.reason,
            })
        }
        "prompt.requeued" => {
            let v = PromptRequeuedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PromptRequeued {
                client_message_id: v.client_message_id,
                local_id: v.local_id,
                reason: v.reason,
            })
        }
        "prompt.indeterminate" => {
            let v = PromptIndeterminateFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PromptIndeterminate {
                client_message_id: v.client_message_id,
                local_id: v.local_id,
                reason: v.reason,
            })
        }
        "prompt.delivery_verified" => {
            let v = PromptDeliveryVerifiedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PromptDeliveryVerified {
                client_message_id: v.client_message_id,
                local_id: v.local_id,
                verdict: v.verdict,
            })
        }
        "session.tasks.changed" => {
            let v = SessionTasksChangedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::SessionTasksChanged {
                session_id: v.session_id,
                task_id: v.task_id,
                reason: v.reason,
            })
        }
        "prompt.wait_changed" => {
            let v = PromptWaitChangedFields::deserialize(MapAccessDeserializer::new(map))
                .map_err(de::Error::custom)?;
            Ok(BerryEventPayload::PromptWaitChanged {
                session_id: v.session_id,
                waiting: v.waiting,
                reason: v.reason,
                since: v.since,
                turn_started_at: v.turn_started_at,
                last_progress_at: v.last_progress_at,
                attempts: v.attempts,
                machine_busy: v.machine_busy,
                machine_capacity: v.machine_capacity,
            })
        }
        _ => {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(BerryEventPayload::Unknown)
        }
    }
}
