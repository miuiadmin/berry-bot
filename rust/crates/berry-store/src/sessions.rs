//! Session repository.

use berry_protocol::native_session_metadata_key;
use serde_json::Value;
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::models::{
    NewSession, SessionActiveTurnRow, SessionArchiveFilter, SessionListFilter, SessionRow,
};
use crate::store::{gen_id, now_ms};
use crate::{Result, Store, StoreError};

/// The reasoning effort a metadata bag says, either key name its agent
/// flavor's picker writes.
pub(crate) fn effort_from_metadata(metadata: Option<&Value>) -> Option<String> {
    ["modelReasoningEffort", "effort"]
        .iter()
        .find_map(|key| metadata.and_then(|m| m.get(*key)).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// The agent's own session id a metadata bag holds for `agent`.
fn native_id_from_metadata(metadata: Option<&Value>, agent: Option<&str>) -> Option<String> {
    let key = native_session_metadata_key(agent.unwrap_or_default());
    metadata
        .and_then(|m| m.get(&key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn global_pinned_from_metadata(metadata: Option<&Value>) -> bool {
    metadata
        .and_then(|m| m.get("globalPinned"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

pub(crate) fn row_to_session(row: &MySqlRow) -> Result<SessionRow> {
    let metadata_raw: Option<String> = row.try_get("metadata")?;
    let metadata = match metadata_raw {
        Some(raw) if !raw.is_empty() => Some(serde_json::from_str::<Value>(&raw)?),
        _ => None,
    };
    let pinned_raw: i8 = row.try_get("pinned")?;
    let title_locked_raw: i8 = row.try_get("title_locked")?;
    let agent: Option<String> = row.try_get("agent")?;
    // The column, else — for a session brought from the old hub, whose
    // column was never filled — what its metadata says the owner chose.
    let permission_mode = permission_mode_of_row(row, agent.as_deref(), metadata.as_ref())?;
    // Product columns: the column first; an unfilled one reads the metadata
    // the old hub wrote (the migration backfills, this covers rows from an
    // older build written after it).
    let global_pinned_raw: i8 = row.try_get("global_pinned")?;
    let global_pinned = global_pinned_raw != 0 || global_pinned_from_metadata(metadata.as_ref());
    let reasoning_effort = row
        .try_get::<Option<String>, _>("reasoning_effort")?
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| effort_from_metadata(metadata.as_ref()));
    let column_native_id: Option<String> = row.try_get("native_session_id")?;
    let column_native_agent: Option<String> = row.try_get("native_session_agent")?;
    let native_session_id = match column_native_id {
        Some(id) if !id.trim().is_empty() && column_native_agent.as_deref() == agent.as_deref() => {
            Some(id)
        }
        _ => native_id_from_metadata(metadata.as_ref(), agent.as_deref()),
    };
    let native_session_agent = native_session_id
        .as_ref()
        .map(|_| column_native_agent.clone().or_else(|| agent.clone()))
        .unwrap_or(None);
    Ok(SessionRow {
        id: row.try_get("id")?,
        namespace: row.try_get("namespace")?,
        machine_id: row.try_get("machine_id")?,
        tag: row.try_get("tag")?,
        agent,
        model: row.try_get("model")?,
        cwd: row.try_get("cwd")?,
        status: row.try_get("status")?,
        title: row.try_get("title")?,
        title_locked: title_locked_raw != 0,
        pinned: pinned_raw != 0,
        pinned_at: row.try_get("pinned_at")?,
        permission_mode,
        interaction_mode: row.try_get("interaction_mode")?,
        global_pinned,
        reasoning_effort,
        native_session_id,
        native_session_agent,
        metadata,
        epoch: row.try_get("epoch")?,
        last_seq: row.try_get("last_seq")?,
        transcript_seq: row.try_get("transcript_seq")?,
        last_event_at: row.try_get("last_event_at")?,
        last_user_message_at: row.try_get("last_user_message_at")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

/// A session's flavor, as the hub names it: `metadata.flavor` when it says,
/// else its agent, else `"claude"`.
fn flavor_of(agent: Option<&str>, metadata: Option<&Value>) -> String {
    metadata
        .and_then(|meta| meta.get("flavor"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|flavor| !flavor.is_empty())
        .map(str::to_string)
        .or_else(|| {
            agent
                .map(str::trim)
                .filter(|flavor| !flavor.is_empty())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "claude".to_string())
}

/// What a session's metadata says of the permission mode its owner chose
/// for it — for a session being created, or one whose column is still empty:
/// the mode its creator named (`permissionMode`, as the old Web's spawn
/// does), else the old hub's own record of the choice
/// (`preferredPermissionMode`), else — created with the Yolo toggle on
/// (`yolo`) — the flavor's own name for working without asking. Only a mode
/// the flavor may be launched in is taken. `None` says nothing was said.
pub fn permission_mode_said_by(agent: Option<&str>, metadata: Option<&Value>) -> Option<String> {
    let object = metadata?.as_object()?;
    let flavor = flavor_of(agent, metadata);
    let allowed = |mode: &str| berry_protocol::permission_modes_for_flavor(&flavor).contains(&mode);
    let named = ["permissionMode", "preferredPermissionMode"]
        .iter()
        .filter_map(|key| object.get(*key))
        .find_map(Value::as_str)
        .map(str::trim)
        .filter(|mode| !mode.is_empty());
    if let Some(mode) = named.filter(|mode| allowed(mode)) {
        return Some(mode.to_string());
    }
    if object.get("yolo").and_then(Value::as_bool) == Some(true) {
        return berry_protocol::unrestricted_permission_mode(&flavor)
            .filter(|mode| allowed(mode))
            .map(str::to_string);
    }
    None
}

fn permission_mode_of_row(
    row: &sqlx::mysql::MySqlRow,
    agent: Option<&str>,
    metadata: Option<&Value>,
) -> Result<Option<String>> {
    let column: Option<String> = row.try_get("permission_mode")?;
    Ok(column
        .filter(|mode| !mode.is_empty())
        .or_else(|| permission_mode_said_by(agent, metadata)))
}

pub(crate) const SESSION_COLUMNS: &str = "id, namespace, machine_id, tag, agent, model, cwd, status, title, title_locked, pinned, pinned_at, permission_mode, interaction_mode, global_pinned, reasoning_effort, native_session_id, native_session_agent, metadata, epoch, last_seq, transcript_seq, last_event_at, last_user_message_at, created_at, updated_at";

impl Store {
    /// Get-or-create by id (or a generated id). Idempotent: an existing
    /// session is returned unchanged.
    pub async fn create_session(&self, new: NewSession) -> Result<SessionRow> {
        let id = new.id.unwrap_or_else(|| gen_id("sess"));
        let namespace = new.namespace.unwrap_or_else(|| "default".to_string());
        let now = now_ms();
        // The mode the session is created in is the column the whole stack
        // reads (the metadata alone says nothing to a launch plan).
        let permission_mode = permission_mode_said_by(new.agent.as_deref(), new.metadata.as_ref());
        // Product columns as the creating metadata says them (a session
        // brought from the old hub carries them in metadata only).
        let global_pinned = global_pinned_from_metadata(new.metadata.as_ref());
        let reasoning_effort = effort_from_metadata(new.metadata.as_ref());
        let native_session_id =
            native_id_from_metadata(new.metadata.as_ref(), new.agent.as_deref());
        let native_session_agent = native_session_id.as_ref().and_then(|_| new.agent.clone());
        let metadata_json = match new.metadata {
            Some(v) => Some(serde_json::to_string(&v)?),
            None => None,
        };
        sqlx::query(
            "INSERT INTO sessions (id, namespace, machine_id, tag, agent, model, cwd, status, metadata, epoch, last_seq, created_at, updated_at, permission_mode, global_pinned, reasoning_effort, native_session_id, native_session_agent) \
             VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, 0, 0, ?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE id = id",
        )
        .bind(&id)
        .bind(&namespace)
        .bind(&new.machine_id)
        .bind(&new.tag)
        .bind(&new.agent)
        .bind(&new.model)
        .bind(&new.cwd)
        .bind(&metadata_json)
        .bind(now)
        .bind(now)
        .bind(&permission_mode)
        .bind(if global_pinned { 1_i8 } else { 0_i8 })
        .bind(&reasoning_effort)
        .bind(&native_session_id)
        .bind(&native_session_agent)
        .execute(&self.pool)
        .await?;
        self.get_session(&id)
            .await?
            .ok_or_else(|| StoreError::SessionNotFound(id))
    }

    /// The sessions of a machine that are not archived, by the agent's own
    /// session id each runs on (the `native_session_id` column, owned by
    /// `agent`): what a listing of that agent's sessions on the machine marks
    /// as taken. Sessions without one are left out.
    pub async fn sessions_by_native_id(
        &self,
        machine_id: &str,
        agent: &str,
    ) -> Result<Vec<(String, String)>> {
        let rows = sqlx::query(
            "SELECT id, native_session_id AS native_id FROM sessions \
             WHERE machine_id = ? AND agent = ? AND status <> 'archived' \
               AND native_session_id IS NOT NULL AND native_session_id <> ''",
        )
        .bind(machine_id)
        .bind(agent)
        .fetch_all(self.pool())
        .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let id: String = row.try_get("id")?;
            let native: Option<String> = row.try_get("native_id")?;
            if let Some(native) = native.filter(|native| !native.is_empty()) {
                out.push((id, native));
            }
        }
        Ok(out)
    }

    /// The id and namespace of every session a machine runs, oldest id first.
    pub async fn session_ids_of_machine(&self, machine_id: &str) -> Result<Vec<(String, String)>> {
        let rows =
            sqlx::query("SELECT id, namespace FROM sessions WHERE machine_id = ? ORDER BY id")
                .bind(machine_id)
                .fetch_all(&self.pool)
                .await?;
        rows.iter()
            .map(|row| {
                Ok((
                    row.try_get("id")?,
                    row.try_get::<Option<String>, _>("namespace")?
                        .unwrap_or_else(|| "default".to_string()),
                ))
            })
            .collect()
    }
}

pub(crate) async fn get_session_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::MySql>,
    id: &str,
) -> Result<Option<SessionRow>> {
    let sql = format!("SELECT {SESSION_COLUMNS} FROM sessions WHERE id = ?");
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?;
    match row {
        Some(row) => Ok(Some(row_to_session(&row)?)),
        None => Ok(None),
    }
}

impl Store {
    pub async fn get_session(&self, id: &str) -> Result<Option<SessionRow>> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("sessions.get");
        let sql = format!("SELECT {SESSION_COLUMNS} FROM sessions WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_session(&row)?)),
            None => Ok(None),
        }
    }

    /// List sessions in `pinned DESC, updated_at DESC, id ASC` order.
    pub async fn list_sessions(
        &self,
        namespace: Option<&str>,
        limit: i64,
    ) -> Result<Vec<SessionRow>> {
        self.list_sessions_filtered(namespace, limit, SessionListFilter::default())
            .await
    }

    /// List sessions with an archive filter and optional pin filter. Pinned
    /// sessions sort first (`pinned DESC`), then newest `updated_at DESC`,
    /// then `id ASC` (stable tie-break).
    pub async fn list_sessions_filtered(
        &self,
        namespace: Option<&str>,
        limit: i64,
        filter: SessionListFilter,
    ) -> Result<Vec<SessionRow>> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("sessions.list");
        let limit = limit.clamp(1, 500);
        // The old Web's global pin (its project pin is the `pinned` column).
        // Both pin scopes sort first and count as pinned for the API filter,
        // so a global pin is never cut off by the row cap. Read as a column —
        // no JSON parsing in the list query.
        let mut conditions: Vec<String> = Vec::new();
        if namespace.is_some() {
            conditions.push("namespace = ?".to_string());
        }
        match filter.archived {
            SessionArchiveFilter::All => {}
            SessionArchiveFilter::ArchivedOnly => {
                conditions.push("status = 'archived'".to_string())
            }
            SessionArchiveFilter::ExcludeArchived => {
                conditions.push("status <> 'archived'".to_string())
            }
        }
        if let Some(pinned) = filter.pinned {
            conditions.push(if pinned {
                "(pinned = 1 OR global_pinned = 1)".to_string()
            } else {
                "(pinned = 0 AND global_pinned = 0)".to_string()
            });
        }
        let where_clause = if conditions.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", conditions.join(" AND "))
        };
        let sql = format!(
            "SELECT {SESSION_COLUMNS} FROM sessions{where_clause} \
             ORDER BY (pinned = 1 OR global_pinned = 1) DESC, updated_at DESC, id ASC LIMIT ?"
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
        if let Some(ns) = namespace {
            query = query.bind(ns);
        }
        let rows = query.bind(limit).fetch_all(&self.pool).await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(row_to_session(&row)?);
        }
        Ok(out)
    }

    /// Set a session title without touching the lock (legacy helper used by
    /// tests / internal paths).
    pub async fn set_session_title(&self, id: &str, title: &str) -> Result<()> {
        let now = now_ms();
        let res = sqlx::query("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?")
            .bind(title)
            .bind(now)
            .bind(id)
            .execute(&self.pool)
            .await?;
        if res.rows_affected() == 0 {
            return Err(StoreError::SessionNotFound(id.to_string()));
        }
        Ok(())
    }

    /// Archive a session the old hub archived at `archived_at_ms`, unless it
    /// was used on this hub after that moment (a live event newer than it):
    /// what a person went on using here is theirs. `updated_at` is left alone
    /// — the archiving happened on the old hub, long ago. Returns whether this
    /// call archived it.
    pub async fn archive_session_unless_used_since(
        &self,
        id: &str,
        archived_at_ms: i64,
    ) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE sessions SET status = 'archived' \
             WHERE id = ? AND status <> 'archived' \
               AND NOT EXISTS (SELECT 1 FROM session_events e \
                               WHERE e.session_id = sessions.id \
                                 AND e.timestamp > ? AND e.origin <> 'replay')",
        )
        .bind(id)
        .bind(archived_at_ms)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Manual rename (B-07): set a non-empty title and lock it against
    /// automatic title suggestions.
    pub async fn set_session_title_manual(&self, id: &str, title: &str) -> Result<()> {
        let now = now_ms();
        let res = sqlx::query(
            "UPDATE sessions SET title = ?, title_locked = 1, updated_at = ? WHERE id = ?",
        )
        .bind(title)
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        if res.rows_affected() == 0 {
            return Err(StoreError::SessionNotFound(id.to_string()));
        }
        Ok(())
    }

    /// Clear the title and release the manual lock so automatic title
    /// generation may run again.
    pub async fn clear_session_title(&self, id: &str) -> Result<()> {
        let now = now_ms();
        let res = sqlx::query(
            "UPDATE sessions SET title = NULL, title_locked = 0, updated_at = ? WHERE id = ?",
        )
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        if res.rows_affected() == 0 {
            return Err(StoreError::SessionNotFound(id.to_string()));
        }
        Ok(())
    }

    /// Automatic title suggestion: only writes when the session has no title
    /// and is not manually locked. Returns `true` when the title was written.
    pub async fn auto_set_session_title(&self, id: &str, title: &str) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE sessions SET title = ? \
             WHERE id = ? AND title_locked = 0 AND (title IS NULL OR TRIM(title) = '')",
        )
        .bind(title)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Pin or unpin a session (B-10). Pinning stamps `pinned_at = now`;
    /// unpinning clears it.
    pub async fn set_session_pinned(&self, id: &str, pinned: bool) -> Result<()> {
        let now = now_ms();
        let pinned_at = if pinned { Some(now) } else { None };
        let res = sqlx::query(
            "UPDATE sessions SET pinned = ?, pinned_at = ?, updated_at = ? WHERE id = ?",
        )
        .bind(if pinned { 1_i8 } else { 0_i8 })
        .bind(pinned_at)
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        if res.rows_affected() == 0 {
            return Err(StoreError::SessionNotFound(id.to_string()));
        }
        Ok(())
    }

    /// Keep `value` under `key` of a session's metadata — a native session id
    /// as a runner hands it up (H-08) — leaving every other key as it is;
    /// `None` removes the key. Not a change anyone made to the session, so
    /// `updated_at` stays. Returns the metadata as it is now; `None` when
    /// there is no such session.
    pub async fn set_session_metadata_key(
        &self,
        id: &str,
        key: &str,
        value: Option<&str>,
    ) -> Result<Option<Value>> {
        self.set_session_metadata_value(
            id,
            key,
            value
                .filter(|value| !value.trim().is_empty())
                .map(|value| Value::String(value.to_string())),
        )
        .await
    }

    /// Keep any JSON `value` under `key` of a session's metadata, as
    /// [`Self::set_session_metadata_key`] does a string; `None` removes the
    /// key.
    pub async fn set_session_metadata_value(
        &self,
        id: &str,
        key: &str,
        value: Option<Value>,
    ) -> Result<Option<Value>> {
        if self.get_session(id).await?.is_none() {
            return Ok(None);
        }
        // Atomic top-level patch (JSON null removes the key): a concurrent
        // metadata writer (model, effort, another key) must not be overwritten
        // by a stale read-modify-write of the whole blob.
        let patch = match value {
            Some(value) => serde_json::json!({ key: value }),
            None => serde_json::json!({ key: null }),
        };
        let raw = serde_json::to_string(&patch)?;
        sqlx::query(
            "UPDATE sessions SET metadata = JSON_MERGE_PATCH(CAST(COALESCE(NULLIF(metadata, ''), '{}') AS JSON), CAST(? AS JSON)) WHERE id = ?",
        )
        .bind(raw)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(self
            .get_session(id)
            .await?
            .and_then(|session| session.metadata))
    }

    /// Clear any persisted native session id so the next turn starts fresh
    /// (with `seedHistory`) instead of resuming a native CLI transcript that
    /// still contains deleted/truncated messages (Berry 2.1 `RC-M2` P1).
    pub async fn clear_native_session(&self, id: &str) -> Result<()> {
        sqlx::query(
            "UPDATE sessions SET native_session_id = NULL, native_session_agent = NULL, \
             metadata = JSON_MERGE_PATCH(CAST(COALESCE(NULLIF(metadata, ''), '{}') AS JSON), \
             CAST('{\"claudeSessionId\":null,\"codexSessionId\":null,\"dshSessionId\":null,\"piSessionId\":null,\"cursorSessionId\":null,\"opencodeSessionId\":null,\"geminiSessionId\":null,\"grokSessionId\":null,\"hermesSessionId\":null,\"kimiSessionId\":null,\"copilotSessionId\":null,\"zcodeSessionId\":null,\"berrySessionId\":null}' AS JSON)) \
             WHERE id = ?",
        )
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Update a session's working directory and attach `metadata.worktree`
    /// after creating a sibling Git worktree (Berry 2.1 `RC-M7`).
    pub async fn set_session_worktree(
        &self,
        id: &str,
        cwd: &str,
        worktree_meta: &Value,
    ) -> Result<()> {
        let patch = serde_json::to_string(&serde_json::json!({
            "path": cwd,
            "worktree": worktree_meta,
        }))?;
        sqlx::query(
            "UPDATE sessions SET cwd = ?, \
             metadata = JSON_MERGE_PATCH(CAST(COALESCE(NULLIF(metadata, ''), '{}') AS JSON), CAST(? AS JSON)) \
             WHERE id = ?",
        )
        .bind(cwd)
        .bind(patch)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Keep the agent's own session id (the column and its metadata key for
    /// `agent`); `None` clears both. Returns the metadata as it is now.
    pub async fn set_session_native_id(
        &self,
        id: &str,
        agent: &str,
        value: Option<&str>,
    ) -> Result<Option<Value>> {
        let Some(existing) = self.get_session(id).await? else {
            return Ok(None);
        };
        let key = native_session_metadata_key(agent);
        let value = value
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let patch = match &value {
            Some(value) => {
                let mut obj = serde_json::Map::new();
                obj.insert(key.to_string(), Value::String(value.clone()));
                // Berry 2.1 (`HB-M3`): maintain a deduplicated history (<= 32)
                // of Claude native session ids for import & cross-resume matching.
                if agent == "claude" {
                    let mut hist: Vec<String> = existing
                        .metadata
                        .as_ref()
                        .and_then(|m| m.get("claudeSessionIdHistory"))
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default();
                    if let Some(prev) = existing
                        .native_session_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && *s != value.as_str())
                        && !hist.iter().any(|h| h == prev)
                    {
                        hist.push(prev.to_string());
                    }
                    hist.retain(|h| h != value);
                    hist.push(value.clone());
                    if hist.len() > 32 {
                        let drop_n = hist.len() - 32;
                        hist.drain(0..drop_n);
                    }
                    obj.insert(
                        "claudeSessionIdHistory".to_string(),
                        serde_json::json!(hist),
                    );
                }
                Value::Object(obj)
            }
            None => serde_json::json!({ key: null }),
        };
        let raw = serde_json::to_string(&patch)?;
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "UPDATE sessions SET metadata = JSON_MERGE_PATCH(CAST(COALESCE(NULLIF(metadata, ''), '{}') AS JSON), CAST(? AS JSON)), \
             native_session_id = ?, native_session_agent = ? WHERE id = ?",
        )
        .bind(raw)
        .bind(&value)
        .bind(value.as_ref().map(|_| agent))
        .bind(id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(self
            .get_session(id)
            .await?
            .and_then(|session| session.metadata))
    }

    /// Keep the session's reasoning effort (the column and both metadata
    /// names the old Web reads); `None` clears it. Returns the metadata now.
    pub async fn set_session_effort(&self, id: &str, value: Option<&str>) -> Result<Option<Value>> {
        if self.get_session(id).await?.is_none() {
            return Ok(None);
        }
        let value = value
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let patch = match &value {
            Some(value) => serde_json::json!({
                "modelReasoningEffort": value,
                "effort": value
            }),
            None => serde_json::json!({
                "modelReasoningEffort": null,
                "effort": null
            }),
        };
        let raw = serde_json::to_string(&patch)?;
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "UPDATE sessions SET metadata = JSON_MERGE_PATCH(CAST(COALESCE(NULLIF(metadata, ''), '{}') AS JSON), CAST(? AS JSON)), \
             reasoning_effort = ? WHERE id = ?",
        )
        .bind(raw)
        .bind(&value)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(self
            .get_session(id)
            .await?
            .and_then(|session| session.metadata))
    }

    /// Merge top-level keys into a session's metadata atomically (JSON null
    /// removes a key) and touch `updated_at`. Used for caller-made metadata
    /// changes (pin mode, translation, model/effort) so concurrent writers —
    /// runners posting native ids, the model catalog — never clobber each
    /// other's keys. Product keys also update their columns (`globalPinned`
    /// → `global_pinned`, `modelReasoningEffort`/`effort` →
    /// `reasoning_effort`): the metadata stays mirrored, the columns are the
    /// ones the list and the reads use.
    pub async fn patch_session_metadata(&self, id: &str, patch: &Value) -> Result<bool> {
        let now = now_ms();
        let raw = serde_json::to_string(patch)?;
        let object = patch.as_object();
        let global_pinned: Option<bool> =
            object
                .and_then(|o| o.get("globalPinned"))
                .and_then(|value| match value {
                    Value::Bool(value) => Some(*value),
                    Value::String(value) if value == "true" => Some(true),
                    Value::String(value) if value == "false" => Some(false),
                    Value::Null => Some(false),
                    _ => None,
                });
        let effort_patch: Option<Option<String>> = object.and_then(|o| {
            ["modelReasoningEffort", "effort"]
                .iter()
                .find_map(|key| o.get(*key))
                .map(|value| match value {
                    Value::Null => None,
                    Value::String(value) => {
                        let value = value.trim();
                        (!value.is_empty()).then(|| value.to_string())
                    }
                    _ => None,
                })
        });
        let mut tx = self.pool.begin().await?;
        let res = sqlx::query(
            "UPDATE sessions SET metadata = JSON_MERGE_PATCH(CAST(COALESCE(NULLIF(metadata, ''), '{}') AS JSON), CAST(? AS JSON)), updated_at = ? WHERE id = ?",
        )
        .bind(raw)
        .bind(now)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        if res.rows_affected() > 0 {
            if let Some(pinned) = global_pinned {
                sqlx::query("UPDATE sessions SET global_pinned = ? WHERE id = ?")
                    .bind(if pinned { 1_i8 } else { 0_i8 })
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
            }
            if let Some(effort) = &effort_patch {
                sqlx::query("UPDATE sessions SET reasoning_effort = ? WHERE id = ?")
                    .bind(effort)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        tx.commit().await?;
        Ok(res.rows_affected() > 0)
    }

    /// Put the session row's live-turn state (migration 0022) to exactly these
    /// values; `active_turn_id` None clears the four columns.
    pub async fn set_session_active_turn(
        &self,
        session_id: &str,
        active_turn_id: Option<&str>,
        started_at: Option<i64>,
        command_id: Option<&str>,
        prompt_message_id: Option<&str>,
    ) -> Result<()> {
        let live = active_turn_id.is_some();
        sqlx::query(
            "UPDATE sessions SET active_turn_id = ?, active_turn_started_at = ?, \
             dispatched_command_id = ?, active_prompt_message_id = ? WHERE id = ?",
        )
        .bind(active_turn_id)
        .bind(if live { started_at } else { None })
        .bind(if live { command_id } else { None })
        .bind(if live { prompt_message_id } else { None })
        .bind(session_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Clear every session row's live-turn state without touching the table
    /// structure (used when a placeholder is dropped without a turn event).
    pub async fn clear_session_active_turn(&self, session_id: &str) -> Result<()> {
        self.set_session_active_turn(session_id, None, None, None, None)
            .await
    }

    /// The runner accepted the prompt command: it no longer waits for a
    /// receipt. Returns how many rows carried it.
    pub async fn clear_dispatched_command(&self, command_id: &str) -> Result<u64> {
        let res = sqlx::query(
            "UPDATE sessions SET dispatched_command_id = NULL WHERE dispatched_command_id = ?",
        )
        .bind(command_id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected())
    }

    /// The runner accepted the prompt command: its projected user message
    /// moves from `sent` (handed over, no receipt yet) to `dispatched`, and
    /// the session row stops waiting for this receipt — one transaction, so a
    /// hub that dies between the two never leaves the prompt `sent`.
    pub async fn accept_dispatched_command(&self, command_id: &str) -> Result<u64> {
        let mut tx = self.pool.begin().await?;
        let rows = sqlx::query(
            "SELECT id, active_prompt_message_id FROM sessions \
             WHERE dispatched_command_id = ? FOR UPDATE",
        )
        .bind(command_id)
        .fetch_all(&mut *tx)
        .await?;
        let mut accepted = 0u64;
        for row in &rows {
            let session_id: String = row.try_get("id")?;
            let message_id: Option<String> = row.try_get("active_prompt_message_id")?;
            if let Some(message_id) = message_id.filter(|id| !id.trim().is_empty()) {
                sqlx::query(
                    "UPDATE messages SET delivery_state = 'dispatched' \
                     WHERE session_id = ? AND id = ? AND delivery_state = 'sent'",
                )
                .bind(&session_id)
                .bind(&message_id)
                .execute(&mut *tx)
                .await?;
            }
            accepted += 1;
        }
        sqlx::query(
            "UPDATE sessions SET dispatched_command_id = NULL WHERE dispatched_command_id = ?",
        )
        .bind(command_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(accepted)
    }

    /// Rows whose live turn is set, for the hub to hydrate its cache at start.
    pub async fn list_sessions_with_active_turn(&self) -> Result<Vec<SessionActiveTurnRow>> {
        let rows = sqlx::query(
            "SELECT id, active_turn_id, active_turn_started_at, dispatched_command_id, \
                    active_prompt_message_id, updated_at, machine_id FROM sessions \
             WHERE active_turn_id IS NOT NULL AND active_turn_id <> ''",
        )
        .fetch_all(&self.pool)
        .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(SessionActiveTurnRow {
                session_id: row.try_get("id")?,
                active_turn_id: row.try_get("active_turn_id")?,
                active_turn_started_at: row.try_get("active_turn_started_at")?,
                dispatched_command_id: row.try_get("dispatched_command_id")?,
                active_prompt_message_id: row.try_get("active_prompt_message_id")?,
                updated_at: row.try_get("updated_at")?,
                machine_id: row.try_get("machine_id")?,
            });
        }
        Ok(out)
    }
}
