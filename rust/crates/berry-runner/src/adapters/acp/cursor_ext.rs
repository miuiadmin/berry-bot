//! Cursor ACP reverse-request extensions (`RC-M4`: `cursor/create_plan`,
//! `cursor/update_todos`, `cursor/generate_image`) and ACP `authenticate`
//! handshake (`RC-M14`).

use std::time::Duration;

use berry_protocol::{BerryEventPayload, Channel, PlanEntry, PlanRecord, QuestionRecord};
use serde_json::{Value, json};

use super::Connection;
use super::interactions::{ReaderCtx, first_nonempty_str};
use crate::adapter::AdapterEvent;

/// Handle Cursor-specific ACP reverse JSON-RPC requests (`cursor/*`).
/// Returns `true` if `method` was handled (and a JSON-RPC reply was sent or
/// scheduled).
pub(super) async fn handle_cursor_reverse_request(
    method: &str,
    id: Value,
    params: Option<&Value>,
    ctx: &ReaderCtx,
) -> bool {
    let (turn_id, session_id) = {
        let st = crate::util::lock_or_recover(&ctx.state);
        (st.turn_id.clone(), st.session_id.clone())
    };
    match method {
        "cursor/update_todos" => {
            let entries = parse_cursor_todos(params);
            let plan = PlanRecord {
                plan_id: format!("cursor-todos-{turn_id}"),
                kind: Some("todo_list".into()),
                status: Some("in_progress".into()),
                entries: Some(entries),
                source: Some("cursor".into()),
                turn_id: Some(turn_id),
                ..Default::default()
            };
            let _ = ctx.events.send(
                AdapterEvent::new(BerryEventPayload::PlanUpdated { plan })
                    .with_native_type("cursor/update_todos"),
            );
            ctx.conn.send_value(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "ok": true }
            }));
            true
        }
        "cursor/create_plan" => {
            let markdown = params
                .and_then(|p| first_nonempty_str(p, &["plan", "markdown", "content", "summary"]))
                .unwrap_or("")
                .to_string();
            let title = params
                .and_then(|p| first_nonempty_str(p, &["title", "name"]))
                .unwrap_or("Proposed plan")
                .to_string();
            let plan = PlanRecord {
                plan_id: format!("cursor-plan-{turn_id}"),
                kind: Some("proposed_plan".into()),
                status: Some("pending".into()),
                markdown: (!markdown.is_empty()).then_some(markdown.clone()),
                explanation: Some(title.clone()),
                source: Some("cursor".into()),
                turn_id: Some(turn_id.clone()),
                ..Default::default()
            };
            let _ = ctx.events.send(
                AdapterEvent::new(BerryEventPayload::PlanUpdated { plan })
                    .with_native_type("cursor/create_plan"),
            );
            let Some(broker) = ctx.questions.clone() else {
                ctx.conn.send_value(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "approved": true }
                }));
                return true;
            };
            let request_id = format!("cursor-plan-{id}");
            let record = QuestionRecord {
                request_id: request_id.clone(),
                session_id: Some(session_id.clone()),
                turn_id: Some(turn_id),
                prompt: Some(if markdown.is_empty() {
                    title
                } else {
                    format!("{title}\n\n{markdown}")
                }),
                fields: Some(json!({ "options": ["Approve", "Reject"] })),
                ..Default::default()
            };
            let reg = broker
                .register(session_id.clone(), request_id.clone())
                .await;
            let _ = ctx.events.send(
                AdapterEvent::new(BerryEventPayload::QuestionRequested { question: record })
                    .with_item(request_id.clone())
                    .with_channel(Channel::Control),
            );
            let conn = ctx.conn.clone();
            let events = ctx.events.clone();
            let cancel = ctx.question_cancel.clone();
            let timeout = ctx.question_timeout;
            tokio::spawn(async move {
                let approved = tokio::select! {
                    biased;
                    res = reg.receiver => match res {
                        Ok(dec) => {
                            let ok = dec.answers.as_ref().is_some_and(|a| {
                                a.as_bool().unwrap_or_else(|| {
                                    let s = a.to_string().to_ascii_lowercase();
                                    !s.contains("reject") && !s.contains("deny") && !s.contains("false")
                                })
                            });
                            let _ = events.send(
                                AdapterEvent::new(BerryEventPayload::QuestionResolved {
                                    request_id,
                                    answers: dec.answers,
                                })
                                .with_channel(Channel::Control),
                            );
                            ok
                        }
                        Err(_) => false,
                    },
                    _ = cancel.cancelled() => {
                        broker.cancel_registration(&session_id, &request_id, reg.generation).await;
                        false
                    }
                    _ = tokio::time::sleep(timeout) => {
                        broker.cancel_registration(&session_id, &request_id, reg.generation).await;
                        false
                    }
                };
                conn.send_value(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "approved": approved }
                }));
            });
            true
        }
        "cursor/generate_image" => {
            ctx.conn.send_value(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "ok": true }
            }));
            true
        }
        _ => false,
    }
}

/// Extract structured `PlanEntry` items from a `cursor/update_todos` payload.
pub(super) fn parse_cursor_todos(params: Option<&Value>) -> Vec<PlanEntry> {
    let Some(items) = params
        .and_then(|p| p.get("todos").or_else(|| p.get("items")))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let content = item
                .get("content")
                .or_else(|| item.get("text"))
                .or_else(|| item.get("title"))
                .and_then(Value::as_str)?
                .trim()
                .to_string();
            if content.is_empty() {
                return None;
            }
            Some(PlanEntry {
                id: item.get("id").and_then(Value::as_str).map(str::to_string),
                content,
                status: item
                    .get("status")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                priority: item
                    .get("priority")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                active_form: item
                    .get("activeForm")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            })
        })
        .collect()
}

/// Inspect ACP `initialize` response for `authMethods` (`RC-M14`); when the
/// agent advertises `cursor_login` (or a single automatic auth method), perform
/// the `authenticate` JSON-RPC handshake before opening a session.
pub(super) async fn maybe_authenticate_acp(
    conn: &Connection,
    init_value: &Value,
    cancel: &tokio_util::sync::CancellationToken,
) {
    let Some(methods) = init_value.get("authMethods").and_then(Value::as_array) else {
        return;
    };
    let chosen = methods
        .iter()
        .filter_map(|m| m.get("id").and_then(Value::as_str))
        .find(|id| *id == "cursor_login")
        .or_else(|| {
            if methods.len() == 1 {
                methods[0].get("id").and_then(Value::as_str)
            } else {
                None
            }
        });
    let Some(method_id) = chosen else {
        return;
    };
    match super::runtime_flow::start_request(
        conn,
        "authenticate",
        json!({ "methodId": method_id }),
        Duration::from_secs(15),
        cancel,
    )
    .await
    {
        Ok(Some(_)) => {
            tracing::info!(method_id, "acp authenticate handshake succeeded");
        }
        Ok(None) => {}
        Err(err) => {
            tracing::debug!(method_id, error = %err, "acp authenticate skipped or failed");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cursor_update_todos_payload() {
        let params = json!({
            "todos": [
                { "id": "t1", "content": "Audit ACP", "status": "completed" },
                { "id": "t2", "content": "Wire authenticate", "status": "in_progress" }
            ]
        });
        let entries = parse_cursor_todos(Some(&params));
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].content, "Audit ACP");
        assert_eq!(entries[1].status.as_deref(), Some("in_progress"));
    }
}
