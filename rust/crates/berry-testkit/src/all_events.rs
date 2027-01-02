//! All-event trace fixture for the `2.2-W1-01` reducer cross-replay tests.
//!
//! One deterministic current-epoch trace covering every one of the 78
//! `BerryEventPayload` variants plus an unknown future event. Folded by
//! `berry-domain`, `berry-store`, `berry-client-kernel` and
//! `berry-client-wasm` — all must converge to the same projection.

use berry_protocol::BerryEvent;
use serde_json::json;

pub const ALL_EVENTS_SESSION_ID: &str = "sess_w1_01";
pub const ALL_EVENTS_EPOCH: i64 = 1;

/// Build the all-event trace: every real event type (some repeated across
/// lifecycle events) plus one unknown future type.
pub fn all_events_trace() -> Vec<BerryEvent> {
    let payloads: Vec<serde_json::Value> = vec![
        serde_json::from_str(r#"{"type":"turn.started","model":"m1","trigger":"user"}"#).unwrap_or_else(|e| panic!("payload 1 turn.started: {e}")),
        serde_json::from_str(r#"{"type":"message.snapshot","stream":{"streamId":"m1","kind":"text"},"offset":0,"revision":1,"text":"Hello","itemId":"item_m1"}"#).unwrap_or_else(|e| panic!("payload 2 message.snapshot: {e}")),
        serde_json::from_str(r#"{"type":"message.delta","stream":{"streamId":"m1","kind":"text"},"offset":5,"delta":" world"}"#).unwrap_or_else(|e| panic!("payload 3 message.delta: {e}")),
        serde_json::from_str(r#"{"type":"message.settled","stream":{"streamId":"m1","kind":"text"},"itemId":"item_m1","finalText":"Hello world"}"#).unwrap_or_else(|e| panic!("payload 4 message.settled: {e}")),
        serde_json::from_str(r#"{"type":"thinking.snapshot","stream":{"streamId":"r1","kind":"reasoning"},"offset":0,"revision":1,"text":"Think"}"#).unwrap_or_else(|e| panic!("payload 5 thinking.snapshot: {e}")),
        serde_json::from_str(r#"{"type":"thinking.delta","stream":{"streamId":"r1","kind":"reasoning"},"offset":5,"delta":" more"}"#).unwrap_or_else(|e| panic!("payload 6 thinking.delta: {e}")),
        serde_json::from_str(r#"{"type":"thinking.settled","stream":{"streamId":"r1","kind":"reasoning"},"itemId":"item_r1","finalText":"Think more"}"#).unwrap_or_else(|e| panic!("payload 7 thinking.settled: {e}")),
        serde_json::from_str(r#"{"type":"session.state.changed","state":"active"}"#).unwrap_or_else(|e| panic!("payload 8 session.state.changed: {e}")),
        serde_json::from_str(r#"{"type":"session.mode.changed","mode":"build","permissionMode":"ask","interactionMode":"default"}"#).unwrap_or_else(|e| panic!("payload 9 session.mode.changed: {e}")),
        serde_json::from_str(r#"{"type":"session.config.changed","config":{"model":"m1","reasoningEffort":"high","permissionMode":"ask","interactionMode":"default"}}"#).unwrap_or_else(|e| panic!("payload 10 session.config.changed: {e}")),
        serde_json::from_str(r#"{"type":"session.model.changed","transition":{"switchId":"sw1","phase":"applied","from":{"model":"m1"},"to":{"model":"m2","provider":"p","sourceId":"src2"},"cause":"user","reason":{"code":"manual"},"trigger":"user","at":2000}}"#).unwrap_or_else(|e| panic!("payload 11 session.model.changed: {e}")),
        serde_json::from_str(r#"{"type":"agent.status.changed","status":{"status":"ready","reason":"init","at":2000}}"#).unwrap_or_else(|e| panic!("payload 12 agent.status.changed: {e}")),
        serde_json::from_str(r#"{"type":"session.commands.changed","catalog":{"commands":[{"name":"compact","description":"Compact","kind":"slash_command"}],"tools":["Bash"],"skills":["pdf"],"agents":["explore"],"mcpServers":[{"name":"berry"}],"models":["m1"]}}"#).unwrap_or_else(|e| panic!("payload 13 session.commands.changed: {e}")),
        serde_json::from_str(r#"{"type":"session.title.changed","title":"W1-01 trace"}"#).unwrap_or_else(|e| panic!("payload 14 session.title.changed: {e}")),
        serde_json::from_str(r#"{"type":"command.started","commandId":"cmd1","name":"compact","args":"--focus=api","source":"slash"}"#).unwrap_or_else(|e| panic!("payload 15 command.started: {e}")),
        serde_json::from_str(r#"{"type":"command.completed","commandId":"cmd1","name":"compact","outcome":"success","output":"ok","sourceEventSeq":3}"#).unwrap_or_else(|e| panic!("payload 16 command.completed: {e}")),
        serde_json::from_str(r#"{"type":"tool.started","tool":{"callId":"tool1","name":"read_file","kind":"read"}}"#).unwrap_or_else(|e| panic!("payload 17 tool.started: {e}")),
        serde_json::from_str(r#"{"type":"tool.updated","tool":{"callId":"tool1","progress":{"loaded":1}}}"#).unwrap_or_else(|e| panic!("payload 18 tool.updated: {e}")),
        serde_json::from_str(r#"{"type":"tool.output","tool":{"callId":"tool1","output":"contents"}}"#).unwrap_or_else(|e| panic!("payload 19 tool.output: {e}")),
        serde_json::from_str(r#"{"type":"tool.diff","tool":{"callId":"tool1","changes":[{"path":"a.rs","diff":"+x"}]}}"#).unwrap_or_else(|e| panic!("payload 20 tool.diff: {e}")),
        serde_json::from_str(r#"{"type":"tool.completed","tool":{"callId":"tool1","status":"completed","output":"contents"}}"#).unwrap_or_else(|e| panic!("payload 21 tool.completed: {e}")),
        serde_json::from_str(r#"{"type":"tool.started","tool":{"callId":"tool2","name":"bash","kind":"execute"}}"#).unwrap_or_else(|e| panic!("payload 22 tool.started: {e}")),
        serde_json::from_str(r#"{"type":"tool.failed","tool":{"callId":"tool2","status":"failed","error":"boom"}}"#).unwrap_or_else(|e| panic!("payload 23 tool.failed: {e}")),
        serde_json::from_str(r#"{"type":"tool.started","tool":{"callId":"tool3","name":"grep","kind":"search"}}"#).unwrap_or_else(|e| panic!("payload 24 tool.started: {e}")),
        serde_json::from_str(r#"{"type":"tool.cancelled","tool":{"callId":"tool3","status":"cancelled","statusDetail":"user"}}"#).unwrap_or_else(|e| panic!("payload 25 tool.cancelled: {e}")),
        serde_json::from_str(r#"{"type":"permission.requested","request":{"requestId":"perm1","toolCallId":"tool1","title":"Allow?","options":[{"optionId":"allow","name":"Allow","kind":"allow_once"}]}}"#).unwrap_or_else(|e| panic!("payload 26 permission.requested: {e}")),
        serde_json::from_str(r#"{"type":"permission.resolved","requestId":"perm1","optionId":"allow","outcome":"approved","resolvedBy":"user"}"#).unwrap_or_else(|e| panic!("payload 27 permission.resolved: {e}")),
        serde_json::from_str(r#"{"type":"permission.requested","request":{"requestId":"perm2","title":"Allow?"}}"#).unwrap_or_else(|e| panic!("payload 28 permission.requested: {e}")),
        serde_json::from_str(r#"{"type":"permission.cancelled","requestId":"perm2","reason":"timeout"}"#).unwrap_or_else(|e| panic!("payload 29 permission.cancelled: {e}")),
        serde_json::from_str(r#"{"type":"question.requested","question":{"requestId":"q1","prompt":"Pick","fields":{"choice":["a","b"]}}}"#).unwrap_or_else(|e| panic!("payload 30 question.requested: {e}")),
        serde_json::from_str(r#"{"type":"question.resolved","requestId":"q1","answers":{"choice":"a"}}"#).unwrap_or_else(|e| panic!("payload 31 question.resolved: {e}")),
        serde_json::from_str(r#"{"type":"question.requested","question":{"requestId":"q2","prompt":"Pick?"}}"#).unwrap_or_else(|e| panic!("payload 32 question.requested: {e}")),
        serde_json::from_str(r#"{"type":"question.cancelled","requestId":"q2","reason":"skip"}"#).unwrap_or_else(|e| panic!("payload 33 question.cancelled: {e}")),
        serde_json::from_str(r#"{"type":"plan.updated","plan":{"planId":"p1","kind":"proposed_plan","status":"proposed","entries":[{"id":"e1","content":"do it","status":"pending"}]}}"#).unwrap_or_else(|e| panic!("payload 34 plan.updated: {e}")),
        serde_json::from_str(r#"{"type":"plan.removed","planId":"p1"}"#).unwrap_or_else(|e| panic!("payload 35 plan.removed: {e}")),
        serde_json::from_str(r#"{"type":"plan.updated","plan":{"planId":"p2","status":"active","entries":[]}}"#).unwrap_or_else(|e| panic!("payload 36 plan.updated: {e}")),
        serde_json::from_str(r#"{"type":"goal.command","action":"set","objective":"ship","executedLocally":false}"#).unwrap_or_else(|e| panic!("payload 37 goal.command: {e}")),
        serde_json::from_str(r#"{"type":"goal.updated","goal":{"goalId":"g1","objective":"ship it","status":"active","tokenBudget":1000}}"#).unwrap_or_else(|e| panic!("payload 38 goal.updated: {e}")),
        serde_json::from_str(r#"{"type":"goal.cleared","goalId":"g1","reason":"done"}"#).unwrap_or_else(|e| panic!("payload 39 goal.cleared: {e}")),
        serde_json::from_str(r#"{"type":"goal.updated","goal":{"goalId":"g2","objective":"ship more","status":"paused"}}"#).unwrap_or_else(|e| panic!("payload 40 goal.updated: {e}")),
        serde_json::from_str(r#"{"type":"subagent.started","subagent":{"agentId":"sa1","status":"running","title":"researcher"}}"#).unwrap_or_else(|e| panic!("payload 41 subagent.started: {e}")),
        serde_json::from_str(r#"{"type":"subagent.updated","subagent":{"agentId":"sa1","liveText":"working"}}"#).unwrap_or_else(|e| panic!("payload 42 subagent.updated: {e}")),
        serde_json::from_str(r#"{"type":"subagent.completed","subagent":{"agentId":"sa1","status":"completed","result":"done"}}"#).unwrap_or_else(|e| panic!("payload 43 subagent.completed: {e}")),
        serde_json::from_str(r#"{"type":"subagent.started","subagent":{"agentId":"sa2","status":"running"}}"#).unwrap_or_else(|e| panic!("payload 44 subagent.started: {e}")),
        serde_json::from_str(r#"{"type":"subagent.failed","subagent":{"agentId":"sa2","status":"failed","error":"oops"}}"#).unwrap_or_else(|e| panic!("payload 45 subagent.failed: {e}")),
        serde_json::from_str(r#"{"type":"subagent.started","subagent":{"agentId":"sa3","status":"running"}}"#).unwrap_or_else(|e| panic!("payload 46 subagent.started: {e}")),
        serde_json::from_str(r#"{"type":"subagent.cancelled","subagent":{"agentId":"sa3","status":"cancelled"}}"#).unwrap_or_else(|e| panic!("payload 47 subagent.cancelled: {e}")),
        serde_json::from_str(r#"{"type":"workflow.started","workflow":{"workflowId":"wf1","status":"running","name":"flow","phases":[{"index":0,"title":"Scan","status":"in_progress"}],"agents":[{"index":0,"label":"audit","state":"running"}]}}"#).unwrap_or_else(|e| panic!("payload 48 workflow.started: {e}")),
        serde_json::from_str(r#"{"type":"workflow.updated","workflow":{"workflowId":"wf1","agents":[{"index":0,"label":"audit","state":"running"}]}}"#).unwrap_or_else(|e| panic!("payload 49 workflow.updated: {e}")),
        serde_json::from_str(r#"{"type":"workflow.backgrounded","workflow":{"workflowId":"wf1","status":"backgrounded"}}"#).unwrap_or_else(|e| panic!("payload 50 workflow.backgrounded: {e}")),
        serde_json::from_str(r#"{"type":"workflow.completed","workflow":{"workflowId":"wf1","status":"completed","returnValue":"ok"}}"#).unwrap_or_else(|e| panic!("payload 51 workflow.completed: {e}")),
        serde_json::from_str(r#"{"type":"workflow.started","workflow":{"workflowId":"wf2","status":"running"}}"#).unwrap_or_else(|e| panic!("payload 52 workflow.started: {e}")),
        serde_json::from_str(r#"{"type":"workflow.failed","workflow":{"workflowId":"wf2","status":"failed","error":"bad"}}"#).unwrap_or_else(|e| panic!("payload 53 workflow.failed: {e}")),
        serde_json::from_str(r#"{"type":"workflow.started","workflow":{"workflowId":"wf3","status":"running"}}"#).unwrap_or_else(|e| panic!("payload 54 workflow.started: {e}")),
        serde_json::from_str(r#"{"type":"workflow.cancelled","workflow":{"workflowId":"wf3","status":"cancelled"}}"#).unwrap_or_else(|e| panic!("payload 55 workflow.cancelled: {e}")),
        serde_json::from_str(r#"{"type":"workflow.started","workflow":{"workflowId":"wf4","status":"running"}}"#).unwrap_or_else(|e| panic!("payload 56 workflow.started: {e}")),
        serde_json::from_str(r#"{"type":"workflow.removed","workflowId":"wf4"}"#).unwrap_or_else(|e| panic!("payload 57 workflow.removed: {e}")),
        serde_json::from_str(r#"{"type":"background.started","task":{"taskId":"bt1","kind":"command","status":"running","label":"watch"}}"#).unwrap_or_else(|e| panic!("payload 58 background.started: {e}")),
        serde_json::from_str(r#"{"type":"background.updated","task":{"taskId":"bt1","progress":{"percent":50}}}"#).unwrap_or_else(|e| panic!("payload 59 background.updated: {e}")),
        serde_json::from_str(r#"{"type":"background.attention","task":{"taskId":"bt1","status":"waiting"}}"#).unwrap_or_else(|e| panic!("payload 60 background.attention: {e}")),
        serde_json::from_str(r#"{"type":"background.finished","task":{"taskId":"bt1","status":"completed","exitCode":0}}"#).unwrap_or_else(|e| panic!("payload 61 background.finished: {e}")),
        serde_json::from_str(r#"{"type":"background.snapshot","tasks":[{"taskId":"bt2","kind":"monitor","status":"running","awaited":true}]}"#).unwrap_or_else(|e| panic!("payload 62 background.snapshot: {e}")),
        serde_json::from_str(r#"{"type":"background.lost","taskId":"bt2","reason":"runner_offline"}"#).unwrap_or_else(|e| panic!("payload 63 background.lost: {e}")),
        serde_json::from_str(r#"{"type":"usage.updated","usage":{"inputTokens":100,"outputTokens":50,"totalTokens":150,"model":"m1","basis":"turn"}}"#).unwrap_or_else(|e| panic!("payload 64 usage.updated: {e}")),
        serde_json::from_str(r#"{"type":"usage.round_summary","summary":{"round":1,"tokens":150}}"#).unwrap_or_else(|e| panic!("payload 65 usage.round_summary: {e}")),
        serde_json::from_str(r#"{"type":"usage.rate_limit","info":{"status":"allowed","remaining":5}}"#).unwrap_or_else(|e| panic!("payload 66 usage.rate_limit: {e}")),
        serde_json::from_str(r#"{"type":"usage.thinking","tokens":42,"delta":5,"model":"m1"}"#).unwrap_or_else(|e| panic!("payload 67 usage.thinking: {e}")),
        serde_json::from_str(r#"{"type":"error.occurred","error":{"id":"err1","kind":"rate_limit","message":"slow down","code":"429","retryable":true}}"#).unwrap_or_else(|e| panic!("payload 68 error.occurred: {e}")),
        serde_json::from_str(r#"{"type":"error.retry","attempt":1,"maxAttempts":3,"retryAfterMs":2000}"#).unwrap_or_else(|e| panic!("payload 69 error.retry: {e}")),
        serde_json::from_str(r#"{"type":"error.resolved","errorId":"err1"}"#).unwrap_or_else(|e| panic!("payload 70 error.resolved: {e}")),
        serde_json::from_str(r#"{"type":"notice","severity":"warning","title":"Heads up","description":"desc","message":"msg","code":"config_warning","source":"hub","data":{"x":1},"inTranscript":true}"#).unwrap_or_else(|e| panic!("payload 71 notice: {e}")),
        serde_json::from_str(r#"{"type":"context.compaction.started","compactionId":"c1","trigger":"manual","tokensBefore":9000}"#).unwrap_or_else(|e| panic!("payload 72 context.compaction.started: {e}")),
        serde_json::from_str(r#"{"type":"context.compaction.summary","compactionId":"c1","summary":"condensed"}"#).unwrap_or_else(|e| panic!("payload 73 context.compaction.summary: {e}")),
        serde_json::from_str(r#"{"type":"context.compaction.completed","compactionId":"c1","tokensBefore":9000,"tokensAfter":2000,"durationMs":1500}"#).unwrap_or_else(|e| panic!("payload 74 context.compaction.completed: {e}")),
        serde_json::from_str(r#"{"type":"context.compaction.started","compactionId":"c2"}"#).unwrap_or_else(|e| panic!("payload 75 context.compaction.started: {e}")),
        serde_json::from_str(r#"{"type":"context.compaction.failed","compactionId":"c2","error":"oom"}"#).unwrap_or_else(|e| panic!("payload 76 context.compaction.failed: {e}")),
        serde_json::from_str(r#"{"type":"artifact.image","imageId":"img1","fileName":"a.png","mimeType":"image/png","path":"/tmp/a.png","status":"generated"}"#).unwrap_or_else(|e| panic!("payload 77 artifact.image: {e}")),
        serde_json::from_str(r#"{"type":"artifact.diff","callId":"tool1","path":"a.rs","diff":"+x"}"#).unwrap_or_else(|e| panic!("payload 78 artifact.diff: {e}")),
        serde_json::from_str(r#"{"type":"artifact.file","fileId":"file1","filename":"out.txt","mimeType":"text/plain","size":12,"sha256":"abc","title":"Report"}"#).unwrap_or_else(|e| panic!("payload 79 artifact.file: {e}")),
        serde_json::from_str(r#"{"type":"prompt.queued","clientMessageId":"cm1","localId":"l1","text":"hello"}"#).unwrap_or_else(|e| panic!("payload 80 prompt.queued: {e}")),
        serde_json::from_str(r#"{"type":"prompt.consumed","clientMessageId":"cm1"}"#).unwrap_or_else(|e| panic!("payload 81 prompt.consumed: {e}")),
        serde_json::from_str(r#"{"type":"prompt.queued","clientMessageId":"cm2","text":"steer me"}"#).unwrap_or_else(|e| panic!("payload 82 prompt.queued: {e}")),
        serde_json::from_str(r#"{"type":"prompt.steered","clientMessageId":"cm2"}"#).unwrap_or_else(|e| panic!("payload 83 prompt.steered: {e}")),
        serde_json::from_str(r#"{"type":"prompt.queued","clientMessageId":"cm3","text":"cancel me"}"#).unwrap_or_else(|e| panic!("payload 84 prompt.queued: {e}")),
        serde_json::from_str(r#"{"type":"prompt.cancelled","clientMessageId":"cm3","reason":"user"}"#).unwrap_or_else(|e| panic!("payload 85 prompt.cancelled: {e}")),
        serde_json::from_str(r#"{"type":"prompt.queued","clientMessageId":"cm4","text":"retry"}"#).unwrap_or_else(|e| panic!("payload 86 prompt.queued: {e}")),
        serde_json::from_str(r#"{"type":"prompt.requeued","clientMessageId":"cm4","reason":"retry"}"#).unwrap_or_else(|e| panic!("payload 87 prompt.requeued: {e}")),
        serde_json::from_str(r#"{"type":"prompt.queued","clientMessageId":"cm5","text":"lost"}"#).unwrap_or_else(|e| panic!("payload 88 prompt.queued: {e}")),
        serde_json::from_str(r#"{"type":"prompt.indeterminate","clientMessageId":"cm5","reason":"lost"}"#).unwrap_or_else(|e| panic!("payload 89 prompt.indeterminate: {e}")),
        serde_json::from_str(r#"{"type":"prompt.queued","clientMessageId":"cm6","text":"verify"}"#).unwrap_or_else(|e| panic!("payload 90 prompt.queued: {e}")),
        serde_json::from_str(r#"{"type":"prompt.delivery_verified","clientMessageId":"cm6","verdict":"ok"}"#).unwrap_or_else(|e| panic!("payload 91 prompt.delivery_verified: {e}")),
        serde_json::from_str(r#"{"type":"session.tasks.changed","taskId":"task1","reason":"active"}"#).unwrap_or_else(|e| panic!("payload 92 session.tasks.changed: {e}")),
        serde_json::from_str(r#"{"type":"prompt.wait_changed","waiting":true,"reason":"machine_capacity","since":1000,"attempts":2,"machineBusy":2,"machineCapacity":2}"#).unwrap_or_else(|e| panic!("payload 93 prompt.wait_changed: {e}")),
        serde_json::from_str(r#"{"type":"turn.updated","status":"thinking","data":{"step":2}}"#).unwrap_or_else(|e| panic!("payload 94 turn.updated: {e}")),
        serde_json::from_str(r#"{"type":"turn.ended","outcome":"completed","stopReason":"end_turn","numTurns":1,"durationMs":1200}"#).unwrap_or_else(|e| panic!("payload 95 turn.ended: {e}")),
        serde_json::from_str(r#"{"type":"future.event","x":1}"#).unwrap_or_else(|e| panic!("payload 96 future.event: {e}")),
    ];
    payloads
        .into_iter()
        .enumerate()
        .map(|(index, payload)| {
            let seq = index as i64 + 1;
            serde_json::from_value(json!({
                "schemaVersion": 1,
                "eventId": format!("ev_all_{seq}"),
                "sessionId": ALL_EVENTS_SESSION_ID,
                "turnId": "turn_1",
                "epoch": ALL_EVENTS_EPOCH,
                "seq": seq,
                "timestamp": 10_000 + seq * 100,
                "source": {"kind": "agent", "agent": "claude", "backend": "trace"},
                "channel": "state",
                "origin": "live",
                "payload": payload,
            }))
            .unwrap_or_else(|err| panic!("all-events trace event {seq} must decode: {err}"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    #[test]
    fn trace_covers_all_78_real_event_types_and_one_unknown() {
        let trace = all_events_trace();
        let mut names = BTreeSet::new();
        for event in &trace {
            names.insert(event.payload.type_name());
        }
        assert!(names.contains("unknown"));
        assert_eq!(names.len(), 79, "78 real types + unknown");
        assert_eq!(names.len() - 1, 78);
    }

    #[test]
    fn trace_ids_and_seq_are_contiguous() {
        let trace = all_events_trace();
        for (index, event) in trace.iter().enumerate() {
            assert_eq!(event.seq, Some(index as i64 + 1));
            assert_eq!(event.session_id, ALL_EVENTS_SESSION_ID);
        }
    }
}
