//! Session tasks (C-06, H-14): the prompts a session sends itself.
//!
//! The columns are the old hub's (`hub/src/store/sessionTasks.ts`), so its
//! tasks come over as they were. A task belongs to one session and prompts it
//! on a schedule: `repeat` every `interval_ms`, or `queue`, one prompt after
//! another with `interval_ms` between them. A run is one prompt: `sent` when
//! the hub handed it to the session's queue, then `taken` when the agent ran
//! it, `cancelled` when it was taken back, or `skipped` when its slot passed
//! while an earlier prompt of the task was still waiting.
//!
//! Every change of a task's schedule is a compare-and-set on the row, so two
//! ticks (or a tick and a person pausing the task) never both act on the same
//! prompt.

use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::{Result, Store};

/// Shortest and longest interval a task may have (the old hub's bounds).
pub const MIN_INTERVAL_MS: i64 = 60_000;
pub const MAX_INTERVAL_MS: i64 = 30 * 86_400_000;
/// At most this many active tasks on one session.
pub const MAX_ACTIVE_PER_SESSION: i64 = 20;
/// A queue task carries at most this many prompts.
pub const MAX_QUEUE_ITEMS: usize = 50;
/// One prompt of a task is at most this long.
pub const MAX_ITEM_CHARS: usize = 100_000;
/// Run rows kept per session, and for how long.
pub const RUN_RETENTION_ROWS: i64 = 500;
pub const RUN_RETENTION_MS: i64 = 30 * 86_400_000;
/// The first characters of a prompt a run row keeps.
pub const RUN_PREVIEW_CHARS: usize = 120;

pub const KIND_REPEAT: &str = "repeat";
pub const KIND_QUEUE: &str = "queue";
pub const STATE_ACTIVE: &str = "active";
pub const STATE_PAUSED: &str = "paused";

const TASK_COLUMNS: &str = "id, namespace, session_id, kind, state, items_json, interval_ms, max_runs, \
     run_count, next_run_at, start_at, pending_local_id, pending_session_id, pending_since, \
     last_run_at, last_consumed_at, last_error, waiting_reason, deadline_at, client_local_id, created_at, updated_at";

/// One row of `session_tasks`.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionTaskRow {
    pub id: String,
    pub namespace: String,
    pub session_id: String,
    pub kind: String,
    pub state: String,
    /// The prompts, in the order a `queue` task sends them; a `repeat` task
    /// has one.
    pub items: Vec<String>,
    pub interval_ms: Option<i64>,
    pub max_runs: Option<i64>,
    pub run_count: i64,
    pub next_run_at: Option<i64>,
    pub start_at: Option<i64>,
    /// The prompt the task last sent and the session has not settled yet.
    pub pending_local_id: Option<String>,
    pub pending_session_id: Option<String>,
    pub pending_since: Option<i64>,
    pub last_run_at: Option<i64>,
    pub last_consumed_at: Option<i64>,
    pub last_error: Option<String>,
    pub waiting_reason: Option<String>,
    pub deadline_at: Option<i64>,
    /// The client id a scheduled send was made under (`None` for a loop
    /// task): what a page asks the hub by before it would make it again.
    pub client_local_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl SessionTaskRow {
    /// The prompt run number `n` sends (1-based): a `repeat` task always its
    /// one; a `queue` task its `n`-th, or `None` when there is no such prompt.
    pub fn item_for_run(&self, run_number: i64) -> Option<&str> {
        match self.kind.as_str() {
            KIND_REPEAT => self.items.first().map(String::as_str),
            _ => self
                .items
                .get(usize::try_from(run_number - 1).ok()?)
                .map(String::as_str),
        }
    }

    /// Whether the task has sent all the prompts it was meant to.
    pub fn exhausted(&self) -> bool {
        match self.kind.as_str() {
            KIND_REPEAT => self.max_runs.is_some_and(|max| self.run_count >= max),
            _ => self.run_count >= self.items.len() as i64,
        }
    }

    /// The message id of run `run_number` — the old hub's, so a prompt the old
    /// hub sent is never mistaken for a new one.
    pub fn local_id_for_run(&self, run_number: i64) -> String {
        format!("berry-task:{}:{}", self.id, run_number)
    }
}

/// One row of `session_task_runs`.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionTaskRunRow {
    pub id: String,
    pub session_id: String,
    pub task_id: String,
    pub task_kind: String,
    /// 1-based when a prompt was sent for this run; `None` when nothing was.
    pub run_number: Option<i64>,
    pub local_id: Option<String>,
    pub outcome: String,
    pub scheduled_for: Option<i64>,
    pub recorded_at: i64,
    pub taken_at: Option<i64>,
    pub detail: Option<String>,
    pub preview: Option<String>,
}

/// What a task's active prompts amount to on a session, for its row in the
/// session list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionTaskSummary {
    pub session_id: String,
    pub active_count: i64,
    /// The earliest `next_run_at` among the session's active tasks that have
    /// one.
    pub next_run_at: Option<i64>,
}

/// A new task, before it is stored.
#[derive(Debug, Clone)]
pub struct NewSessionTask {
    pub id: String,
    pub namespace: String,
    pub session_id: String,
    pub kind: String,
    pub items: Vec<String>,
    pub interval_ms: i64,
    pub max_runs: Option<i64>,
    pub start_at: Option<i64>,
    pub next_run_at: Option<i64>,
    /// The client id a scheduled send was made under; `None` for a loop task.
    pub client_local_id: Option<String>,
    pub created_at: i64,
}

/// A new run row.
#[derive(Debug, Clone)]
pub struct NewSessionTaskRun {
    pub id: String,
    pub session_id: String,
    pub task_id: String,
    pub task_kind: String,
    pub run_number: Option<i64>,
    pub local_id: Option<String>,
    pub outcome: &'static str,
    pub scheduled_for: Option<i64>,
    pub recorded_at: i64,
    pub detail: Option<String>,
    pub preview: Option<String>,
}

/// The first characters of a prompt, as a run row keeps them.
pub fn run_preview(text: &str) -> String {
    text.chars().take(RUN_PREVIEW_CHARS).collect()
}

fn row_to_task(row: &MySqlRow) -> Result<SessionTaskRow> {
    let raw: Option<String> = row.try_get("items_json")?;
    let items: Vec<String> = raw
        .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
        .unwrap_or_default();
    Ok(SessionTaskRow {
        id: row.try_get("id")?,
        namespace: row.try_get("namespace")?,
        session_id: row.try_get("session_id")?,
        kind: row.try_get("kind")?,
        state: row.try_get("state")?,
        items,
        interval_ms: row.try_get("interval_ms")?,
        max_runs: row.try_get("max_runs")?,
        run_count: row.try_get("run_count")?,
        next_run_at: row.try_get("next_run_at")?,
        start_at: row.try_get("start_at")?,
        pending_local_id: row.try_get("pending_local_id")?,
        pending_session_id: row.try_get("pending_session_id")?,
        pending_since: row.try_get("pending_since")?,
        last_run_at: row.try_get("last_run_at")?,
        last_consumed_at: row.try_get("last_consumed_at")?,
        last_error: row.try_get("last_error")?,
        waiting_reason: row.try_get("waiting_reason")?,
        deadline_at: row.try_get("deadline_at")?,
        client_local_id: row.try_get("client_local_id")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

const RUN_COLUMNS: &str = "id, session_id, task_id, task_kind, run_number, local_id, outcome, \
     scheduled_for, recorded_at, taken_at, detail, preview";

fn row_to_run(row: &MySqlRow) -> Result<SessionTaskRunRow> {
    Ok(SessionTaskRunRow {
        id: row.try_get("id")?,
        session_id: row.try_get("session_id")?,
        task_id: row.try_get("task_id")?,
        task_kind: row.try_get("task_kind")?,
        run_number: row.try_get("run_number")?,
        local_id: row.try_get("local_id")?,
        outcome: row.try_get("outcome")?,
        scheduled_for: row.try_get("scheduled_for")?,
        recorded_at: row.try_get("recorded_at")?,
        taken_at: row.try_get("taken_at")?,
        detail: row.try_get("detail")?,
        preview: row.try_get("preview")?,
    })
}

impl Store {
    /// Store a new task.
    pub async fn insert_session_task(&self, task: &NewSessionTask) -> Result<()> {
        sqlx::query(
            "INSERT INTO session_tasks \
             (id, namespace, session_id, kind, state, items_json, interval_ms, max_runs, run_count, \
              next_run_at, start_at, client_local_id, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)",
        )
        .bind(&task.id)
        .bind(&task.namespace)
        .bind(&task.session_id)
        .bind(&task.kind)
        .bind(STATE_ACTIVE)
        .bind(serde_json::to_string(&task.items).unwrap_or_else(|_| "[]".into()))
        .bind(task.interval_ms)
        .bind(task.max_runs)
        .bind(task.next_run_at)
        .bind(task.start_at)
        .bind(task.client_local_id.as_deref())
        .bind(task.created_at)
        .bind(task.created_at)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// A task by id.
    pub async fn get_session_task(&self, id: &str) -> Result<Option<SessionTaskRow>> {
        let sql = format!("SELECT {TASK_COLUMNS} FROM session_tasks WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_task).transpose()
    }

    /// A session's tasks, oldest first.
    pub async fn list_session_tasks(&self, session_id: &str) -> Result<Vec<SessionTaskRow>> {
        let sql = format!(
            "SELECT {TASK_COLUMNS} FROM session_tasks WHERE session_id = ? ORDER BY created_at, id"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_task).collect()
    }

    /// Every task of a namespace, oldest first (the terminal's `task list`).
    pub async fn list_namespace_session_tasks(
        &self,
        namespace: Option<&str>,
    ) -> Result<Vec<SessionTaskRow>> {
        let rows = match namespace {
            Some(namespace) => {
                let sql = format!(
                    "SELECT {TASK_COLUMNS} FROM session_tasks WHERE namespace = ? \
                     ORDER BY created_at, id"
                );
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(namespace)
                    .fetch_all(&self.pool)
                    .await?
            }
            None => {
                let sql =
                    format!("SELECT {TASK_COLUMNS} FROM session_tasks ORDER BY created_at, id");
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .fetch_all(&self.pool)
                    .await?
            }
        };
        rows.iter().map(row_to_task).collect()
    }

    /// How many active tasks a session has.
    pub async fn count_active_session_tasks(&self, session_id: &str) -> Result<i64> {
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM session_tasks WHERE session_id = ? AND state = 'active'",
        )
        .bind(session_id)
        .fetch_one(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// The tasks a tick has to look at (`now` in ms): those with a prompt of
    /// their own still unsettled, and the active ones that are due — earliest
    /// first, those with nothing scheduled last.
    pub async fn list_runnable_session_tasks(&self, now: i64) -> Result<Vec<SessionTaskRow>> {
        let sql = format!(
            "SELECT {TASK_COLUMNS} FROM session_tasks \
             WHERE pending_local_id IS NOT NULL OR (state = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?) \
             ORDER BY next_run_at IS NULL, next_run_at, created_at, id"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(now)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_task).collect()
    }

    /// Pause or resume a task. Pausing forgets its schedule and whatever
    /// held it; resuming takes the schedule the caller worked out.
    pub async fn set_session_task_state(
        &self,
        id: &str,
        state: &str,
        next_run_at: Option<i64>,
        now: i64,
    ) -> Result<bool> {
        let paused = state == STATE_PAUSED;
        let res = sqlx::query(
            "UPDATE session_tasks SET state = ?, next_run_at = ?, \
             last_error = CASE WHEN ? THEN NULL ELSE last_error END, \
             waiting_reason = CASE WHEN ? THEN NULL ELSE waiting_reason END, \
             deadline_at = CASE WHEN ? THEN NULL ELSE deadline_at END, \
             updated_at = ? WHERE id = ?",
        )
        .bind(state)
        .bind(next_run_at)
        .bind(paused)
        .bind(paused)
        .bind(paused)
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Edit a task's prompts, interval or run limit. An active task that has
    /// run, has nothing waiting and is not being paused starts its interval
    /// anew from now.
    pub async fn update_session_task(
        &self,
        id: &str,
        items: Option<&[String]>,
        interval_ms: Option<i64>,
        // `Some(None)` lifts the limit.
        max_runs: Option<Option<i64>>,
        reanchored_next: Option<Option<i64>>,
        now: i64,
    ) -> Result<()> {
        let items_json =
            items.map(|items| serde_json::to_string(items).unwrap_or_else(|_| "[]".into()));
        let res = sqlx::query(
            "UPDATE session_tasks SET \
             items_json = COALESCE(?, items_json), \
             interval_ms = COALESCE(?, interval_ms), \
             max_runs = CASE WHEN ? THEN ? ELSE max_runs END, \
             next_run_at = CASE WHEN ? THEN ? ELSE next_run_at END, \
             updated_at = ? WHERE id = ?",
        )
        .bind(items_json)
        .bind(interval_ms)
        .bind(max_runs.is_some())
        .bind(max_runs.flatten())
        .bind(reanchored_next.is_some())
        .bind(reanchored_next.flatten())
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        let _ = res;
        Ok(())
    }

    /// Make a task due now (`run now`).
    pub async fn set_session_task_next_run(
        &self,
        id: &str,
        next_run_at: i64,
        now: i64,
    ) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE session_tasks SET next_run_at = ?, state = 'active', updated_at = ? WHERE id = ?",
        )
        .bind(next_run_at)
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Record that run `run_number` of the task was handed to the session.
    /// Only when the task still has no prompt waiting (or exactly
    /// `expected_pending`), so two deliveries of one slot count once. The
    /// count becomes `run_number` outright: a run number the session's
    /// history already holds (one the old hub sent, brought over by the
    /// import) is skipped, and the count follows. Returns whether it did.
    #[allow(clippy::too_many_arguments)]
    pub async fn mark_session_task_sent(
        &self,
        id: &str,
        expected_pending: Option<&str>,
        run_number: i64,
        local_id: &str,
        pending_session_id: &str,
        next_run_at: Option<i64>,
        now: i64,
    ) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE session_tasks SET run_count = ?, pending_local_id = ?, \
             pending_session_id = ?, pending_since = ?, last_run_at = ?, next_run_at = ?, \
             last_error = NULL, waiting_reason = NULL, deadline_at = NULL, updated_at = ? \
             WHERE id = ? AND pending_local_id <=> ?",
        )
        .bind(run_number)
        .bind(local_id)
        .bind(pending_session_id)
        .bind(now)
        .bind(now)
        .bind(next_run_at)
        .bind(now)
        .bind(id)
        .bind(expected_pending)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Whether a message with an id of its own holds this local id on the
    /// session: a prompt the old hub sent under it after the snapshot its task
    /// came from, brought over by the import. The task's own prompt under it
    /// (sent, then taken back uncounted) is not in the way — sending under
    /// that id writes over it, as it always did.
    pub async fn message_local_id_held_by_another(
        &self,
        session_id: &str,
        local_id: &str,
    ) -> Result<bool> {
        let found: Option<i64> = sqlx::query_scalar(
            "SELECT 1 FROM messages WHERE session_id = ? AND local_id = ? AND id <> ? LIMIT 1",
        )
        .bind(session_id)
        .bind(local_id)
        .bind(local_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(found.is_some())
    }

    /// Active tasks with neither a schedule nor a prompt out — left so by a
    /// step that was cut short. They are due now.
    pub async fn list_unscheduled_session_tasks(&self) -> Result<Vec<SessionTaskRow>> {
        let sql = format!(
            "SELECT {TASK_COLUMNS} FROM session_tasks \
             WHERE state = 'active' AND next_run_at IS NULL AND pending_local_id IS NULL \
             ORDER BY created_at, id"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_task).collect()
    }

    /// The task's prompt was taken by the agent: its wait is over and the
    /// schedule moves on.
    pub async fn settle_session_task_prompt(
        &self,
        id: &str,
        pending_local_id: &str,
        last_consumed_at: Option<i64>,
        next_run_at: Option<i64>,
        now: i64,
    ) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE session_tasks SET pending_local_id = NULL, pending_session_id = NULL, \
             pending_since = NULL, last_consumed_at = COALESCE(?, last_consumed_at), \
             next_run_at = ?, waiting_reason = NULL, deadline_at = NULL, updated_at = ? \
             WHERE id = ? AND pending_local_id = ?",
        )
        .bind(last_consumed_at)
        .bind(next_run_at)
        .bind(now)
        .bind(id)
        .bind(pending_local_id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Take the task's prompt back uncounted, so a resume sends it again.
    pub async fn unsent_session_task_prompt(
        &self,
        id: &str,
        pending_local_id: &str,
        next_run_at: Option<i64>,
        now: i64,
    ) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE session_tasks SET run_count = GREATEST(run_count - 1, 0), \
             pending_local_id = NULL, pending_session_id = NULL, pending_since = NULL, \
             next_run_at = ?, waiting_reason = NULL, deadline_at = NULL, updated_at = ? \
             WHERE id = ? AND pending_local_id = ?",
        )
        .bind(next_run_at)
        .bind(now)
        .bind(id)
        .bind(pending_local_id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// The task waits, with a reason a person can see and a deadline.
    pub async fn set_session_task_waiting(
        &self,
        id: &str,
        error: &str,
        waiting_reason: Option<&str>,
        deadline_at: Option<i64>,
        now: i64,
    ) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE session_tasks SET last_error = ?, waiting_reason = ?, deadline_at = ?, \
             updated_at = ? WHERE id = ?",
        )
        .bind(error)
        .bind(waiting_reason)
        .bind(deadline_at)
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Pause a task because only a person can clear what stops it, and say
    /// what that is.
    pub async fn pause_session_task_with_error(
        &self,
        id: &str,
        error: &str,
        now: i64,
    ) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE session_tasks SET state = 'paused', next_run_at = NULL, last_error = ?, \
             waiting_reason = NULL, deadline_at = NULL, updated_at = ? WHERE id = ?",
        )
        .bind(error)
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// A repeat slot passed while the task's earlier prompt was still
    /// waiting: move to the next slot. Only when the schedule still says the
    /// slot that passed (the person may have changed it meanwhile).
    pub async fn skip_session_task_slot(
        &self,
        id: &str,
        previous_next: i64,
        next_run_at: i64,
        now: i64,
    ) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE session_tasks SET next_run_at = ?, updated_at = ? WHERE id = ? AND next_run_at = ?",
        )
        .bind(next_run_at)
        .bind(now)
        .bind(id)
        .bind(previous_next)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Delete a task. Its runs stay.
    pub async fn delete_session_task(&self, id: &str) -> Result<bool> {
        let res = sqlx::query("DELETE FROM session_tasks WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Store a run row.
    pub async fn insert_session_task_run(&self, run: &NewSessionTaskRun) -> Result<()> {
        sqlx::query(
            "INSERT INTO session_task_runs \
             (id, session_id, task_id, task_kind, run_number, local_id, outcome, scheduled_for, \
              recorded_at, detail, preview) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE id = id",
        )
        .bind(&run.id)
        .bind(&run.session_id)
        .bind(&run.task_id)
        .bind(&run.task_kind)
        .bind(run.run_number)
        .bind(&run.local_id)
        .bind(run.outcome)
        .bind(run.scheduled_for)
        .bind(run.recorded_at)
        .bind(&run.detail)
        .bind(&run.preview)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// How a run ended, and when the agent took it.
    pub async fn set_session_task_run_outcome(
        &self,
        run_id: &str,
        outcome: &str,
        taken_at: Option<i64>,
        detail: Option<&str>,
    ) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE session_task_runs SET outcome = ?, taken_at = ?, detail = ? WHERE id = ?",
        )
        .bind(outcome)
        .bind(taken_at)
        .bind(detail)
        .bind(run_id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// The newest run row of one prompt a task sent.
    pub async fn latest_session_task_run(
        &self,
        task_id: &str,
        local_id: &str,
    ) -> Result<Option<SessionTaskRunRow>> {
        let sql = format!(
            "SELECT {RUN_COLUMNS} FROM session_task_runs \
             WHERE task_id = ? AND local_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 1"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(task_id)
            .bind(local_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_run).transpose()
    }

    /// A session's runs, newest first.
    pub async fn list_session_task_runs(
        &self,
        session_id: &str,
        limit: i64,
    ) -> Result<Vec<SessionTaskRunRow>> {
        let sql = format!(
            "SELECT {RUN_COLUMNS} FROM session_task_runs WHERE session_id = ? \
             ORDER BY recorded_at DESC, id DESC LIMIT ?"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .bind(limit.max(1))
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_run).collect()
    }

    /// Drop old run rows: past `rows` per session and older than `now -
    /// RUN_RETENTION_MS`. Returns how many went.
    pub async fn prune_session_task_runs(&self, rows: i64, now: i64) -> Result<u64> {
        let cutoff = now - RUN_RETENTION_MS;
        let mut deleted = 0u64;
        deleted += sqlx::query("DELETE FROM session_task_runs WHERE recorded_at < ?")
            .bind(cutoff)
            .execute(&self.pool)
            .await?
            .rows_affected();
        let over: Vec<(String, i64)> = sqlx::query(
            "SELECT session_id, COUNT(*) AS n FROM session_task_runs GROUP BY session_id HAVING n > ?",
        )
        .bind(rows)
        .fetch_all(&self.pool)
        .await?
        .iter()
        .map(|row| (row.try_get(0).unwrap_or_default(), row.try_get(1).unwrap_or_default()))
        .collect();
        for (session_id, _) in over {
            let sql = "DELETE FROM session_task_runs WHERE session_id = ? AND id NOT IN \
                       (SELECT id FROM (SELECT id FROM session_task_runs WHERE session_id = ? \
                                        ORDER BY recorded_at DESC, id DESC LIMIT ?) AS kept)";
            deleted += sqlx::query(sql)
                .bind(&session_id)
                .bind(&session_id)
                .bind(rows)
                .execute(&self.pool)
                .await?
                .rows_affected();
        }
        Ok(deleted)
    }

    /// What each session's active tasks amount to, for the session list.
    pub async fn session_task_summaries(&self) -> Result<Vec<SessionTaskSummary>> {
        let rows = sqlx::query(
            "SELECT session_id, COUNT(*) AS active_count, \
             MIN(CASE WHEN next_run_at IS NULL THEN NULL ELSE next_run_at END) AS next_run_at \
             FROM session_tasks WHERE state = 'active' AND client_local_id IS NULL GROUP BY session_id",
        )
        .fetch_all(&self.pool)
        .await?;
        rows.iter()
            .map(|row| {
                Ok(SessionTaskSummary {
                    session_id: row.try_get("session_id")?,
                    active_count: row.try_get("active_count")?,
                    next_run_at: row.try_get("next_run_at")?,
                })
            })
            .collect()
    }

    /// How many projected messages a session has after `seq` — whether
    /// anything was said after a prompt.
    pub async fn count_messages_after_seq(&self, session_id: &str, seq: i64) -> Result<i64> {
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM messages WHERE session_id = ? AND seq > ?",
        )
        .bind(session_id)
        .bind(seq)
        .fetch_one(&self.pool)
        .await
        .map_err(Into::into)
    }
}
