//! `session_state` persistence: load/save helpers used by event append, fork,
//! rewind and the snapshot endpoint.

use serde::Serialize;
use serde::de::DeserializeOwned;
use sqlx::Row;
use sqlx::Transaction;
use sqlx::mysql::{MySql, MySqlRow};

use crate::models::{SessionRow, SessionStateRow};
use crate::projection::SessionStateProjection;
use crate::store::now_ms;
use crate::{Result, Store, StoreError};

const STATE_COLUMNS: &str = "`goal`, `plan`, `background`, `subagents`, `usage`, `pending_permissions`, \
    `workflows`, `questions`, `goal_commands`, `errors`, `notices`, `compactions`, `prompts`, `waiting`, \
    `mode`, `turns`, `active_turn`, `usage_round_summaries`, `rate_limit`, `state`, `tools`, `images`, `diffs`";

fn parse_opt<T: DeserializeOwned>(row: &MySqlRow, name: &str) -> Result<Option<T>> {
    let raw: Option<String> = row.try_get(name)?;
    match raw {
        Some(raw) if !raw.is_empty() => Ok(Some(serde_json::from_str::<T>(&raw)?)),
        _ => Ok(None),
    }
}

fn parse_vec<T: DeserializeOwned>(row: &MySqlRow, name: &str) -> Result<Vec<T>> {
    Ok(parse_opt::<Vec<T>>(row, name)?.unwrap_or_default())
}

fn row_to_projection(row: &MySqlRow) -> Result<SessionStateProjection> {
    Ok(SessionStateProjection {
        state: parse_opt::<String>(row, "state")?,
        mode: parse_opt(row, "mode")?,
        goal: parse_opt(row, "goal")?,
        goal_commands: parse_vec(row, "goal_commands")?,
        plan: parse_opt(row, "plan")?,
        workflows: parse_vec(row, "workflows")?,
        background: parse_vec(row, "background")?,
        subagents: parse_vec(row, "subagents")?,
        pending_permissions: parse_vec(row, "pending_permissions")?,
        questions: parse_vec(row, "questions")?,
        usage: parse_opt(row, "usage")?,
        usage_round_summaries: parse_vec(row, "usage_round_summaries")?,
        rate_limit: parse_opt(row, "rate_limit")?,
        active_turn: parse_opt(row, "active_turn")?,
        turns: parse_vec(row, "turns")?,
        errors: parse_vec(row, "errors")?,
        notices: parse_vec(row, "notices")?,
        compactions: parse_vec(row, "compactions")?,
        prompts: parse_vec(row, "prompts")?,
        waiting: parse_opt(row, "waiting")?,
        tools: parse_vec(row, "tools")?,
        images: parse_vec(row, "images")?,
        diffs: parse_vec(row, "diffs")?,
    })
}

fn opt_json<T: Serialize>(value: &Option<T>) -> Result<Option<String>> {
    match value {
        Some(v) => Ok(Some(serde_json::to_string(v)?)),
        None => Ok(None),
    }
}

fn vec_json<T: Serialize>(items: &[T]) -> Result<Option<String>> {
    if items.is_empty() {
        Ok(None)
    } else {
        Ok(Some(serde_json::to_string(items)?))
    }
}

/// Load a session's projection inside a transaction, locking the state row.
pub(crate) async fn load_projection_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
) -> Result<Option<SessionStateProjection>> {
    let sql = format!("SELECT {STATE_COLUMNS} FROM session_state WHERE session_id = ? FOR UPDATE");
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(session_id)
        .fetch_optional(&mut **tx)
        .await?;
    match row {
        Some(row) => Ok(Some(row_to_projection(&row)?)),
        None => Ok(None),
    }
}

/// Upsert a session's projection inside a transaction.
pub(crate) async fn save_projection_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
    projection: &SessionStateProjection,
    updated_at: i64,
) -> Result<()> {
    let goal = opt_json(&projection.goal)?;
    let plan = opt_json(&projection.plan)?;
    let background = vec_json(&projection.background)?;
    let subagents = vec_json(&projection.subagents)?;
    let usage = opt_json(&projection.usage)?;
    let pending_permissions = vec_json(&projection.pending_permissions)?;
    let workflows = vec_json(&projection.workflows)?;
    let questions = vec_json(&projection.questions)?;
    let goal_commands = vec_json(&projection.goal_commands)?;
    let errors = vec_json(&projection.errors)?;
    let notices = vec_json(&projection.notices)?;
    let compactions = vec_json(&projection.compactions)?;
    let prompts = vec_json(&projection.prompts)?;
    let waiting = opt_json(&projection.waiting)?;
    let mode = opt_json(&projection.mode)?;
    let turns = vec_json(&projection.turns)?;
    let active_turn = opt_json(&projection.active_turn)?;
    let usage_round_summaries = vec_json(&projection.usage_round_summaries)?;
    let rate_limit = opt_json(&projection.rate_limit)?;
    let state = opt_json(&projection.state)?;
    let tools = vec_json(&projection.tools)?;
    let images = vec_json(&projection.images)?;
    let diffs = vec_json(&projection.diffs)?;

    sqlx::query(
        "INSERT INTO session_state \
         (`session_id`, `goal`, `plan`, `background`, `subagents`, `usage`, `pending_permissions`, \
          `workflows`, `questions`, `goal_commands`, `errors`, `notices`, `compactions`, `prompts`, `waiting`, \
          `mode`, `turns`, `active_turn`, `usage_round_summaries`, `rate_limit`, `state`, `tools`, `images`, `diffs`, `updated_at`) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON DUPLICATE KEY UPDATE \
          `goal` = VALUES(`goal`), `plan` = VALUES(`plan`), `background` = VALUES(`background`), \
          `subagents` = VALUES(`subagents`), `usage` = VALUES(`usage`), \
          `pending_permissions` = VALUES(`pending_permissions`), \
          `workflows` = VALUES(`workflows`), `questions` = VALUES(`questions`), \
          `goal_commands` = VALUES(`goal_commands`), `errors` = VALUES(`errors`), \
          `notices` = VALUES(`notices`), `compactions` = VALUES(`compactions`), `prompts` = VALUES(`prompts`), \
          `waiting` = VALUES(`waiting`), `mode` = VALUES(`mode`), `turns` = VALUES(`turns`), \
          `active_turn` = VALUES(`active_turn`), `usage_round_summaries` = VALUES(`usage_round_summaries`), \
          `rate_limit` = VALUES(`rate_limit`), `state` = VALUES(`state`), `tools` = VALUES(`tools`), \
          `images` = VALUES(`images`), `diffs` = VALUES(`diffs`), `updated_at` = VALUES(`updated_at`)",
    )
    .bind(session_id)
    .bind(goal)
    .bind(plan)
    .bind(background)
    .bind(subagents)
    .bind(usage)
    .bind(pending_permissions)
    .bind(workflows)
    .bind(questions)
    .bind(goal_commands)
    .bind(errors)
    .bind(notices)
    .bind(compactions)
    .bind(prompts)
    .bind(waiting)
    .bind(mode)
    .bind(turns)
    .bind(active_turn)
    .bind(usage_round_summaries)
    .bind(rate_limit)
    .bind(state)
    .bind(tools)
    .bind(images)
    .bind(diffs)
    .bind(updated_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Delete a session's projection row (used by rewind: the new epoch starts
/// empty).
pub(crate) async fn delete_projection_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
) -> Result<()> {
    sqlx::query("DELETE FROM session_state WHERE session_id = ?")
        .bind(session_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Project an event into the persisted row inside the append transaction.
/// Loads the current row (or starts empty), folds the event, and upserts.
pub(crate) async fn project_event_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
    event: &berry_protocol::BerryEvent,
    session_permission_mode: Option<&str>,
    session_interaction_mode: Option<&str>,
    now: i64,
) -> Result<()> {
    // Timeline-only events (a thinking delta, a settled message, a title
    // change, ...) do not change the projection; loading and rewriting the
    // whole state row for each of them is pure overhead on the hot path.
    if !crate::projection::projection_affected(&event.payload) {
        return Ok(());
    }
    let mut projection = load_projection_in_tx(tx, session_id)
        .await?
        .unwrap_or_default();
    // Seed the mode block from the session columns when absent.
    let mode = projection.mode.get_or_insert_default();
    if mode.permission_mode.is_none() {
        mode.permission_mode = session_permission_mode.map(str::to_string);
    }
    if mode.interaction_mode.is_none() {
        mode.interaction_mode = session_interaction_mode.map(str::to_string);
    }
    projection.apply(event);
    save_projection_in_tx(tx, session_id, &projection, now).await
}

impl Store {
    /// Read a session's persisted projection (`None` before its first event).
    pub async fn get_session_state(
        &self,
        session_id: &str,
    ) -> Result<Option<SessionStateProjection>> {
        let sql = format!("SELECT {STATE_COLUMNS} FROM session_state WHERE session_id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_projection(&row)?)),
            None => Ok(None),
        }
    }

    /// Full persisted row (session id + projection + updatedAt).
    pub async fn get_session_state_row(&self, session_id: &str) -> Result<Option<SessionStateRow>> {
        let sql = format!(
            "SELECT `session_id`, {STATE_COLUMNS}, `updated_at` FROM session_state WHERE session_id = ?"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(SessionStateRow {
                session_id: row.try_get("session_id")?,
                projection: row_to_projection(&row)?,
                updated_at: row.try_get("updated_at")?,
            })),
            None => Ok(None),
        }
    }

    /// Recompute a session's projection from its current-epoch event log and
    /// persist it. Used by fork (via the in-transaction variant) and as a
    /// repair/test helper.
    pub async fn rebuild_session_state(&self, session_id: &str) -> Result<SessionStateProjection> {
        let mut tx = self.pool.begin().await?;
        let session = sqlx::query(
            "SELECT epoch, permission_mode, interaction_mode FROM sessions WHERE id = ?",
        )
        .bind(session_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(session) = session else {
            return Err(StoreError::SessionNotFound(session_id.to_string()));
        };
        let epoch: i64 = session.try_get("epoch")?;
        let permission_mode: Option<String> = session.try_get("permission_mode")?;
        let interaction_mode: Option<String> = session.try_get("interaction_mode")?;

        let rows = sqlx::query(
            "SELECT event_id, session_id, turn_id, epoch, seq, `timestamp`, source_seq, ingested_at, \
             source_json, channel, origin, parent_event_id, correlation_id, payload \
             FROM session_events WHERE session_id = ? AND epoch = ? ORDER BY seq ASC",
        )
        .bind(session_id)
        .bind(epoch)
        .fetch_all(&mut *tx)
        .await?;
        let mut projection = SessionStateProjection::default();
        let mode = projection.mode.get_or_insert_default();
        mode.permission_mode = permission_mode;
        mode.interaction_mode = interaction_mode;
        for row in &rows {
            let event = crate::events::row_to_event(row)?;
            projection.apply(&event);
        }
        let now = now_ms();
        save_projection_in_tx(&mut tx, session_id, &projection, now).await?;
        tx.commit().await?;
        Ok(projection)
    }

    /// Update a session's `permission_mode` / `interaction_mode` columns.
    /// `None` leaves the corresponding column unchanged. Also mirrors the
    /// values into the persisted projection's `mode` block when a state row
    /// exists.
    pub async fn set_session_modes(
        &self,
        id: &str,
        permission_mode: Option<&str>,
        interaction_mode: Option<&str>,
    ) -> Result<SessionRow> {
        let mut tx = self.pool.begin().await?;
        let session = sqlx::query(
            "SELECT id, permission_mode, interaction_mode FROM sessions WHERE id = ? FOR UPDATE",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(session) = session else {
            return Err(StoreError::SessionNotFound(id.to_string()));
        };
        let existing_permission: Option<String> = session.try_get("permission_mode")?;
        let existing_interaction: Option<String> = session.try_get("interaction_mode")?;
        let new_permission = permission_mode
            .map(str::to_string)
            .or(existing_permission.clone());
        let new_interaction = interaction_mode
            .map(str::to_string)
            .or(existing_interaction.clone());
        let now = now_ms();
        sqlx::query(
            "UPDATE sessions SET permission_mode = ?, interaction_mode = ?, updated_at = ? WHERE id = ?",
        )
        .bind(&new_permission)
        .bind(&new_interaction)
        .bind(now)
        .bind(id)
        .execute(&mut *tx)
        .await?;

        if let Some(mut projection) = load_projection_in_tx(&mut tx, id).await? {
            let mode = projection.mode.get_or_insert_default();
            mode.permission_mode = new_permission.clone();
            mode.interaction_mode = new_interaction.clone();
            save_projection_in_tx(&mut tx, id, &projection, now).await?;
        }
        tx.commit().await?;

        self.get_session(id)
            .await?
            .ok_or_else(|| StoreError::SessionNotFound(id.to_string()))
    }
}
