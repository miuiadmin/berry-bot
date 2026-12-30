//! Contract tests for the generated JSON Schema export
//! (`berry_protocol::schema::export_schema_document`).
//!
//! These tests pin the *machine-readable contract*: the schema must mirror
//! the serde wire shape (camelCase keys, internally tagged `payload.type`,
//! snake_case unit enums) and stay self-contained per schema entry.

use std::path::PathBuf;

use berry_protocol::event::{BerryEvent, BerryEventPayload, Channel, Origin};
use berry_protocol::records::StreamRef;
use berry_protocol::schema::export_schema_document;
use berry_protocol::{API_VERSION, PROTOCOL_VERSION};
use serde_json::{Value, json};

/// Schemas that downstream consumers rely on by name (the ones printed by
/// `berry-schema` plus the shared records they resolve to).
const CORE_SCHEMAS: &[&str] = &[
    "BerryEvent",
    "BerryEventPayload",
    "EventSource",
    "EventBatchResponse",
    "HealthResponse",
    "HubHello",
    "HubWelcome",
    "RpcRequest",
    "RpcResponse",
    "RpcNotification",
    "RpcError",
    "PromptCommandParams",
    "AttachmentRef",
    "FileDto",
    "FileListResponse",
    "InitFileUploadRequest",
    "InitFileUploadResponse",
    "UploadChunkResponse",
    "CompleteFileUploadRequest",
    "AbortFileUploadResponse",
    "ScratchlistDto",
    "ScratchlistResponse",
    "PutScratchlistRequest",
    "BootstrapResponse",
    "FeaturesResponse",
    "HubSettingsResponse",
    "UpdateHubSettingsRequest",
    "AgentDirectoryResponse",
    "DirectoryEntryDto",
    "BindCodeResponse",
    "CompleteBindRequest",
    "CompleteBindResponse",
    "BindCodeStatusResponse",
    "MaintenancePruneRequest",
    "MaintenancePruneResponse",
    "MaintenanceStatusResponse",
    "ObservationDto",
    "ActivityResponse",
    "TelemetryEventInput",
    "TelemetryIngestRequest",
    "TelemetryIngestResponse",
    "TelemetrySummaryResponse",
    "TelemetryEventDto",
    "TelemetryEventsResponse",
    "CancelCommandParams",
    "RespondPermissionParams",
    "RespondQuestionParams",
    "RunnerHello",
    "RunnerEventBatch",
    "RunnerCommandReceipt",
    "ClientSubscribeParams",
    "HubEventNotification",
    "HubSnapshotRequired",
    "TerminalOpenParams",
    "TerminalInputParams",
    "TerminalResizeParams",
    "TerminalCloseParams",
    "TerminalOpened",
    "TerminalOutput",
    "TerminalExit",
    "TerminalError",
    "RunnerTerminalOpenParams",
    "RunnerTerminalOutput",
    "RunnerTerminalExit",
    "RunnerTerminalError",
    "CreateSessionRequest",
    "CreateSessionResponse",
    "ForkSessionRequest",
    "ForkSessionResponse",
    "RewindSessionRequest",
    "RewindSessionResponse",
    "SessionListResponse",
    "PatchSessionRequest",
    "MarkSessionReadRequest",
    "SessionReadStateResponse",
    "MessageDeleteResponse",
    "TruncateMessagesRequest",
    "SetSessionModeRequest",
    "SessionModeDto",
    "SetSessionModeResponse",
    "SessionConfigCommandParams",
    "GoalCommandRequest",
    "GoalCommandParams",
    "GoalCommandResponse",
    "PlanResponseRequest",
    "PlanResponseCommandParams",
    "PlanResponseResponse",
    "CommandRequest",
    "CommandResponse",
    "QueuedPromptDto",
    "SessionQueueResponse",
    "QueuedPromptActionResponse",
    "RegisterRequest",
    "RegisterResponse",
    "LoginRequest",
    "LoginResponse",
    "UserDto",
    "MeResponse",
    "RegisterDeviceRequest",
    "DeviceDto",
    "DeviceListResponse",
    "MessageSearchHit",
    "SearchResponse",
    "ModelInfo",
    "ModelCatalogResponse",
    "ModelUsageSummary",
    "UsageSummaryResponse",
    "SessionDto",
    "ToolCallRecord",
    "PermissionRequestRecord",
    "GoalRecord",
    "WorkflowRecord",
    "SubagentRecord",
    "BackgroundTaskRecord",
    "UsageRecord",
    "ErrorRecord",
];

fn document() -> Value {
    export_schema_document()
}

/// Follow a local `#/$defs/<Name>` reference against `root`.
fn resolve_ref<'a>(root: &'a Value, node: &'a Value) -> &'a Value {
    if let Some(reference) = node.get("$ref").and_then(Value::as_str)
        && let Some(name) = reference.strip_prefix("#/$defs/")
        && let Some(target) = root.get("$defs").and_then(|defs| defs.get(name))
    {
        return target;
    }
    node
}

fn object_property_names(schema: &Value) -> Vec<&str> {
    schema
        .get("properties")
        .and_then(Value::as_object)
        .map(|map| map.keys().map(String::as_str).collect())
        .unwrap_or_default()
}

fn required_names(schema: &Value) -> Vec<&str> {
    schema
        .get("required")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

/// Collect every string in `enum` blocks, descending into `oneOf`/`anyOf`
/// (schemars wraps some unit enums in a single-branch `oneOf`).
fn enum_values(schema: &Value) -> Vec<String> {
    let mut values = Vec::new();
    collect_enum_values(schema, &mut values);
    values.sort();
    values.dedup();
    values
}

fn collect_enum_values(schema: &Value, out: &mut Vec<String>) {
    if let Some(items) = schema.get("enum").and_then(Value::as_array) {
        out.extend(items.iter().filter_map(Value::as_str).map(str::to_owned));
    }
    for key in ["oneOf", "anyOf"] {
        if let Some(branches) = schema.get(key).and_then(Value::as_array) {
            for branch in branches {
                collect_enum_values(branch, out);
            }
        }
    }
}

fn collect_refs<'a>(node: &'a Value, out: &mut Vec<&'a str>) {
    match node {
        Value::Object(map) => {
            if let Some(reference) = map.get("$ref").and_then(Value::as_str) {
                out.push(reference);
            }
            for value in map.values() {
                collect_refs(value, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_refs(item, out);
            }
        }
        _ => {}
    }
}

/// The `BerryEvent.payload` schema, resolved through its `$ref`.
fn payload_schema(event_schema: &Value) -> &Value {
    let payload = &event_schema["properties"]["payload"];
    resolve_ref(event_schema, payload)
}

/// The discriminated payload variants: schemars emits `oneOf` for struct
/// variants sharing an internal tag (fall back to `anyOf` if that changes).
fn payload_variants(event_schema: &Value) -> Vec<&Value> {
    let payload = payload_schema(event_schema);
    for key in ["oneOf", "anyOf"] {
        if let Some(branches) = payload.get(key).and_then(Value::as_array) {
            return branches.iter().collect();
        }
    }
    Vec::new()
}

/// The `type` const of a payload variant, e.g. `"message.delta"`.
fn variant_type_name(variant: &Value) -> Option<&str> {
    variant
        .get("properties")?
        .get("type")?
        .get("const")?
        .as_str()
}

fn variant_named<'a>(event_schema: &'a Value, name: &str) -> &'a Value {
    payload_variants(event_schema)
        .into_iter()
        .find(|variant| variant_type_name(variant) == Some(name))
        .unwrap_or_else(|| panic!("payload variant `{name}` missing from schema"))
}

#[test]
fn document_envelope_and_core_schemas() {
    let doc = document();
    assert!(doc.is_object(), "schema document must be a JSON object");
    assert_eq!(doc["protocolVersion"], json!(PROTOCOL_VERSION));
    assert_eq!(doc["protocolVersion"], json!(1));
    assert_eq!(doc["apiVersion"], json!(API_VERSION));
    assert_eq!(doc["apiVersion"], json!(1));
    assert_eq!(doc["generatedBy"], json!("berry-protocol"));

    let schemas = doc["schemas"]
        .as_object()
        .expect("`schemas` must be a JSON object");
    for name in CORE_SCHEMAS {
        let schema = schemas
            .get(*name)
            .unwrap_or_else(|| panic!("schema `{name}` missing from document"));
        assert!(
            schema.is_object(),
            "schema `{name}` must be an object (got {schema})"
        );
        assert_eq!(
            schema["$schema"],
            json!("https://json-schema.org/draft/2020-12/schema"),
            "schema `{name}` should declare the draft 2020-12 meta-schema"
        );
        assert_eq!(schema["title"], json!(name), "schema `{name}` title");
    }
}

#[test]
fn every_schema_is_self_contained() {
    let doc = document();
    let schemas = doc["schemas"].as_object().expect("schemas map");
    assert!(!schemas.is_empty());

    for (name, schema) in schemas {
        let mut refs = Vec::new();
        collect_refs(schema, &mut refs);
        let defs = schema.get("$defs").and_then(Value::as_object);
        for reference in refs {
            let target = reference.strip_prefix("#/$defs/").unwrap_or_else(|| {
                panic!("schema `{name}` has non-local ref `{reference}`; each schema entry must be standalone")
            });
            assert!(
                defs.is_some_and(|defs| defs.contains_key(target)),
                "schema `{name}` references `{reference}` but has no matching `$defs` entry"
            );
        }
    }
}

#[test]
fn berry_event_schema_uses_camel_case_wire_keys() {
    let doc = document();
    let event = &doc["schemas"]["BerryEvent"];
    assert_eq!(event["type"], json!("object"));

    let props = object_property_names(event);
    for key in [
        "schemaVersion",
        "eventId",
        "sessionId",
        "turnId",
        "epoch",
        "seq",
        "timestamp",
        "sourceSeq",
        "ingestedAt",
        "source",
        "parentEventId",
        "correlationId",
        "channel",
        "origin",
        "payload",
    ] {
        assert!(
            props.contains(&key),
            "BerryEvent schema missing property `{key}`; got {props:?}"
        );
    }
    for snake in [
        "schema_version",
        "event_id",
        "session_id",
        "turn_id",
        "source_seq",
        "ingested_at",
        "parent_event_id",
        "correlation_id",
    ] {
        assert!(
            !props.contains(&snake),
            "BerryEvent schema should not expose snake_case `{snake}`"
        );
    }

    // Required = fields without `#[serde(default)]`; schemaVersion defaults to 1.
    let required = required_names(event);
    for key in ["eventId", "sessionId", "payload"] {
        assert!(
            required.contains(&key),
            "BerryEvent.required should contain `{key}`; got {required:?}"
        );
    }
    assert!(
        !required.contains(&"schemaVersion"),
        "schemaVersion has a serde default and should not be required"
    );
    assert_eq!(event["properties"]["schemaVersion"]["default"], json!(1));

    // `source` resolves to EventSource with camelCase fields.
    let source = resolve_ref(event, &event["properties"]["source"]);
    let source_props = object_property_names(source);
    for key in [
        "kind",
        "agent",
        "backend",
        "nativeSessionId",
        "nativeTurnId",
        "nativeItemId",
        "agentId",
        "parentAgentId",
        "producerKind",
        "attempt",
    ] {
        assert!(
            source_props.contains(&key),
            "EventSource schema missing property `{key}`; got {source_props:?}"
        );
    }
    assert!(
        !source_props.contains(&"native_session_id"),
        "EventSource schema should not expose snake_case keys"
    );
}

#[test]
fn payload_union_covers_taxonomy_and_variant_shapes() {
    let doc = document();
    let event = &doc["schemas"]["BerryEvent"];
    let payload = payload_schema(event);
    assert!(
        payload.get("oneOf").is_some() || payload.get("anyOf").is_some(),
        "BerryEventPayload schema should be a discriminated union; got {payload}"
    );
    let variants = payload_variants(event);

    assert!(
        variants.len() >= 60,
        "expected the full event taxonomy in the payload union, got {} variants",
        variants.len()
    );

    let mut types = Vec::new();
    for variant in &variants {
        let name = variant_type_name(variant).unwrap_or_else(|| {
            panic!("payload variant without `type` const: {variant}");
        });
        types.push(name);
        assert_eq!(
            variant["type"],
            json!("object"),
            "variant `{name}` must be an object schema"
        );
        let required = required_names(variant);
        assert!(
            required.contains(&"type"),
            "variant `{name}` must require its `type` discriminator"
        );
    }

    let mut unique = types.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(
        unique.len(),
        types.len(),
        "payload `type` discriminators must be unique"
    );

    // Representative event type from every taxonomy section.
    for expected in [
        "turn.started",
        "turn.updated",
        "turn.ended",
        "session.state.changed",
        "session.mode.changed",
        "session.title.changed",
        "message.snapshot",
        "message.delta",
        "message.settled",
        "thinking.snapshot",
        "thinking.delta",
        "thinking.settled",
        "tool.started",
        "tool.updated",
        "tool.output",
        "tool.diff",
        "tool.completed",
        "tool.failed",
        "tool.cancelled",
        "permission.requested",
        "permission.resolved",
        "permission.cancelled",
        "question.requested",
        "question.resolved",
        "question.cancelled",
        "plan.updated",
        "plan.removed",
        "goal.command",
        "goal.updated",
        "goal.cleared",
        "subagent.started",
        "subagent.updated",
        "subagent.completed",
        "subagent.failed",
        "subagent.cancelled",
        "workflow.started",
        "workflow.updated",
        "workflow.backgrounded",
        "workflow.completed",
        "workflow.failed",
        "workflow.cancelled",
        "workflow.removed",
        "background.started",
        "background.updated",
        "background.finished",
        "background.snapshot",
        "background.lost",
        "background.attention",
        "usage.updated",
        "usage.round_summary",
        "usage.rate_limit",
        "error.occurred",
        "error.retry",
        "error.resolved",
        "notice",
        "context.compaction.started",
        "context.compaction.summary",
        "context.compaction.completed",
        "context.compaction.failed",
        "artifact.image",
        "artifact.diff",
        "prompt.queued",
        "prompt.consumed",
        "prompt.steered",
        "prompt.cancelled",
        "prompt.requeued",
        "prompt.indeterminate",
        "prompt.delivery_verified",
        "prompt.wait_changed",
    ] {
        assert!(
            types.contains(&expected),
            "payload schema missing event type `{expected}`"
        );
    }

    // `message.delta` carries camelCase fields + required stream/offset/delta.
    let delta = variant_named(event, "message.delta");
    let delta_props = object_property_names(delta);
    for key in ["type", "stream", "offset", "delta", "revision"] {
        assert!(
            delta_props.contains(&key),
            "message.delta variant missing `{key}`; got {delta_props:?}"
        );
    }
    let delta_required = required_names(delta);
    for key in ["type", "stream", "offset", "delta"] {
        assert!(
            delta_required.contains(&key),
            "message.delta variant should require `{key}`"
        );
    }
    let stream = resolve_ref(event, &delta["properties"]["stream"]);
    let stream_props = object_property_names(stream);
    assert!(stream_props.contains(&"streamId"), "StreamRef.streamId");
    assert!(stream_props.contains(&"kind"), "StreamRef.kind");
    let stream_kind = resolve_ref(event, &stream["properties"]["kind"]);
    assert_eq!(enum_values(stream_kind), vec!["reasoning", "text"]);

    // `tool.started` resolves its `tool` field to the canonical ToolCallRecord.
    let tool_started = variant_named(event, "tool.started");
    let tool = resolve_ref(event, &tool_started["properties"]["tool"]);
    let tool_props = object_property_names(tool);
    for key in [
        "callId",
        "nativeCallId",
        "nativeName",
        "exitCode",
        "kind",
        "status",
    ] {
        assert!(
            tool_props.contains(&key),
            "ToolCallRecord schema missing `{key}`; got {tool_props:?}"
        );
    }

    // The usage payloads are typed records (A-13): the summary has the CLI
    // shape the old Web reads (snake_case keys, a `modelUsage` object), the
    // rate-limit snapshot its own record — neither is the any-JSON schema.
    let round_summary = variant_named(event, "usage.round_summary");
    let summary = resolve_ref(event, &round_summary["properties"]["summary"]);
    let summary_props = object_property_names(summary);
    for key in [
        "provider",
        "model",
        "usage",
        "modelUsage",
        "total_cost_usd",
        "num_turns",
        "api_duration_ms",
        "terminal_reason",
        "is_error",
    ] {
        assert!(
            summary_props.contains(&key),
            "UsageRoundSummaryRecord schema missing `{key}`; got {summary_props:?}"
        );
    }
    let rate_limit = variant_named(event, "usage.rate_limit");
    let info = resolve_ref(event, &rate_limit["properties"]["info"]);
    let info_props = object_property_names(info);
    for key in [
        "status",
        "limitType",
        "utilization",
        "resetsAt",
        "primary",
        "credits",
        "spendControlReached",
    ] {
        assert!(
            info_props.contains(&key),
            "RateLimitRecord schema missing `{key}`; got {info_props:?}"
        );
    }
}

#[test]
fn decode_only_unknown_variants_are_skipped_and_runtime_still_accepts_them() {
    let doc = document();
    let event = &doc["schemas"]["BerryEvent"];

    // `#[serde(other)]` catch-alls are decode-only: never real wire values, so
    // schemars skips them rather than emitting a bogus `"Unknown"` const/enum.
    let types: Vec<&str> = payload_variants(event)
        .into_iter()
        .filter_map(variant_type_name)
        .collect();
    assert!(
        !types.contains(&"Unknown"),
        "decode-only Unknown payload variant must not appear in schema oneOf"
    );

    let source_kind = &doc["schemas"]["SourceKind"];
    assert_eq!(
        enum_values(source_kind),
        vec!["agent", "hub", "plugin", "system", "user"],
        "SourceKind schema should list exactly the real wire values"
    );

    let channel = &doc["schemas"]["Channel"];
    assert_eq!(
        enum_values(channel),
        vec!["control", "diagnostic", "state", "transcript"]
    );
    let origin = &doc["schemas"]["Origin"];
    assert_eq!(enum_values(origin), vec!["live", "replay"]);

    // Skipping in the schema must not change serde's runtime tolerance: an
    // unknown payload type still decodes to `Unknown`. (And the generated
    // schema still mirrors the actual wire keys of a known event.)
    let raw = r#"{"eventId":"e","sessionId":"s","payload":{"type":"future.thing","x":1}}"#;
    let unknown: BerryEvent = serde_json::from_str(raw).expect("unknown payload type must decode");
    assert_eq!(unknown.event_type(), "unknown");

    let sample = BerryEvent::new(
        "evt_test",
        "sess_test",
        Channel::Transcript,
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text("s1"),
            offset: 0,
            delta: "hi".into(),
            revision: None,
        },
    );
    let wire = serde_json::to_value(&sample).expect("BerryEvent serializes");
    let event_props = object_property_names(event);
    for key in wire.as_object().expect("event is an object").keys() {
        assert!(
            event_props.contains(&key.as_str()),
            "serialized BerryEvent key `{key}` missing from schema"
        );
    }
    let delta = variant_named(event, "message.delta");
    let delta_props = object_property_names(delta);
    for key in wire["payload"].as_object().expect("payload object").keys() {
        assert!(
            delta_props.contains(&key.as_str()),
            "serialized message.delta key `{key}` missing from variant schema"
        );
    }
    assert!(
        Origin::Live.as_str() == "live",
        "Origin snake_case wire value unchanged"
    );
}

#[test]
fn protocol_dto_schemas_expose_camel_case_fields() {
    let doc = document();
    let schemas = doc["schemas"].as_object().expect("schemas map");

    let field_cases: &[(&str, &[&str])] = &[
        (
            "HubHello",
            &[
                "protocolVersion",
                "apiVersion",
                "clientKind",
                "clientVersion",
                "capabilities",
                "token",
            ],
        ),
        (
            "HubWelcome",
            &[
                "hubVersion",
                "protocolVersion",
                "apiVersion",
                "limits",
                "capabilities",
            ],
        ),
        ("RpcRequest", &["id", "method", "params"]),
        ("RpcResponse", &["id", "result", "error"]),
        ("RpcNotification", &["method", "params"]),
        ("RpcError", &["code", "message", "detail", "retryable"]),
        (
            "HealthResponse",
            &["status", "version", "protocolVersion", "apiVersion", "dbOk"],
        ),
        (
            "CreateSessionRequest",
            &[
                "sessionId",
                "namespace",
                "machineId",
                "tag",
                "agent",
                "model",
                "cwd",
                "metadata",
                "idempotencyKey",
            ],
        ),
        ("CreateSessionResponse", &["session"]),
        ("ForkSessionRequest", &["uptoSeq", "tag", "newId"]),
        ("ForkSessionResponse", &["session"]),
        ("RewindSessionRequest", &["toSeq"]),
        ("PeerSpawnDefaults", &["agent", "permissionMode"]),
        ("RewindSessionResponse", &["session"]),
        ("SessionListResponse", &["sessions", "nextCursor"]),
        (
            "PatchSessionRequest",
            &[
                "title", "model", "agent", "status", "epoch", "metadata", "pinned",
            ],
        ),
        ("MarkSessionReadRequest", &["lastReadSeq"]),
        (
            "SessionReadStateResponse",
            &["lastReadSeq", "lastReadAt", "unreadCount"],
        ),
        (
            "MessageDeleteResponse",
            &["deletedMessageIds", "deletedCount", "expandedReason"],
        ),
        ("TruncateMessagesRequest", &["fromSeq"]),
        (
            "SetSessionModeRequest",
            &["permissionMode", "interactionMode", "commandId"],
        ),
        (
            "SessionModeDto",
            &["mode", "permissionMode", "interactionMode"],
        ),
        (
            "SetSessionModeResponse",
            &["session", "mode", "dispatched", "commandId"],
        ),
        (
            "SessionConfigCommandParams",
            &[
                "commandId",
                "sessionId",
                "permissionMode",
                "interactionMode",
            ],
        ),
        (
            "GoalCommandRequest",
            &["command", "objective", "tokenBudget", "commandId"],
        ),
        (
            "GoalCommandParams",
            &[
                "commandId",
                "sessionId",
                "command",
                "objective",
                "tokenBudget",
            ],
        ),
        (
            "GoalCommandResponse",
            &["commandId", "command", "state", "goal", "eventIds"],
        ),
        (
            "PlanResponseRequest",
            &["planId", "decision", "feedback", "commandId"],
        ),
        (
            "PlanResponseCommandParams",
            &["commandId", "sessionId", "planId", "decision", "feedback"],
        ),
        (
            "PlanResponseResponse",
            &[
                "commandId",
                "planId",
                "decision",
                "state",
                "plan",
                "eventIds",
            ],
        ),
        (
            "CommandRequest",
            &[
                "commandId",
                "type",
                "clientMessageId",
                "prompt",
                "requestId",
                "optionId",
                "payload",
            ],
        ),
        ("CommandResponse", &["commandId", "state", "error"]),
        (
            "QueuedPromptDto",
            &["clientMessageId", "commandId", "prompt", "enqueuedAt"],
        ),
        ("SessionQueueResponse", &["items"]),
        ("QueuedPromptActionResponse", &["clientMessageId", "state"]),
        (
            "PromptCommandParams",
            &["commandId", "sessionId", "prompt", "clientMessageId", "cwd"],
        ),
        ("CancelCommandParams", &["commandId", "sessionId", "reason"]),
        (
            "RespondPermissionParams",
            &["commandId", "sessionId", "requestId", "optionId", "payload"],
        ),
        (
            "RespondQuestionParams",
            &["commandId", "sessionId", "requestId", "answers"],
        ),
        (
            "RunnerHello",
            &["machineId", "runnerVersion", "capabilities", "namespace"],
        ),
        ("RunnerEventBatch", &["events"]),
        ("RunnerCommandReceipt", &["commandId", "state", "error"]),
        ("ClientSubscribeParams", &["sessionId", "after"]),
        ("HubEventNotification", &["sessionId", "event"]),
        ("HubSnapshotRequired", &["sessionId", "reason"]),
        (
            "TerminalOpenParams",
            &["terminalId", "sessionId", "cols", "rows", "cwd", "shell"],
        ),
        ("TerminalInputParams", &["terminalId", "data"]),
        ("TerminalResizeParams", &["terminalId", "cols", "rows"]),
        ("TerminalCloseParams", &["terminalId"]),
        (
            "TerminalOpened",
            &["terminalId", "sessionId", "cols", "rows", "shell"],
        ),
        ("TerminalOutput", &["terminalId", "data"]),
        ("TerminalExit", &["terminalId", "exitCode", "signal"]),
        ("TerminalError", &["terminalId", "code", "message"]),
        (
            "RunnerTerminalOpenParams",
            &["terminalId", "sessionId", "cols", "rows", "cwd", "shell"],
        ),
        ("RunnerTerminalOutput", &["terminalId", "data"]),
        ("RunnerTerminalExit", &["terminalId", "exitCode", "signal"]),
        ("RunnerTerminalError", &["terminalId", "message"]),
        (
            "EventBatchResponse",
            &["kind", "events", "nextCursor", "hasMore", "reason"],
        ),
        ("RegisterRequest", &["username", "password", "namespace"]),
        ("RegisterResponse", &["user"]),
        ("LoginRequest", &["username", "password"]),
        ("LoginResponse", &["accessToken", "expiresAt", "user"]),
        ("UserDto", &["id", "username", "namespace", "createdAt"]),
        ("MeResponse", &["user", "scopes", "namespace"]),
        (
            "RegisterDeviceRequest",
            &["platform", "pushToken", "deviceId"],
        ),
        (
            "DeviceDto",
            &[
                "id",
                "userId",
                "platform",
                "pushToken",
                "deviceId",
                "createdAt",
                "updatedAt",
            ],
        ),
        ("DeviceListResponse", &["devices"]),
        (
            "MessageSearchHit",
            &[
                "sessionId",
                "messageId",
                "seq",
                "role",
                "snippet",
                "createdAt",
                "sessionTag",
                "sessionTitle",
            ],
        ),
        ("SearchResponse", &["sessions", "messages"]),
        (
            "ModelInfo",
            &[
                "id",
                "name",
                "provider",
                "group",
                "description",
                "contextWindow",
                "maxOutputTokens",
                "reasoningEffortOptions",
                "defaultReasoningEffort",
                "supportsVision",
                "agents",
                "tags",
                "deprecated",
            ],
        ),
        ("ModelCatalogResponse", &["models", "source", "updatedAt"]),
        (
            "ModelUsageSummary",
            &[
                "model",
                "inputTokens",
                "outputTokens",
                "cacheReadTokens",
                "cacheCreationTokens",
                "thoughtTokens",
                "totalTokens",
                "events",
            ],
        ),
        (
            "UsageSummaryResponse",
            &[
                "inputTokens",
                "outputTokens",
                "cacheReadTokens",
                "cacheCreationTokens",
                "thoughtTokens",
                "totalTokens",
                "events",
                "firstTimestamp",
                "lastTimestamp",
                "byModel",
            ],
        ),
        ("AttachmentRef", &["fileId", "filename", "mime", "size"]),
        (
            "FileDto",
            &[
                "fileId",
                "namespace",
                "userId",
                "sessionId",
                "filename",
                "mime",
                "size",
                "sha256",
                "status",
                "url",
                "metadata",
                "createdAt",
            ],
        ),
        ("FileListResponse", &["files"]),
        (
            "InitFileUploadRequest",
            &["filename", "mime", "size", "sha256", "sessionId"],
        ),
        (
            "InitFileUploadResponse",
            &[
                "uploadId",
                "chunkSize",
                "totalChunks",
                "maxUploadBytes",
                "status",
            ],
        ),
        (
            "UploadChunkResponse",
            &[
                "uploadId",
                "chunkIndex",
                "size",
                "receivedChunks",
                "receivedBytes",
                "totalChunks",
            ],
        ),
        ("CompleteFileUploadRequest", &["sha256"]),
        ("AbortFileUploadResponse", &["uploadId", "state"]),
        (
            "ScratchlistDto",
            &[
                "sessionId",
                "namespace",
                "content",
                "attachments",
                "updatedAt",
            ],
        ),
        ("ScratchlistResponse", &["scratchlist"]),
        ("PutScratchlistRequest", &["content", "attachments"]),
        (
            "SessionDto",
            &[
                "id",
                "namespace",
                "machineId",
                "tag",
                "agent",
                "model",
                "cwd",
                "status",
                "title",
                "titleLocked",
                "pinned",
                "pinnedAt",
                "unreadCount",
                "lastReadSeq",
                "permissionMode",
                "interactionMode",
                "epoch",
                "lastSeq",
                "createdAt",
                "updatedAt",
                "lastEventAt",
                "metadata",
            ],
        ),
    ];

    for (name, fields) in field_cases {
        let schema = schemas
            .get(*name)
            .unwrap_or_else(|| panic!("missing DTO schema `{name}`"));
        let props = object_property_names(schema);
        for field in *fields {
            assert!(
                props.contains(field),
                "DTO schema `{name}` missing camelCase field `{field}`; got {props:?}"
            );
        }
    }

    // `CommandRequest.command_type` is renamed to the wire key `type`.
    let command_request = &schemas["CommandRequest"];
    let command_props = object_property_names(command_request);
    assert!(command_props.contains(&"type"));
    assert!(!command_props.contains(&"commandType"));
    assert!(!command_props.contains(&"command_type"));

    let required_cases: &[(&str, &[&str])] = &[
        ("HubHello", &["protocolVersion", "apiVersion", "clientKind"]),
        (
            "HubWelcome",
            &["hubVersion", "protocolVersion", "apiVersion"],
        ),
        (
            "HealthResponse",
            &["status", "version", "protocolVersion", "apiVersion", "dbOk"],
        ),
        ("RpcRequest", &["id", "method"]),
        ("RpcResponse", &["id"]),
        ("RpcNotification", &["method"]),
        ("RpcError", &["code", "message"]),
        ("CreateSessionResponse", &["session"]),
        ("ForkSessionResponse", &["session"]),
        // A rewind says where to go back by `toSeq` or by `beforeMessageId`:
        // neither alone is required (one of the two is, at the route).
        ("RewindSessionRequest", &[]),
        ("PeerSpawnDefaults", &["agent", "permissionMode"]),
        ("RewindSessionResponse", &["session"]),
        ("SessionListResponse", &["sessions"]),
        ("SessionReadStateResponse", &["lastReadSeq", "unreadCount"]),
        ("TruncateMessagesRequest", &["fromSeq"]),
        ("PromptCommandParams", &["commandId", "sessionId", "prompt"]),
        ("CancelCommandParams", &["commandId", "sessionId"]),
        (
            "RespondPermissionParams",
            &["commandId", "sessionId", "requestId"],
        ),
        (
            "RespondQuestionParams",
            &["commandId", "sessionId", "requestId"],
        ),
        ("RunnerHello", &["machineId"]),
        ("RunnerEventBatch", &["events"]),
        ("RunnerCommandReceipt", &["commandId", "state"]),
        ("ClientSubscribeParams", &["sessionId"]),
        ("HubEventNotification", &["sessionId", "event"]),
        ("HubSnapshotRequired", &["sessionId", "reason"]),
        (
            "SetSessionModeResponse",
            &["session", "mode", "dispatched", "commandId"],
        ),
        ("SessionConfigCommandParams", &["commandId", "sessionId"]),
        ("GoalCommandRequest", &["command"]),
        ("GoalCommandParams", &["commandId", "sessionId", "command"]),
        ("GoalCommandResponse", &["commandId", "command", "state"]),
        ("PlanResponseRequest", &["planId", "decision"]),
        (
            "PlanResponseCommandParams",
            &["commandId", "sessionId", "planId", "decision"],
        ),
        (
            "PlanResponseResponse",
            &["commandId", "planId", "decision", "state"],
        ),
        ("TerminalOpenParams", &["sessionId", "cols", "rows"]),
        ("TerminalInputParams", &["terminalId", "data"]),
        ("TerminalResizeParams", &["terminalId", "cols", "rows"]),
        ("TerminalCloseParams", &["terminalId"]),
        (
            "TerminalOpened",
            &["terminalId", "sessionId", "cols", "rows"],
        ),
        ("TerminalOutput", &["terminalId", "data"]),
        ("TerminalExit", &["terminalId"]),
        ("TerminalError", &["code", "message"]),
        (
            "RunnerTerminalOpenParams",
            &["terminalId", "sessionId", "cols", "rows"],
        ),
        ("RunnerTerminalOutput", &["terminalId", "data"]),
        ("RunnerTerminalExit", &["terminalId"]),
        ("RunnerTerminalError", &["terminalId", "message"]),
        ("EventBatchResponse", &["kind", "events"]),
        ("CommandRequest", &["commandId", "type"]),
        ("CommandResponse", &["commandId", "state"]),
        ("AttachmentRef", &["fileId"]),
        (
            "FileDto",
            &[
                "fileId",
                "namespace",
                "filename",
                "mime",
                "size",
                "sha256",
                "status",
                "url",
                "createdAt",
            ],
        ),
        ("FileListResponse", &["files"]),
        ("InitFileUploadRequest", &["filename"]),
        (
            "InitFileUploadResponse",
            &["uploadId", "chunkSize", "maxUploadBytes", "status"],
        ),
        (
            "UploadChunkResponse",
            &[
                "uploadId",
                "chunkIndex",
                "size",
                "receivedChunks",
                "receivedBytes",
            ],
        ),
        ("AbortFileUploadResponse", &["uploadId", "state"]),
        (
            "ScratchlistDto",
            &["sessionId", "namespace", "content", "updatedAt"],
        ),
        ("PutScratchlistRequest", &["content"]),
        ("QueuedPromptDto", &["clientMessageId", "enqueuedAt"]),
        ("SessionQueueResponse", &["items"]),
        ("QueuedPromptActionResponse", &["clientMessageId", "state"]),
        ("RegisterRequest", &["username", "password"]),
        ("RegisterResponse", &["user"]),
        ("LoginRequest", &["username", "password"]),
        ("LoginResponse", &["accessToken", "user"]),
        ("UserDto", &["id", "username", "namespace", "createdAt"]),
        ("MeResponse", &["scopes"]),
        ("RegisterDeviceRequest", &["platform", "pushToken"]),
        ("DeviceDto", &["id", "platform", "pushToken", "createdAt"]),
        ("DeviceListResponse", &["devices"]),
        (
            "MessageSearchHit",
            &["sessionId", "messageId", "seq", "snippet", "createdAt"],
        ),
        ("SearchResponse", &["sessions", "messages"]),
        ("ModelInfo", &["id"]),
        ("ModelCatalogResponse", &["models", "source"]),
        (
            "ModelUsageSummary",
            &[
                "model",
                "inputTokens",
                "outputTokens",
                "cacheReadTokens",
                "cacheCreationTokens",
                "thoughtTokens",
                "totalTokens",
                "events",
            ],
        ),
        (
            "UsageSummaryResponse",
            &[
                "inputTokens",
                "outputTokens",
                "cacheReadTokens",
                "cacheCreationTokens",
                "thoughtTokens",
                "totalTokens",
                "events",
            ],
        ),
    ];
    for (name, expected) in required_cases {
        let schema = &schemas[*name];
        let required = required_names(schema);
        for field in *expected {
            assert!(
                required.contains(field),
                "DTO schema `{name}` should require `{field}`; got {required:?}"
            );
        }
    }

    // Terminal DTO optional fields are never required.
    for (name, optional_fields) in [
        ("TerminalOpenParams", &["terminalId", "cwd", "shell"][..]),
        ("TerminalOpened", &["shell"][..]),
        ("TerminalExit", &["exitCode", "signal"][..]),
        ("TerminalError", &["terminalId"][..]),
        ("RunnerTerminalOpenParams", &["cwd", "shell"][..]),
        ("RunnerTerminalExit", &["exitCode", "signal"][..]),
        ("ForkSessionRequest", &["uptoSeq", "tag", "newId"][..]),
        (
            "UsageSummaryResponse",
            &["firstTimestamp", "lastTimestamp", "byModel"][..],
        ),
        (
            "SetSessionModeRequest",
            &["permissionMode", "interactionMode", "commandId"][..],
        ),
        (
            "GoalCommandRequest",
            &["objective", "tokenBudget", "commandId"][..],
        ),
        ("PlanResponseRequest", &["feedback", "commandId"][..]),
        (
            "SessionConfigCommandParams",
            &["permissionMode", "interactionMode"][..],
        ),
        ("GoalCommandParams", &["objective", "tokenBudget"][..]),
        ("GoalCommandResponse", &["goal", "eventIds"][..]),
        ("PlanResponseCommandParams", &["feedback"][..]),
        ("PlanResponseResponse", &["plan", "eventIds"][..]),
        (
            "SessionModeDto",
            &["mode", "permissionMode", "interactionMode"][..],
        ),
        ("PromptCommandParams", &["attachments"][..]),
        ("AttachmentRef", &["filename", "mime", "size"][..]),
        ("FileDto", &["userId", "sessionId", "metadata"][..]),
        (
            "InitFileUploadRequest",
            &["mime", "size", "sha256", "sessionId"][..],
        ),
        ("InitFileUploadResponse", &["totalChunks"][..]),
        ("UploadChunkResponse", &["totalChunks"][..]),
        ("CompleteFileUploadRequest", &["sha256"][..]),
        ("ScratchlistResponse", &["scratchlist"][..]),
    ] {
        let required = required_names(&schemas[name]);
        for field in optional_fields {
            assert!(
                !required.contains(field),
                "DTO schema `{name}` must not require optional field `{field}`; got {required:?}"
            );
        }
    }
    assert_eq!(
        schemas["TerminalResizeParams"]["properties"]["cols"]["minimum"],
        json!(0),
        "u16 fields expose a non-negative schema minimum"
    );

    // Batch envelopes reference the shared BerryEvent definition locally.
    for name in ["EventBatchResponse", "RunnerEventBatch"] {
        let schema = &schemas[name];
        assert_eq!(
            schema["properties"]["events"]["items"]["$ref"],
            json!("#/$defs/BerryEvent"),
            "`{name}.events` items should reference BerryEvent"
        );
        assert!(
            schema["$defs"].get("BerryEvent").is_some(),
            "`{name}` should carry its own BerryEvent definition"
        );
    }
    let notification = &schemas["HubEventNotification"];
    assert_eq!(
        notification["properties"]["event"]["$ref"],
        json!("#/$defs/BerryEvent")
    );
    assert!(notification["$defs"].get("BerryEvent").is_some());
}

#[test]
fn committed_schema_artifact_matches_generator() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("schema")
        .join("berry-protocol.schema.json");
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|err| panic!("cannot read {}: {err}", path.display()));
    assert!(
        !raw.trim().is_empty(),
        "schema artifact {} is empty",
        path.display()
    );
    let committed: Value = serde_json::from_str(&raw)
        .unwrap_or_else(|err| panic!("{} is not valid JSON: {err}", path.display()));
    let generated = export_schema_document();
    assert!(
        committed == generated,
        "{} is stale; regenerate with: cargo run -p berry-protocol --bin berry-schema > schema/berry-protocol.schema.json",
        path.display()
    );
}
