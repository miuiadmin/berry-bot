//! `session_task` / `bot_task` execution shared by the Hub MCP gateway and
//! the CLI-First `/api/v1/tools/call` surface (`2.2-W2-01`).

use serde_json::{Value, json};

use crate::auth::Caller;
use crate::error::ApiError;
use crate::http::fetch_session_for_caller;
use crate::state::{AppState, now_ms};

// ---------------------------------------------------------------------------
// Task tools (`session_task` / `bot_task`) — one implementation for both the
// ordinary-session and BotHome token surfaces (`berry-tools` schemas).
// ---------------------------------------------------------------------------

async fn find_task_by_ref(
    state: &AppState,
    session_id: &str,
    args: &Value,
) -> Result<berry_store::SessionTaskRow, ApiError> {
    let reference = args
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("invalid_request", "taskId is required"))?;
    let tasks = state
        .store
        .list_session_tasks(session_id)
        .await
        .map_err(ApiError::from_store)?;
    tasks
        .into_iter()
        .find(|t| t.id == reference || t.id.starts_with(reference))
        .ok_or_else(|| ApiError::not_found("task_not_found", format!("task {reference} not found")))
}

pub(crate) fn parse_task_duration_ms(text: &str) -> Option<i64> {
    let text: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    let text = text.to_lowercase();
    if text.is_empty() || text.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let unit_ms = |unit: &str| match unit {
        "ms" => Some(1),
        "s" => Some(1_000),
        "m" => Some(60_000),
        "h" => Some(3_600_000),
        "d" => Some(86_400_000),
        "w" => Some(7 * 86_400_000),
        _ => None,
    };
    let mut total = 0i64;
    let mut rest = text.as_str();
    while !rest.is_empty() {
        let digits = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        if digits == 0 {
            return None;
        }
        let (number, tail) = rest.split_at(digits);
        let number: i64 = number.parse().ok()?;
        let unit_len = tail.chars().take_while(|c| c.is_ascii_alphabetic()).count();
        if unit_len == 0 {
            return None;
        }
        let (unit, tail) = tail.split_at(unit_len);
        total = total.checked_add(number.checked_mul(unit_ms(unit)?)?)?;
        rest = tail;
    }
    (total > 0).then_some(total)
}

pub(crate) fn parse_task_point_in_time(text: &str, now: i64) -> Option<i64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().all(|c| c.is_ascii_digit()) {
        let value: i64 = trimmed.parse().ok()?;
        return Some(if value < 10_000_000_000 {
            value * 1000
        } else {
            value
        });
    }
    let lower = trimmed.to_ascii_lowercase();
    let relative = lower
        .strip_prefix("in ")
        .or_else(|| lower.strip_prefix('+'))
        .map(str::trim)
        .unwrap_or(lower.as_str());
    parse_task_duration_ms(relative).map(|ms| now.saturating_add(ms))
}

pub(crate) async fn execute_task_tool(
    state: &AppState,
    caller: &Caller,
    sid: &str,
    args: &Value,
    allow_run_now: bool,
) -> Result<Value, ApiError> {
    let session = fetch_session_for_caller(state, caller, sid).await?;
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("list");
    let now = now_ms();
    let task_json = |row: &berry_store::SessionTaskRow| {
        serde_json::to_value(crate::session_tasks::task_dto(
            row,
            session.title.as_deref(),
        ))
        .unwrap_or(Value::Null)
    };
    match action {
        "list" => {
            let rows = state
                .store
                .list_session_tasks(&session.id)
                .await
                .map_err(ApiError::from_store)?;
            let tasks: Vec<Value> = rows.iter().map(task_json).collect();
            Ok(json!({ "tasks": tasks }))
        }
        "create" | "add" => {
            if session.status == "archived" {
                return Err(ApiError::conflict(
                    "session_archived",
                    "an archived session takes no tasks",
                ));
            }
            let text = args
                .get("text")
                .or_else(|| args.get("prompt"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let items: Option<Vec<String>> = args
                .get("prompts")
                .and_then(Value::as_array)
                .map(|prompts| {
                    prompts
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
                .filter(|v| !v.is_empty());
            let schedule = args
                .get("schedule")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let every = args
                .get("every")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| schedule.filter(|s| parse_task_duration_ms(s).is_some()));
            let at = args
                .get("at")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    schedule.filter(|s| parse_task_duration_ms(s).is_none() && !s.contains(' '))
                });
            let start_at_raw = args
                .get("startAt")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let max_runs_arg = args.get("maxRuns").and_then(Value::as_i64);
            let (kind, interval_ms, max_runs, start_at) = if let Some(at_raw) = at {
                if text.is_none() || items.is_some() {
                    return Err(ApiError::bad_request(
                        "invalid_request",
                        "a one-shot takes text, not prompts",
                    ));
                }
                let at_ms = parse_task_point_in_time(at_raw, now).ok_or_else(|| {
                    ApiError::bad_request(
                        "invalid_request",
                        format!("cannot parse at=\"{at_raw}\" (ISO 8601 or \"in 30m\")"),
                    )
                })?;
                (
                    berry_store::KIND_REPEAT.to_string(),
                    berry_store::MIN_INTERVAL_MS,
                    Some(Some(1)),
                    Some(at_ms),
                )
            } else {
                let every_raw = every.ok_or_else(|| {
                    ApiError::bad_request(
                        "invalid_request",
                        "action=create needs every (repeating / queue task) or at (one-shot), plus text or prompts",
                    )
                })?;
                let interval = parse_task_duration_ms(every_raw).ok_or_else(|| {
                    ApiError::bad_request(
                        "invalid_request",
                        format!("cannot parse every=\"{every_raw}\" (use 90m, 2h, 1d …)"),
                    )
                })?;
                let start_at = match start_at_raw {
                    Some(raw) => Some(parse_task_point_in_time(raw, now).ok_or_else(|| {
                        ApiError::bad_request(
                            "invalid_request",
                            format!("cannot parse startAt=\"{raw}\" (ISO 8601 or \"in 30m\")"),
                        )
                    })?),
                    None => None,
                };
                let kind = if items.is_some() {
                    berry_store::KIND_QUEUE
                } else {
                    berry_store::KIND_REPEAT
                };
                (kind.to_string(), interval, max_runs_arg.map(Some), start_at)
            };
            let input = crate::session_tasks::validate_task_input(
                Some(&kind),
                text.as_deref(),
                items.as_deref(),
                interval_ms,
                max_runs,
                start_at,
            )?;
            let active = state
                .store
                .count_active_session_tasks(&session.id)
                .await
                .map_err(ApiError::from_store)?;
            if active >= berry_store::MAX_ACTIVE_PER_SESSION {
                return Err(ApiError::bad_request(
                    "too_many_tasks",
                    format!(
                        "a session carries at most {} active tasks",
                        berry_store::MAX_ACTIVE_PER_SESSION
                    ),
                ));
            }
            let start_at = input.start_at.or(Some(now));
            let new = berry_store::NewSessionTask {
                id: state.gen_id("task"),
                namespace: session.namespace.clone(),
                session_id: session.id.clone(),
                kind: input.kind,
                items: input.items,
                interval_ms: input.interval_ms,
                max_runs: input.max_runs.flatten(),
                start_at,
                next_run_at: Some(start_at.map(|at| at.max(now)).unwrap_or(now)),
                client_local_id: None,
                created_at: now,
            };
            state
                .store
                .insert_session_task(&new)
                .await
                .map_err(ApiError::from_store)?;
            let row = state
                .store
                .get_session_task(&new.id)
                .await
                .map_err(ApiError::from_store)?
                .ok_or_else(|| ApiError::internal("the task vanished as it was made"))?;
            crate::session_tasks::changed(state, &session.id, &row.id, "created").await;
            Ok(json!({ "task": task_json(&row) }))
        }
        "pause" | "resume" => {
            let task = find_task_by_ref(state, &session.id, args).await?;
            if action == "pause" {
                crate::session_tasks_http::pause(state, &task, now).await?;
            } else {
                crate::session_tasks_http::resume(state, &task, now).await?;
            }
            crate::session_tasks::changed(state, &session.id, &task.id, "updated").await;
            let row = state
                .store
                .get_session_task(&task.id)
                .await
                .map_err(ApiError::from_store)?
                .unwrap_or(task);
            Ok(json!({ "task": task_json(&row) }))
        }
        "delete" => {
            let task = find_task_by_ref(state, &session.id, args).await?;
            let prompt = crate::session_tasks_http::delete_task(state, &task).await?;
            Ok(json!({ "ok": true, "prompt": prompt }))
        }
        "run_now" if allow_run_now => {
            let task = find_task_by_ref(state, &session.id, args).await?;
            if task.pending_local_id.is_some() {
                return Err(ApiError::conflict(
                    "prompt_pending",
                    "the task's last prompt has not settled yet",
                ));
            }
            if session.status == "archived" {
                return Err(ApiError::conflict(
                    "session_archived",
                    "an archived session takes no prompts",
                ));
            }
            state
                .store
                .set_session_task_next_run(&task.id, now, now)
                .await
                .map_err(ApiError::from_store)?;
            crate::session_tasks::task_changed_by_hand(state, &task);
            crate::session_tasks::changed(state, &session.id, &task.id, "run_now").await;
            let row = state
                .store
                .get_session_task(&task.id)
                .await
                .map_err(ApiError::from_store)?
                .unwrap_or(task);
            Ok(json!({ "task": task_json(&row) }))
        }
        other => Err(ApiError::bad_request(
            "invalid_action",
            format!("unsupported task action: {other}"),
        )),
    }
}
