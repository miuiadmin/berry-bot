//! Context-compaction projection (D-11).
//!
//! - **Claude** SDK frames: `system/status{status:"compacting"}` opens a
//!   compaction; `system/status{compact_result:"failed", compact_error}`
//!   fails it; `system/compact_boundary{compact_metadata:{trigger,
//!   pre_tokens, post_tokens}}` closes it with token deltas. A boundary with no
//!   prior started status emits `started` first so the lifecycle is complete.
//!   A `summary` field (when present) rides as `context.compaction.summary`
//!   before `completed`.
//! - **Codex**: `item/completed` `contextCompaction` (summary / tokens /
//!   failure) and `thread/compacted` (summary / token deltas).
//! - **Pi**: `compaction_end` (summary / tokens / error / aborted).

use berry_protocol::BerryEventPayload;
use serde_json::Value;

use crate::adapter::AdapterEvent;

fn str_at<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn get_str(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| str_at(value, key).map(String::from))
}

fn get_i64(value: &Value, keys: &[&str]) -> Option<i64> {
    keys.iter().find_map(|key| {
        let found = value.get(*key)?;
        if found.is_null() {
            return None;
        }
        found
            .as_i64()
            .or_else(|| found.as_f64().filter(|f| f.is_finite()).map(|f| f as i64))
    })
}

/// Extract token deltas from a compaction item / boundary metadata.
pub fn compaction_tokens(value: &Value) -> (Option<i64>, Option<i64>) {
    let before = get_i64(
        value,
        &[
            "pre_tokens",
            "preTokens",
            "tokens_before",
            "tokensBefore",
            "tokensBeforeCompaction",
        ],
    );
    let after = get_i64(
        value,
        &[
            "post_tokens",
            "postTokens",
            "tokens_after",
            "tokensAfter",
            "estimatedTokensAfter",
            "estimated_tokens_after",
        ],
    );
    (before, after)
}

fn extract_summary(value: &Value) -> Option<String> {
    get_str(
        value,
        &["summary", "summaryText", "summary_text", "summaryMarkdown"],
    )
}

/// Claude compaction lifecycle state.
#[derive(Debug, Default)]
pub struct CompactionState {
    pub active_id: Option<String>,
    pub count: u32,
    last_boundary_key: Option<String>,
}

impl CompactionState {
    pub fn new() -> Self {
        Self::default()
    }

    fn next_id(&mut self, turn_id: &str) -> String {
        self.count += 1;
        format!("claude-compaction-{turn_id}-{}", self.count)
    }

    /// Handle one Claude `system` frame (`status` / `compact_boundary`).
    pub fn claude_system(
        &mut self,
        value: &Value,
        turn_id: &str,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let subtype = value
            .get("subtype")
            .or_else(|| value.get("sub_type"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        match subtype {
            "status" => {
                let status = str_at(value, "status")
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if status == "compacting" && self.active_id.is_none() {
                    let id = self.next_id(turn_id);
                    let trigger = str_at(value, "trigger")
                        .map(String::from)
                        .or_else(|| {
                            value
                                .get("compact_metadata")
                                .and_then(|m| str_at(m, "trigger"))
                                .map(String::from)
                        })
                        .unwrap_or_else(|| "threshold".to_string());
                    self.active_id = Some(id.clone());
                    self.last_boundary_key = None;
                    return vec![
                        AdapterEvent::new(BerryEventPayload::CompactionStarted {
                            compaction_id: Some(id.clone()),
                            trigger: Some(trigger),
                            tokens_before: None,

                            context_window: None,
                            model: None,
                            provider: None,
                            source_command_id: None,
                        })
                        .with_item(id),
                    ];
                }
                if let Some(result) = str_at(value, "compact_result") {
                    let folded = result.to_ascii_lowercase();
                    if matches!(folded.as_str(), "failed" | "failure" | "error") {
                        let id = self
                            .active_id
                            .take()
                            .unwrap_or_else(|| self.next_id(turn_id));
                        let error = str_at(value, "compact_error")
                            .or_else(|| str_at(value, "error"))
                            .unwrap_or("compaction failed")
                            .to_string();
                        return vec![
                            AdapterEvent::new(BerryEventPayload::CompactionFailed {
                                compaction_id: Some(id.clone()),
                                error,

                                trigger: None,
                                error_kind: None,
                                error_id: None,
                                tokens_before: None,
                                model: None,
                                provider: None,
                                retryable: None,
                                source_command_id: None,
                            })
                            .with_item(id),
                        ];
                    }
                }
                let _ = now_ms;
                vec![]
            }
            "compact_boundary" => {
                let metadata = value
                    .get("compact_metadata")
                    .or_else(|| value.get("compactMetadata"))
                    .filter(|v| v.is_object())
                    .unwrap_or(value);
                let trigger = str_at(metadata, "trigger")
                    .or_else(|| str_at(value, "trigger"))
                    .map(String::from);
                let (pre, post) = compaction_tokens(metadata);
                let (pre, post) = if pre.is_none() && post.is_none() {
                    compaction_tokens(value)
                } else {
                    (pre, post)
                };
                let summary = extract_summary(value).or_else(|| extract_summary(metadata));
                let key =
                    serde_json::to_string(&(&trigger, pre, post, &summary)).unwrap_or_default();
                if self.last_boundary_key.as_deref() == Some(key.as_str()) {
                    return vec![];
                }
                self.last_boundary_key = Some(key);
                let mut out = Vec::new();
                let id = match self.active_id.take() {
                    Some(id) => id,
                    None => {
                        let id = self.next_id(turn_id);
                        out.push(
                            AdapterEvent::new(BerryEventPayload::CompactionStarted {
                                compaction_id: Some(id.clone()),
                                trigger: Some(
                                    trigger.clone().unwrap_or_else(|| "auto".to_string()),
                                ),
                                tokens_before: None,

                                context_window: None,
                                model: None,
                                provider: None,
                                source_command_id: None,
                            })
                            .with_item(id.clone()),
                        );
                        id
                    }
                };
                if let Some(summary) = summary {
                    out.push(
                        AdapterEvent::new(BerryEventPayload::CompactionSummary {
                            compaction_id: Some(id.clone()),
                            summary,

                            model: None,
                            provider: None,
                            usage: None,
                            max_tokens: None,
                            shadowed_range: None,
                            shadowed_seqs: None,
                            source_command_id: None,
                        })
                        .with_item(id.clone()),
                    );
                }
                out.push(
                    AdapterEvent::new(BerryEventPayload::CompactionCompleted {
                        compaction_id: Some(id.clone()),
                        tokens_before: pre,
                        tokens_after: post,
                        trigger: trigger.clone(),
                        duration_ms: None,

                        context_window: None,
                        model: None,
                        provider: None,
                        summary_model: None,
                        summary_provider: None,
                        usage: None,
                        source_command_id: None,
                    })
                    .with_item(id),
                );
                out
            }
            _ => vec![],
        }
    }

    /// Turn ended with an active compaction that never reported a result.
    pub fn flush(&mut self, reason: &str) -> Vec<AdapterEvent> {
        let Some(id) = self.active_id.take() else {
            return vec![];
        };
        vec![
            AdapterEvent::new(BerryEventPayload::CompactionFailed {
                compaction_id: Some(id.clone()),
                error: reason.to_string(),

                trigger: None,
                error_kind: None,
                error_id: None,
                tokens_before: None,
                model: None,
                provider: None,
                retryable: None,
                source_command_id: None,
            })
            .with_item(id),
        ]
    }
}

/// Build the events for a Codex `item/completed` `contextCompaction` item or
/// a `thread/compacted` notification. `compaction_id` is the item id or thread
/// id; `summary` is emitted before `completed` when present.
pub fn codex_compaction_end_events(
    item_id: &str,
    item: &Value,
    failed: bool,
    error: Option<&str>,
) -> Vec<AdapterEvent> {
    if failed {
        let message = error
            .filter(|s| !s.trim().is_empty())
            .or_else(|| str_at(item, "error"))
            .or_else(|| str_at(item, "errorMessage"))
            .unwrap_or("compaction failed")
            .to_string();
        return vec![
            AdapterEvent::new(BerryEventPayload::CompactionFailed {
                compaction_id: Some(item_id.to_string()),
                error: message,

                trigger: None,
                error_kind: None,
                error_id: None,
                tokens_before: None,
                model: None,
                provider: None,
                retryable: None,
                source_command_id: None,
            })
            .with_item(item_id.to_string()),
        ];
    }
    let mut out = Vec::new();
    if let Some(summary) = extract_summary(item) {
        out.push(
            AdapterEvent::new(BerryEventPayload::CompactionSummary {
                compaction_id: Some(item_id.to_string()),
                summary,

                model: None,
                provider: None,
                usage: None,
                max_tokens: None,
                shadowed_range: None,
                shadowed_seqs: None,
                source_command_id: None,
            })
            .with_item(item_id.to_string()),
        );
    }
    let (before, after) = compaction_tokens(item);
    out.push(
        AdapterEvent::new(BerryEventPayload::CompactionCompleted {
            compaction_id: Some(item_id.to_string()),
            tokens_before: before,
            tokens_after: after,
            trigger: None,
            duration_ms: None,

            context_window: None,
            model: None,
            provider: None,
            summary_model: None,
            summary_provider: None,
            usage: None,
            source_command_id: None,
        })
        .with_item(item_id.to_string()),
    );
    out
}

/// Build Pi `compaction_end` events (summary before completed / failure).
pub fn pi_compaction_end_events(compaction_id: &str, event: &Value) -> Vec<AdapterEvent> {
    if let Some(error) = get_str(event, &["errorMessage", "error_message"]) {
        return vec![
            AdapterEvent::new(BerryEventPayload::CompactionFailed {
                compaction_id: Some(compaction_id.to_string()),
                error,

                trigger: None,
                error_kind: None,
                error_id: None,
                tokens_before: None,
                model: None,
                provider: None,
                retryable: None,
                source_command_id: None,
            })
            .with_item(compaction_id.to_string()),
        ];
    }
    if event.get("aborted").and_then(Value::as_bool) == Some(true) {
        return vec![
            AdapterEvent::new(BerryEventPayload::CompactionFailed {
                compaction_id: Some(compaction_id.to_string()),
                error: "compaction canceled".to_string(),

                trigger: None,
                error_kind: None,
                error_id: None,
                tokens_before: None,
                model: None,
                provider: None,
                retryable: None,
                source_command_id: None,
            })
            .with_item(compaction_id.to_string()),
        ];
    }
    let mut out = Vec::new();
    if let Some(summary) = extract_summary(event) {
        out.push(
            AdapterEvent::new(BerryEventPayload::CompactionSummary {
                compaction_id: Some(compaction_id.to_string()),
                summary,

                model: None,
                provider: None,
                usage: None,
                max_tokens: None,
                shadowed_range: None,
                shadowed_seqs: None,
                source_command_id: None,
            })
            .with_item(compaction_id.to_string()),
        );
    }
    let (before, after) = compaction_tokens(event);
    out.push(
        AdapterEvent::new(BerryEventPayload::CompactionCompleted {
            compaction_id: Some(compaction_id.to_string()),
            tokens_before: before,
            tokens_after: after,
            trigger: None,
            duration_ms: None,

            context_window: None,
            model: None,
            provider: None,
            summary_model: None,
            summary_provider: None,
            usage: None,
            source_command_id: None,
        })
        .with_item(compaction_id.to_string()),
    );
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_compaction_status_boundary_and_failure() {
        let mut state = CompactionState::new();
        let started = state.claude_system(
            &json!({"type": "system", "subtype": "status", "status": "compacting"}),
            "turn_1",
            10,
        );
        assert_eq!(started.len(), 1);
        assert!(matches!(
            &started[0].payload,
            BerryEventPayload::CompactionStarted { compaction_id: Some(id), trigger: Some(t), .. }
                if id == "claude-compaction-turn_1-1" && t == "threshold"
        ));
        // Duplicate compacting status ignored.
        assert!(
            state
                .claude_system(
                    &json!({"type": "system", "subtype": "status", "status": "compacting"}),
                    "turn_1",
                    11
                )
                .is_empty()
        );
        let completed = state.claude_system(
            &json!({
                "type": "system", "subtype": "compact_boundary",
                "compact_metadata": {"trigger": "auto", "pre_tokens": 1200, "post_tokens": 300}
            }),
            "turn_1",
            20,
        );
        assert_eq!(completed.len(), 1);
        match &completed[0].payload {
            BerryEventPayload::CompactionCompleted {
                compaction_id,
                tokens_before,
                tokens_after,
                ..
            } => {
                assert_eq!(compaction_id.as_deref(), Some("claude-compaction-turn_1-1"));
                assert_eq!(*tokens_before, Some(1200));
                assert_eq!(*tokens_after, Some(300));
            }
            other => panic!("expected compaction.completed, got {other:?}"),
        }
        // Repeated identical boundary folded.
        assert!(
            state
                .claude_system(
                    &json!({
                        "type": "system", "subtype": "compact_boundary",
                        "compact_metadata": {"trigger": "auto", "pre_tokens": 1200, "post_tokens": 300}
                    }),
                    "turn_1",
                    21
                )
                .is_empty()
        );

        // Boundary without prior started emits started + completed.
        let events = state.claude_system(
            &json!({
                "type": "system", "subtype": "compact_boundary",
                "compact_metadata": {"trigger": "manual", "pre_tokens": 900, "post_tokens": 150},
                "summary": "brief summary"
            }),
            "turn_1",
            30,
        );
        assert_eq!(
            events
                .iter()
                .map(|e| e.payload.type_name())
                .collect::<Vec<_>>(),
            vec![
                "context.compaction.started",
                "context.compaction.summary",
                "context.compaction.completed"
            ]
        );
        assert!(matches!(
            &events[1].payload,
            BerryEventPayload::CompactionSummary { summary, .. } if summary == "brief summary"
        ));

        // Failed status uses compact_error and closes the active compaction.
        let _ = state.claude_system(
            &json!({"type": "system", "subtype": "status", "status": "compacting"}),
            "turn_1",
            40,
        );
        let failed = state.claude_system(
            &json!({
                "type": "system", "subtype": "status",
                "compact_result": "failed", "compact_error": "summarizer exploded"
            }),
            "turn_1",
            50,
        );
        assert!(matches!(
            &failed[0].payload,
            BerryEventPayload::CompactionFailed { error, .. } if error == "summarizer exploded"
        ));
        assert!(state.active_id.is_none());
        // Flush fails a dangling active compaction.
        let _ = state.claude_system(
            &json!({"type": "system", "subtype": "status", "status": "compacting"}),
            "turn_1",
            60,
        );
        let flushed = state.flush("turn ended");
        assert!(matches!(
            &flushed[0].payload,
            BerryEventPayload::CompactionFailed { error, .. } if error == "turn ended"
        ));
    }

    #[test]
    fn codex_compaction_events_carry_summary_and_tokens() {
        let events = codex_compaction_end_events(
            "compact-1",
            &json!({"summary": "kept decisions", "pre_tokens": 500, "post_tokens": 80}),
            false,
            None,
        );
        assert_eq!(events.len(), 2);
        assert!(matches!(
            &events[0].payload,
            BerryEventPayload::CompactionSummary { summary, .. } if summary == "kept decisions"
        ));
        assert!(matches!(
            &events[1].payload,
            BerryEventPayload::CompactionCompleted {
                tokens_before: Some(500),
                tokens_after: Some(80),
                ..
            }
        ));
        let failed = codex_compaction_end_events("compact-2", &json!({}), true, Some("boom"));
        assert!(matches!(
            &failed[0].payload,
            BerryEventPayload::CompactionFailed { error, .. } if error == "boom"
        ));
    }

    #[test]
    fn pi_compaction_end_summary_aborted_and_error() {
        let completed = pi_compaction_end_events(
            "pi-1",
            &json!({"summary": "sum", "estimatedTokensAfter": 42}),
        );
        assert_eq!(completed.len(), 2);
        assert!(matches!(
            &completed[1].payload,
            BerryEventPayload::CompactionCompleted {
                tokens_after: Some(42),
                ..
            }
        ));
        let aborted = pi_compaction_end_events("pi-2", &json!({"aborted": true}));
        assert!(matches!(
            &aborted[0].payload,
            BerryEventPayload::CompactionFailed { error, .. } if error == "compaction canceled"
        ));
    }
}
