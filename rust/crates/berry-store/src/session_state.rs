//! `session_state` persistence: load/save helpers used by event append, fork,
//! rewind and the snapshot endpoint.
//!
//! The projection's tool records are kept apart from its row: each tool call
//! is a row of `session_tool_records`, read when a snapshot is. In the row
//! they were 200 records with their input and output — a megabyte for a long
//! session — and every tool, usage and turn event read that and wrote it back
//! (2026-12-29).

use serde::Serialize;
use serde::de::DeserializeOwned;
use sqlx::MySqlConnection;
use sqlx::Row;
use sqlx::Transaction;
use sqlx::mysql::{MySql, MySqlRow};

use berry_protocol::{ToolCallRecord, ToolStatus};

use crate::models::{SessionRow, SessionStateRow};
use crate::projection::{MAX_PROJECTED_THREADS, SessionStateProjection, close_tool_record};
use crate::store::now_ms;
use crate::{Result, Store, StoreError};

/// The projection's facets kept in the `session_state` row. Its tool records
/// are not among them: each is a row of `session_tool_records`
/// ([`tool_records`]).
const STATE_COLUMNS: &str = "`goal`, `plan`, `background`, `subagents`, `usage`, `pending_permissions`, \
    `workflows`, `questions`, `goal_commands`, `errors`, `notices`, `compactions`, `prompts`, `waiting`, \
    `mode`, `turns`, `active_turn`, `usage_round_summaries`, `rate_limit`, `state`, `images`, `diffs`,     `config`, `catalog`, `commands`";

/// Berry 2.1 (`2.1-W1-02`): vertical split spill threshold for oversized `diffs`
/// / `images` / `subagents` / `background` / `compactions` / `usage_round_summaries`
/// payloads so the hot `session_state` row stays compact (< 16 KiB).
const STATE_BLOB_SPILL_BYTES: usize = 16 * 1024;
const BLOB_FACET_DIFFS: &str = "diffs";
const BLOB_FACET_IMAGES: &str = "images";
const BLOB_FACET_FILES: &str = "files";
const BLOB_FACET_SUBAGENTS: &str = "subagents";
const BLOB_FACET_BACKGROUND: &str = "background";
const BLOB_FACET_COMPACTIONS: &str = "compactions";
const BLOB_FACET_USAGE_SUMMARIES: &str = "usage_round_summaries";
const BLOB_KEY_ALL: &str = "all";

fn split_for_blob(encoded: Option<String>) -> (Option<String>, Option<String>) {
    match encoded {
        Some(raw) if raw.len() > STATE_BLOB_SPILL_BYTES => (None, Some(raw)),
        other => (other, None),
    }
}

async fn upsert_or_clear_blob(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
    facet: &str,
    spilled: Option<String>,
    updated_at: i64,
) -> Result<()> {
    if let Some(blob_json) = spilled {
        sqlx::query(
            "INSERT INTO session_state_blobs (session_id, facet, item_key, payload_json, updated_at) \
             VALUES (?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE payload_json = VALUES(payload_json), updated_at = VALUES(updated_at)",
        )
        .bind(session_id)
        .bind(facet)
        .bind(BLOB_KEY_ALL)
        .bind(blob_json)
        .bind(updated_at)
        .execute(&mut **tx)
        .await?;
    } else {
        sqlx::query(
            "DELETE FROM session_state_blobs WHERE session_id = ? AND facet = ? AND item_key = ?",
        )
        .bind(session_id)
        .bind(facet)
        .bind(BLOB_KEY_ALL)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

async fn rehydrate_spilled_facets(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
    projection: &mut SessionStateProjection,
) -> Result<()> {
    if !projection.diffs.is_empty()
        && !projection.images.is_empty()
        && !projection.files.is_empty()
        && !projection.subagents.is_empty()
        && !projection.background.is_empty()
        && !projection.compactions.is_empty()
        && !projection.usage_round_summaries.is_empty()
    {
        return Ok(());
    }
    let rows = sqlx::query(
        "SELECT facet, payload_json FROM session_state_blobs \
         WHERE session_id = ? AND item_key = ? AND facet IN (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(session_id)
    .bind(BLOB_KEY_ALL)
    .bind(BLOB_FACET_DIFFS)
    .bind(BLOB_FACET_IMAGES)
    .bind(BLOB_FACET_FILES)
    .bind(BLOB_FACET_SUBAGENTS)
    .bind(BLOB_FACET_BACKGROUND)
    .bind(BLOB_FACET_COMPACTIONS)
    .bind(BLOB_FACET_USAGE_SUMMARIES)
    .fetch_all(&mut **tx)
    .await?;
    for row in rows {
        let facet: String = row.try_get("facet")?;
        let raw: String = row.try_get("payload_json")?;
        match facet.as_str() {
            BLOB_FACET_DIFFS if projection.diffs.is_empty() => {
                if let Ok(spilled) = serde_json::from_str(&raw) {
                    projection.diffs = spilled;
                }
            }
            BLOB_FACET_IMAGES if projection.images.is_empty() => {
                if let Ok(spilled) = serde_json::from_str(&raw) {
                    projection.images = spilled;
                }
            }
            BLOB_FACET_FILES if projection.files.is_empty() => {
                if let Ok(spilled) = serde_json::from_str(&raw) {
                    projection.files = spilled;
                }
            }
            BLOB_FACET_SUBAGENTS if projection.subagents.is_empty() => {
                if let Ok(spilled) = serde_json::from_str(&raw) {
                    projection.subagents = spilled;
                }
            }
            BLOB_FACET_BACKGROUND if projection.background.is_empty() => {
                if let Ok(spilled) = serde_json::from_str(&raw) {
                    projection.background = spilled;
                }
            }
            BLOB_FACET_COMPACTIONS if projection.compactions.is_empty() => {
                if let Ok(spilled) = serde_json::from_str(&raw) {
                    projection.compactions = spilled;
                }
            }
            BLOB_FACET_USAGE_SUMMARIES if projection.usage_round_summaries.is_empty() => {
                if let Ok(spilled) = serde_json::from_str(&raw) {
                    projection.usage_round_summaries = spilled;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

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
    let projection = SessionStateProjection {
        state: parse_opt::<String>(row, "state")?,
        mode: parse_opt(row, "mode")?,
        config: parse_opt(row, "config")?,
        catalog: parse_opt(row, "catalog")?,
        commands: parse_vec(row, "commands")?,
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
        // Kept as rows of their own; read by `read_session_state`.
        tools: Vec::new(),
        images: parse_vec(row, "images")?,
        diffs: parse_vec(row, "diffs")?,
        files: Vec::new(),
        ..Default::default()
    };
    Ok(projection)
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
        Some(row) => {
            let mut projection = row_to_projection(&row)?;
            // Write paths (append_events_in_tx, set_session_modes) load through
            // this function and then save the whole projection back. Without
            // rehydrating, spilled facets are empty in memory and save would
            // delete their session_state_blobs rows, losing them permanently.
            rehydrate_spilled_facets(tx, session_id, &mut projection).await?;
            // Reconcile only after rehydration: subagents/background/etc. may
            // live in session_state_blobs, so reopening before this point saw
            // an empty list and left stale running records in place.
            projection.reconcile_open_threads();
            Ok(Some(projection))
        }
        None => Ok(None),
    }
}

/// Read a session's projection inside a transaction without locking it (fork
/// clones the source state at its tail instead of refolding every event).
pub(crate) async fn load_projection_snapshot_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
) -> Result<Option<SessionStateProjection>> {
    let sql = format!("SELECT {STATE_COLUMNS} FROM session_state WHERE session_id = ?");
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(session_id)
        .fetch_optional(&mut **tx)
        .await?;
    match row {
        Some(row) => {
            let mut projection = row_to_projection(&row)?;
            projection.tools = tool_records(&mut *tx, session_id).await?;
            rehydrate_spilled_facets(tx, session_id, &mut projection).await?;
            projection.reconcile_open_threads();
            Ok(Some(projection))
        }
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
    let (background, spilled_background) = split_for_blob(vec_json(&projection.background)?);
    let (subagents, spilled_subagents) = split_for_blob(vec_json(&projection.subagents)?);
    let usage = opt_json(&projection.usage)?;
    let pending_permissions = vec_json(&projection.pending_permissions)?;
    let workflows = vec_json(&projection.workflows)?;
    let questions = vec_json(&projection.questions)?;
    let goal_commands = vec_json(&projection.goal_commands)?;
    let errors = vec_json(&projection.errors)?;
    let notices = vec_json(&projection.notices)?;
    let (compactions, spilled_compactions) = split_for_blob(vec_json(&projection.compactions)?);
    let prompts = vec_json(&projection.prompts)?;
    let waiting = opt_json(&projection.waiting)?;
    let mode = opt_json(&projection.mode)?;
    let turns = vec_json(&projection.turns)?;
    let active_turn = opt_json(&projection.active_turn)?;
    let (usage_round_summaries, spilled_usage_summaries) =
        split_for_blob(vec_json(&projection.usage_round_summaries)?);
    let rate_limit = opt_json(&projection.rate_limit)?;
    let state = opt_json(&projection.state)?;
    let (images, spilled_images) = split_for_blob(vec_json(&projection.images)?);
    let (diffs, spilled_diffs) = split_for_blob(vec_json(&projection.diffs)?);
    let config = opt_json(&projection.config)?;
    let catalog = opt_json(&projection.catalog)?;
    let commands = vec_json(&projection.commands)?;

    sqlx::query(
        "INSERT INTO session_state \
         (`session_id`, `goal`, `plan`, `background`, `subagents`, `usage`, `pending_permissions`, \
          `workflows`, `questions`, `goal_commands`, `errors`, `notices`, `compactions`, `prompts`, `waiting`, \
          `mode`, `turns`, `active_turn`, `usage_round_summaries`, `rate_limit`, `state`, `images`, `diffs`, \
          `config`, `catalog`, `commands`, `updated_at`) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON DUPLICATE KEY UPDATE \
          `goal` = VALUES(`goal`), `plan` = VALUES(`plan`), `background` = VALUES(`background`), \
          `subagents` = VALUES(`subagents`), `usage` = VALUES(`usage`), \
          `pending_permissions` = VALUES(`pending_permissions`), \
          `workflows` = VALUES(`workflows`), `questions` = VALUES(`questions`), \
          `goal_commands` = VALUES(`goal_commands`), `errors` = VALUES(`errors`), \
          `notices` = VALUES(`notices`), `compactions` = VALUES(`compactions`), `prompts` = VALUES(`prompts`), \
          `waiting` = VALUES(`waiting`), `mode` = VALUES(`mode`), `turns` = VALUES(`turns`), \
          `active_turn` = VALUES(`active_turn`), `usage_round_summaries` = VALUES(`usage_round_summaries`), \
          `rate_limit` = VALUES(`rate_limit`), `state` = VALUES(`state`), \
          `images` = VALUES(`images`), `diffs` = VALUES(`diffs`), \
          `config` = VALUES(`config`), `catalog` = VALUES(`catalog`), `commands` = VALUES(`commands`), \
          `updated_at` = VALUES(`updated_at`)",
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
    .bind(images)
    .bind(diffs)
    .bind(config)
    .bind(catalog)
    .bind(commands)
    .bind(updated_at)
    .execute(&mut **tx)
    .await?;
    upsert_or_clear_blob(tx, session_id, BLOB_FACET_DIFFS, spilled_diffs, updated_at).await?;
    upsert_or_clear_blob(
        tx,
        session_id,
        BLOB_FACET_IMAGES,
        spilled_images,
        updated_at,
    )
    .await?;
    upsert_or_clear_blob(
        tx,
        session_id,
        BLOB_FACET_SUBAGENTS,
        spilled_subagents,
        updated_at,
    )
    .await?;
    upsert_or_clear_blob(
        tx,
        session_id,
        BLOB_FACET_BACKGROUND,
        spilled_background,
        updated_at,
    )
    .await?;
    upsert_or_clear_blob(
        tx,
        session_id,
        BLOB_FACET_COMPACTIONS,
        spilled_compactions,
        updated_at,
    )
    .await?;
    upsert_or_clear_blob(
        tx,
        session_id,
        BLOB_FACET_USAGE_SUMMARIES,
        spilled_usage_summaries,
        updated_at,
    )
    .await?;
    upsert_or_clear_blob(
        tx,
        session_id,
        BLOB_FACET_FILES,
        vec_json(&projection.files)?,
        updated_at,
    )
    .await?;
    Ok(())
}

/// The tool records kept for a session, oldest first: what its projection's
/// `tools` holds.
async fn tool_records(conn: &mut MySqlConnection, session_id: &str) -> Result<Vec<ToolCallRecord>> {
    let rows = sqlx::query(
        "SELECT `record` FROM session_tool_records WHERE session_id = ? \
         ORDER BY `position` ASC LIMIT ?",
    )
    .bind(session_id)
    .bind(MAX_PROJECTED_THREADS as i64)
    .fetch_all(conn)
    .await?;
    rows.iter()
        .map(|row| {
            let raw: String = row.try_get("record")?;
            Ok(serde_json::from_str(&raw)?)
        })
        .collect()
}

/// Write `record` as the row of its call. `position` is where a new call goes
/// in the order — the order the calls were first seen in; a row that is
/// already there keeps its place.
async fn put_tool_record(
    conn: &mut MySqlConnection,
    session_id: &str,
    position: i64,
    record: &ToolCallRecord,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO session_tool_records (session_id, call_id, `position`, `status`, `record`) \
         VALUES (?, ?, ?, ?, ?) \
         ON DUPLICATE KEY UPDATE `status` = VALUES(`status`), `record` = VALUES(`record`)",
    )
    .bind(session_id)
    .bind(&record.call_id)
    .bind(position)
    .bind(tool_status_name(record.status))
    .bind(serde_json::to_string(record)?)
    .execute(conn)
    .await?;
    Ok(())
}

/// Add what a tool event knows of its call to what is kept of it, in the
/// transaction that stores the event. What is read and written is that one
/// record.
pub(crate) async fn upsert_tool_record_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
    position: i64,
    reading: &ToolCallRecord,
    implied: Option<ToolStatus>,
) -> Result<()> {
    let row = sqlx::query(
        "SELECT `record` FROM session_tool_records WHERE session_id = ? AND call_id = ?",
    )
    .bind(session_id)
    .bind(&reading.call_id)
    .fetch_optional(&mut **tx)
    .await?;
    let existing = match row {
        Some(row) => Some(serde_json::from_str::<ToolCallRecord>(
            &row.try_get::<String, _>("record")?,
        )?),
        None => None,
    };
    let first_seen = existing.is_none();
    let merged = crate::projection::merge_tool_record(existing.as_ref(), reading, implied);
    put_tool_record(tx, session_id, position, &merged).await?;
    if first_seen {
        // The newest `MAX_PROJECTED_THREADS` calls are kept, as the
        // projection always kept them.
        sqlx::query(
            "DELETE FROM session_tool_records WHERE session_id = ? AND call_id IN \
             (SELECT call_id FROM (SELECT call_id FROM session_tool_records \
                                   WHERE session_id = ? ORDER BY `position` DESC \
                                   LIMIT 18446744073709551615 OFFSET ?) older_than_kept)",
        )
        .bind(session_id)
        .bind(session_id)
        .bind(MAX_PROJECTED_THREADS as i64)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// Close every tool record of the session that is still open, the way the end
/// of a turn closes a tool left open
/// ([`crate::projection::close_tool_record`]).
pub(crate) async fn close_open_tool_records_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
    ended_at: Option<i64>,
) -> Result<()> {
    let rows = sqlx::query(
        "SELECT `call_id`, `record` FROM session_tool_records \
         WHERE session_id = ? AND `status` NOT IN (?, ?, ?)",
    )
    .bind(session_id)
    .bind(tool_status_name(ToolStatus::Completed))
    .bind(tool_status_name(ToolStatus::Failed))
    .bind(tool_status_name(ToolStatus::Cancelled))
    .fetch_all(&mut **tx)
    .await?;
    for row in &rows {
        let raw: String = row.try_get("record")?;
        let mut record: ToolCallRecord = serde_json::from_str(&raw)?;
        if close_tool_record(&mut record, ended_at) {
            put_tool_record(tx, session_id, 0, &record).await?;
        }
    }
    Ok(())
}

/// Make `tools` the session's tool records, oldest first, and nothing else:
/// what a projection folded in memory (a fork, a rewind, a rebuild) holds.
pub(crate) async fn replace_tool_records_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
    tools: &[ToolCallRecord],
) -> Result<()> {
    delete_tool_records_in_tx(tx, session_id).await?;
    for (position, record) in tools.iter().enumerate() {
        put_tool_record(tx, session_id, position as i64, record).await?;
    }
    Ok(())
}

/// Forget the session's tool records. Returns how many there were.
pub(crate) async fn delete_tool_records_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
) -> Result<u64> {
    let result = sqlx::query("DELETE FROM session_tool_records WHERE session_id = ?")
        .bind(session_id)
        .execute(&mut **tx)
        .await?;
    Ok(result.rows_affected())
}

/// Make sure the session has a state row, so that its state — and with it the
/// tool records kept beside it — is read once a tool event of it is stored. A
/// row that is there is left as it is.
pub(crate) async fn ensure_projection_row_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
    updated_at: i64,
) -> Result<()> {
    sqlx::query("INSERT IGNORE INTO session_state (session_id, `updated_at`) VALUES (?, ?)")
        .bind(session_id)
        .bind(updated_at)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// A status as its record spells it (`ToolStatus` is written in snake case).
fn tool_status_name(status: ToolStatus) -> String {
    serde_json::to_value(status)
        .ok()
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// Atomic point-in-time snapshot of a session read inside a single InnoDB
/// `REPEATABLE READ` transaction (A-14): `session`, `cursor`, `recent_events`,
/// `state` (with `tools`), and `active_streams` are guaranteed to reflect the
/// exact same committed MVCC instant.
#[derive(Debug, Clone)]
pub struct ConsistentSessionSnapshot {
    pub session: SessionRow,
    pub cursor: berry_protocol::EventCursor,
    pub recent_events: Vec<berry_protocol::BerryEvent>,
    pub state: SessionStateProjection,
    pub active_streams: Vec<crate::lineage_events::ActiveStream>,
}

impl Store {
    /// Read a session's snapshot (`sessions`, `session_events` tail,
    /// `session_state` + `session_tool_records`, and `active_streams`) inside a
    /// single InnoDB `REPEATABLE READ` transaction so concurrent runner appends
    /// or rewinds can never produce a torn snapshot (A-14).
    pub async fn read_consistent_snapshot(
        &self,
        session_id: &str,
        light: bool,
        limit: i64,
    ) -> Result<Option<ConsistentSessionSnapshot>> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("state.snapshot");
        let mut tx = self.read_pool.begin().await?;
        let Some(session) = crate::sessions::get_session_in_tx(&mut tx, session_id).await? else {
            tx.commit().await?;
            return Ok(None);
        };
        let (recent_events, cursor) = if light {
            (
                Vec::new(),
                berry_protocol::EventCursor::new(session.epoch, session.last_seq),
            )
        } else {
            let clamped = limit.clamp(1, 500);
            let start_seq = (session.last_seq - clamped).max(0);
            let lineage_events = crate::lineage_tx::list_events_between_in_conn(
                &mut tx,
                session_id,
                session.epoch,
                session.last_seq,
                start_seq,
                clamped,
                true,
            )
            .await?;
            let events = match lineage_events {
                Some(events) => events,
                None => {
                    let rows = sqlx::query(
                        "SELECT event_id, schema_version, session_id, turn_id, epoch, seq, `timestamp`, \
                                source_seq, ingested_at, source_json, channel, origin, parent_event_id, \
                                correlation_id, payload \
                         FROM session_events \
                         WHERE session_id = ? AND epoch = ? AND seq > ? \
                         ORDER BY seq ASC LIMIT ?",
                    )
                    .bind(session_id)
                    .bind(session.epoch)
                    .bind(start_seq)
                    .bind(clamped)
                    .fetch_all(&mut *tx)
                    .await?;
                    let mut events = Vec::with_capacity(rows.len());
                    for row in &rows {
                        events.push(crate::events::row_to_event(row)?);
                    }
                    events
                }
            };
            let cursor = events
                .last()
                .and_then(|event| match (event.epoch, event.seq) {
                    (Some(epoch), Some(seq)) => Some(berry_protocol::EventCursor::new(epoch, seq)),
                    _ => None,
                })
                .unwrap_or_else(|| berry_protocol::EventCursor::new(session.epoch, start_seq));
            (events, cursor)
        };

        let sql = format!(
            "SELECT `session_id`, {STATE_COLUMNS}, `updated_at` FROM session_state WHERE session_id = ?"
        );
        let state = match sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_optional(&mut *tx)
            .await?
        {
            Some(row) => {
                let mut proj = row_to_projection(&row)?;
                proj.tools = tool_records(&mut tx, session_id).await?;
                rehydrate_spilled_facets(&mut tx, session_id, &mut proj).await?;
                proj.reconcile_open_threads();
                proj
            }
            None => SessionStateProjection::default(),
        };

        let active_streams =
            crate::lineage_events::active_streams_in_tx(&mut tx, session_id, session.epoch).await?;
        tx.commit().await?;

        Ok(Some(ConsistentSessionSnapshot {
            session,
            cursor,
            recent_events,
            state,
            active_streams,
        }))
    }

    /// Read a session's persisted projection (`None` before its first event).
    /// Its tool records, kept as rows of their own, are part of it.
    pub async fn get_session_state(
        &self,
        session_id: &str,
    ) -> Result<Option<SessionStateProjection>> {
        Ok(self
            .read_session_state(session_id)
            .await?
            .map(|row| row.projection))
    }

    /// Full persisted row (session id + projection + updatedAt).
    pub async fn get_session_state_row(&self, session_id: &str) -> Result<Option<SessionStateRow>> {
        self.read_session_state(session_id).await
    }

    /// The state row and the tool records as of one moment: both are read in
    /// one transaction, so a tool event stored between the two reads cannot
    /// show a call still open in a state whose turn already ended.
    async fn read_session_state(&self, session_id: &str) -> Result<Option<SessionStateRow>> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("state.read");
        let sql = format!(
            "SELECT `session_id`, {STATE_COLUMNS}, `updated_at` FROM session_state WHERE session_id = ?"
        );
        let mut tx = self.read_pool.begin().await?;
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(row) = row else {
            return Ok(None);
        };
        let mut projection = row_to_projection(&row)?;
        projection.tools = tool_records(&mut tx, session_id).await?;
        rehydrate_spilled_facets(&mut tx, session_id, &mut projection).await?;
        projection.reconcile_open_threads();
        tx.commit().await?;
        Ok(Some(SessionStateRow {
            session_id: row.try_get("session_id")?,
            projection,
            updated_at: row.try_get("updated_at")?,
        }))
    }

    /// Recompute a session's projection from its current-epoch event log in
    /// bounded 500-row batches and persist `session_state`, `session_tool_records`,
    /// and the `berry_domain::SessionCheckpoint` baseline (via `fold_delta`)
    /// atomically in one transaction. Used by fork/repair/tests.
    pub async fn rebuild_session_state(&self, session_id: &str) -> Result<SessionStateProjection> {
        const REBUILD_BATCH_LIMIT: i64 = 500;
        let mut tx = self.pool.begin().await?;
        let session = sqlx::query(
            "SELECT epoch, last_seq, permission_mode, interaction_mode FROM sessions WHERE id = ?",
        )
        .bind(session_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(session) = session else {
            return Err(StoreError::SessionNotFound(session_id.to_string()));
        };
        let epoch: i64 = session.try_get("epoch")?;
        let session_last_seq: i64 = session.try_get("last_seq")?;
        let permission_mode: Option<String> = session.try_get("permission_mode")?;
        let interaction_mode: Option<String> = session.try_get("interaction_mode")?;

        // Berry 2.1 `2.1-W1-02`: start from the version-checked checkpoint
        // `projection_json` baseline when available so rebuild runs in O(Delta-seq)
        // instead of rescanning the entire event journal.
        let (mut cp, mut projection, mut last_seq) =
            match crate::checkpoints::get_checkpoint_projection_in_tx(&mut tx, session_id, epoch)
                .await?
            {
                Some((existing_cp, mut existing_proj)) => {
                    let mode = existing_proj.mode.get_or_insert_default();
                    mode.permission_mode = permission_mode;
                    mode.interaction_mode = interaction_mode;
                    let start_seq = existing_cp.through_seq;
                    (existing_cp, existing_proj, start_seq)
                }
                None => {
                    let mut proj = SessionStateProjection::default();
                    let mode = proj.mode.get_or_insert_default();
                    mode.permission_mode = permission_mode;
                    mode.interaction_mode = interaction_mode;
                    let fresh_cp = berry_domain::SessionCheckpoint {
                        session_id: session_id.to_string(),
                        epoch,
                        ..Default::default()
                    };
                    (fresh_cp, proj, 0)
                }
            };
        loop {
            let lineage_batch = crate::lineage_tx::list_events_between_in_conn(
                &mut tx,
                session_id,
                epoch,
                session_last_seq,
                last_seq,
                REBUILD_BATCH_LIMIT,
                true,
            )
            .await?;
            let events = match lineage_batch {
                Some(events) => events,
                None => {
                    let rows = sqlx::query(
                        "SELECT event_id, schema_version, session_id, turn_id, epoch, seq, `timestamp`, source_seq, ingested_at, \
                         source_json, channel, origin, parent_event_id, correlation_id, payload \
                         FROM session_events WHERE session_id = ? AND epoch = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
                    )
                    .bind(session_id)
                    .bind(epoch)
                    .bind(last_seq)
                    .bind(REBUILD_BATCH_LIMIT)
                    .fetch_all(&mut *tx)
                    .await?;
                    let mut events = Vec::with_capacity(rows.len());
                    for row in &rows {
                        events.push(crate::events::row_to_event(row)?);
                    }
                    events
                }
            };
            let batch_len = events.len() as i64;
            if batch_len == 0 {
                break;
            }
            for event in &events {
                if let Some(seq) = event.seq {
                    last_seq = last_seq.max(seq);
                }
                projection.apply(event);
                cp.apply(event);
            }
            if batch_len < REBUILD_BATCH_LIMIT {
                break;
            }
        }
        let now = now_ms();
        save_projection_in_tx(&mut tx, session_id, &projection, now).await?;
        replace_tool_records_in_tx(&mut tx, session_id, &projection.tools).await?;
        crate::checkpoints::upsert_session_checkpoint_with_projection_in_tx(
            &mut tx,
            &cp,
            Some(&projection),
        )
        .await?;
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

impl Store {
    /// Bulk status summaries for session list reads (one query, no N+1).
    pub async fn session_status_summaries(
        &self,
        session_ids: &[String],
    ) -> Result<std::collections::HashMap<String, berry_protocol::SessionStatusSummary>> {
        use std::collections::HashMap;
        let mut out = HashMap::new();
        if session_ids.is_empty() {
            return Ok(out);
        }
        let placeholders = std::iter::repeat_n("?", session_ids.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT `session_id`, `goal`, `plan`, `background`, `subagents`, `usage`, `pending_permissions`, `workflows`, `questions`, `waiting`, `active_turn` FROM session_state WHERE session_id IN ({placeholders})"
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
        for id in session_ids {
            query = query.bind(id);
        }
        let rows = query.fetch_all(self.pool()).await?;
        for row in rows {
            let session_id: String = row.try_get("session_id")?;
            let projection = SessionStateProjection {
                goal: parse_opt(&row, "goal")?,
                plan: parse_opt(&row, "plan")?,
                background: parse_vec(&row, "background")?,
                subagents: parse_vec(&row, "subagents")?,
                usage: parse_opt(&row, "usage")?,
                pending_permissions: parse_vec(&row, "pending_permissions")?,
                workflows: parse_vec(&row, "workflows")?,
                questions: parse_vec(&row, "questions")?,
                waiting: parse_opt(&row, "waiting")?,
                active_turn: parse_opt(&row, "active_turn")?,
                ..Default::default()
            };
            out.insert(session_id, crate::projection::status_summary(&projection));
        }
        Ok(out)
    }
}
