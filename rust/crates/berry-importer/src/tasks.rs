//! The old hub's session tasks (C-06, H-14), brought over with their runs.
//!
//! A task keeps its id, its session, its prompts, its interval, how often it
//! ran and its history. What is left behind is whatever belonged to the old
//! runner: a prompt still out (`pending_*`) is forgotten, so the new hub
//! starts each task afresh.
//!
//! While the old hub still runs beside the new one, an active task comes
//! over **paused** — the two hubs must never run one task at once. Once the
//! old runner is stopped, `resume_active` brings the active ones over as
//! they were, due at once.

use std::collections::HashMap;
use std::path::Path;
use std::time::Instant;

use serde_json::Value;
use sqlx::Row;

use crate::legacy_sqlite::LegacyReader;
use crate::{ImportError, ImportReport};

/// Bring the old hub's tasks and their runs over. `dry_run` only counts.
pub async fn import_legacy_tasks_async(
    sqlite_path: &Path,
    mysql_url: &str,
    dry_run: bool,
    resume_active: bool,
) -> Result<ImportReport, ImportError> {
    let start = Instant::now();
    let reader = LegacyReader::open(sqlite_path)?;
    let tasks = reader.read_tasks()?;
    let runs = reader.read_task_runs()?;
    let mut report = ImportReport {
        warnings: reader.warnings().to_vec(),
        dry_run,
        tasks_total: tasks.len() as u64,
        task_runs_total: runs.len() as u64,
        ..Default::default()
    };
    if dry_run {
        let active = tasks
            .iter()
            .filter(|task| task.state.as_deref() != Some("paused"))
            .count() as u64;
        report.tasks_paused_by_import = if resume_active { 0 } else { active };
        report.duration_ms = start.elapsed().as_millis() as u64;
        return Ok(report);
    }

    let store = berry_store::Store::connect_and_migrate(mysql_url).await?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut namespaces: HashMap<String, Option<String>> = HashMap::new();

    let mut without_prompt = 0u64;
    let mut unknown_session = 0u64;
    for task in &tasks {
        let items = prompts_of(task.items.as_ref());
        if items.is_empty() {
            without_prompt += 1;
            continue;
        }
        let Some(namespace) = session_namespace(&store, &mut namespaces, &task.session_id).await?
        else {
            unknown_session += 1;
            continue;
        };
        let kind = if task.kind.as_deref() == Some("queue") {
            "queue"
        } else {
            "repeat"
        };
        let active = task.state.as_deref() != Some("paused");
        let (state, next_run_at) = match (active, resume_active) {
            (false, _) => ("paused", None),
            (true, false) => {
                report.tasks_paused_by_import += 1;
                ("paused", None)
            }
            (true, true) => ("active", Some(task.next_run_at.unwrap_or(0).max(now))),
        };
        let created_at = task.created_at.unwrap_or(now);
        sqlx::query(
            "INSERT INTO session_tasks \
             (id, namespace, session_id, kind, state, items_json, interval_ms, max_runs, run_count, \
              next_run_at, start_at, last_run_at, last_consumed_at, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE id = id",
        )
        .bind(&task.id)
        .bind(&namespace)
        .bind(&task.session_id)
        .bind(kind)
        .bind(state)
        .bind(serde_json::to_string(&items)?)
        .bind(task.interval_ms)
        .bind(task.max_runs)
        .bind(task.run_count)
        .bind(next_run_at)
        .bind(task.start_at)
        .bind(task.last_run_at)
        .bind(task.last_consumed_at)
        .bind(created_at)
        .bind(task.updated_at.unwrap_or(created_at))
        .execute(store.pool())
        .await?;
        report.tasks_imported += 1;
    }

    let mut runs_without_session = 0u64;
    for run in &runs {
        let Some(namespace) = session_namespace(&store, &mut namespaces, &run.session_id).await?
        else {
            runs_without_session += 1;
            continue;
        };
        sqlx::query(
            "INSERT INTO session_task_runs \
             (id, namespace, session_id, task_id, task_kind, run_number, local_id, outcome, \
              scheduled_for, recorded_at, taken_at, detail, preview) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE id = id",
        )
        .bind(&run.id)
        .bind(&namespace)
        .bind(&run.session_id)
        .bind(&run.task_id)
        .bind(run.task_kind.as_deref().unwrap_or("repeat"))
        .bind((run.run_number > 0).then_some(run.run_number))
        .bind(&run.local_id)
        .bind(run.outcome.as_deref().unwrap_or("sent"))
        .bind(run.scheduled_for)
        .bind(run.recorded_at)
        .bind(run.taken_at)
        .bind(&run.detail)
        .bind(&run.preview)
        .execute(store.pool())
        .await?;
        report.task_runs_imported += 1;
    }

    if without_prompt > 0 {
        report.warnings.push(format!(
            "{without_prompt} task(s) without a prompt were skipped"
        ));
    }
    if unknown_session > 0 {
        report.warnings.push(format!(
            "{unknown_session} task(s) belong to a session that was not imported"
        ));
    }
    if runs_without_session > 0 {
        report.warnings.push(format!(
            "{runs_without_session} task run(s) belong to a session that was not imported"
        ));
    }
    if report.tasks_paused_by_import > 0 {
        report.warnings.push(format!(
            "{} active task(s) came over paused: resume them once the old runner is stopped \
             (or import with --resume-active)",
            report.tasks_paused_by_import
        ));
    }
    report.duration_ms = start.elapsed().as_millis() as u64;
    Ok(report)
}

/// The namespace of a session the hub knows (read once per session), or
/// `None` when there is no such session.
async fn session_namespace(
    store: &berry_store::Store,
    cache: &mut HashMap<String, Option<String>>,
    session_id: &str,
) -> Result<Option<String>, ImportError> {
    if let Some(namespace) = cache.get(session_id) {
        return Ok(namespace.clone());
    }
    let found = sqlx::query("SELECT namespace FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_optional(store.pool())
        .await?
        .map(|row| row.try_get::<String, _>("namespace"))
        .transpose()?;
    cache.insert(session_id.to_string(), found.clone());
    Ok(found)
}

/// A task's prompts: the old hub's `items` is an array of prompt strings.
fn prompts_of(items: Option<&Value>) -> Vec<String> {
    match items {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| match item {
                Value::String(text) => Some(text.clone()),
                // A prompt object of the old CLI: its text.
                Value::Object(fields) => fields
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                _ => None,
            })
            .filter(|text| !text.trim().is_empty())
            .collect(),
        Some(Value::String(text)) => vec![text.clone()],
        _ => Vec::new(),
    }
}

/// Synchronous facade of [`import_legacy_tasks_async`] for the CLI.
pub fn import_legacy_tasks(
    sqlite_path: &Path,
    mysql_url: &str,
    dry_run: bool,
    resume_active: bool,
) -> Result<ImportReport, ImportError> {
    crate::import::private_runtime("import_legacy_tasks", "import_legacy_tasks_async")?.block_on(
        import_legacy_tasks_async(sqlite_path, mysql_url, dry_run, resume_active),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompts_come_out_of_strings_or_prompt_objects() {
        assert_eq!(
            prompts_of(Some(&serde_json::json!(["a", " ", {"text": "b"}]))),
            vec!["a".to_string(), "b".to_string()]
        );
        assert_eq!(
            prompts_of(Some(&serde_json::json!("solo"))),
            vec!["solo".to_string()]
        );
        assert!(prompts_of(None).is_empty());
        assert!(prompts_of(Some(&serde_json::json!([{"x": 1}]))).is_empty());
    }
}
