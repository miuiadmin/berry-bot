//! Lineage-aware event read paths (Berry 2.2 `W1-03`).
//!
//! Every event reader of [`Store`] resolves a logical `(session_id, epoch)`
//! through [`crate::lineage`] so zero-copy fork/rewind history is stitched
//! transparently across `session_epoch_cuts` — including cursor pagination
//! (`after=Some`), transcript/timeline slices, tool lookbacks, active streams,
//! unread counts and turn diagnostics. Sessions without lineage keep their
//! direct physical SQL.

use berry_protocol::{BerryEvent, BerryEventPayload, EventBatchKind, EventCursor, StreamKind};
use sqlx::mysql::MySql;
use sqlx::{Row, Transaction};

use crate::lineage::{
    LineageSegment, epoch_max_seq, load_lineage_segments, load_lineage_segments_if_needed,
    session_epoch_cap,
};
use crate::models::EventPage;
use crate::{Result, Store, StoreError};

const EVENT_COLUMNS: &str = "event_id, schema_version, session_id, turn_id, epoch, seq, `timestamp`, source_seq, ingested_at, source_json, channel, origin, parent_event_id, correlation_id, payload";

impl Store {
    /// List events after an optional cursor. Cursor on a different epoch or
    /// past the current max seq yields `snapshot_required`. Lineage epochs
    /// stitch their ancestor prefix + own rows across every page boundary.
    pub async fn list_events(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
        limit: i64,
    ) -> Result<EventPage> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("events.list");
        let limit = limit.clamp(1, 500);
        let session = sqlx::query("SELECT epoch, last_seq FROM sessions WHERE id = ?")
            .bind(session_id)
            .fetch_optional(&self.read_pool)
            .await?;
        let Some(session) = session else {
            return Err(StoreError::SessionNotFound(session_id.to_string()));
        };
        let epoch: i64 = session.try_get("epoch")?;
        let last_seq: i64 = session.try_get("last_seq")?;

        let mut start_seq: i64 = 0;
        if let Some(cursor) = after {
            if cursor.epoch != epoch {
                return Ok(EventPage::snapshot_required(after, "epoch_changed"));
            }
            if cursor.seq < 0 || cursor.seq > last_seq {
                return Ok(EventPage::snapshot_required(after, "cursor_out_of_range"));
            }
            start_seq = cursor.seq;
        }

        let mut conn = self.read_pool.acquire().await?;
        let segments =
            load_lineage_segments_if_needed(&mut conn, session_id, epoch, last_seq).await?;
        let mut events = match segments {
            Some(segments) => {
                fetch_events_paginated(
                    &mut conn,
                    session_id,
                    epoch,
                    &segments,
                    start_seq,
                    None,
                    true,
                    limit + 1,
                )
                .await?
            }
            None => {
                let sql = format!(
                    "SELECT {EVENT_COLUMNS} FROM session_events WHERE session_id = ? AND epoch = ? AND seq > ? ORDER BY seq ASC LIMIT ?"
                );
                let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(session_id)
                    .bind(epoch)
                    .bind(start_seq)
                    .bind(limit + 1)
                    .fetch_all(&mut *conn)
                    .await?;
                let mut out = Vec::with_capacity(rows.len());
                for row in &rows {
                    out.push(crate::events::row_to_event(row)?);
                }
                out
            }
        };
        let has_more = events.len() as i64 > limit;
        if has_more {
            events.truncate(limit as usize);
        }
        let next_cursor = events
            .last()
            .and_then(|e| match (e.epoch, e.seq) {
                (Some(epoch), Some(seq)) => Some(EventCursor::new(epoch, seq)),
                _ => None,
            })
            .or(after);

        Ok(EventPage {
            kind: EventBatchKind::Events,
            events,
            next_cursor,
            has_more,
            reason: None,
        })
    }

    /// Recent events of the session's current epoch, in chronological order.
    pub async fn list_recent_events(
        &self,
        session_id: &str,
        limit: i64,
    ) -> Result<Vec<BerryEvent>> {
        let limit = limit.clamp(1, 2000);
        let session = sqlx::query("SELECT epoch, last_seq FROM sessions WHERE id = ?")
            .bind(session_id)
            .fetch_optional(&self.read_pool)
            .await?;
        let Some(session) = session else {
            return Ok(Vec::new());
        };
        let epoch: i64 = session.try_get("epoch")?;
        let cap: i64 = session.try_get("last_seq")?;
        let mut conn = self.read_pool.acquire().await?;
        let segments = load_lineage_segments_if_needed(&mut conn, session_id, epoch, cap).await?;
        let mut events = match segments {
            Some(segments) => {
                fetch_events_paginated(
                    &mut conn, session_id, epoch, &segments, 0, None, false, limit,
                )
                .await?
            }
            None => {
                let sql = format!(
                    "SELECT {EVENT_COLUMNS} FROM session_events WHERE session_id = ? AND epoch = ? ORDER BY seq DESC LIMIT ?"
                );
                let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(session_id)
                    .bind(epoch)
                    .bind(limit)
                    .fetch_all(&mut *conn)
                    .await?;
                let mut events = Vec::with_capacity(rows.len());
                for row in &rows {
                    events.push(crate::events::row_to_event(row)?);
                }
                events
            }
        };
        events.reverse();
        Ok(events)
    }

    /// Raw physical count of events for a session (diagnostics/tests). Use
    /// lineage reads for the logical current-epoch count.
    pub async fn count_events(&self, session_id: &str) -> Result<i64> {
        let row = sqlx::query(
            "SELECT CAST(COUNT(*) AS SIGNED) AS n FROM session_events WHERE session_id = ?",
        )
        .bind(session_id)
        .fetch_one(&self.pool)
        .await?;
        let n: i64 = row.try_get("n")?;
        Ok(n)
    }

    /// The events a transcript read is built from, newest first by `seq`.
    pub async fn list_transcript_events(
        &self,
        session_id: &str,
        epoch: i64,
        kinds: TranscriptKinds,
        since: i64,
        until: Option<i64>,
        max_rows: i64,
    ) -> Result<Vec<TranscriptEventRow>> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("events.transcript");
        let cap_limit = max_rows.clamp(1, 50_000);
        let (types, kept) = kinds.sql();
        let mut conn = self.read_pool.acquire().await?;
        let session_cap = session_epoch_cap(&mut conn, session_id).await?;
        let cap = epoch_max_seq(&mut conn, session_id, epoch, session_cap).await?;
        let segments = load_lineage_segments_if_needed(&mut conn, session_id, epoch, cap).await?;
        let Some(segments) = segments else {
            let sql = format!(
                "SELECT seq, `timestamp`, event_type, payload FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND event_type IN {types}{kept} AND `timestamp` >= ? {until} \
                 ORDER BY seq DESC LIMIT {cap_limit}",
                until = until.map(|_| "AND `timestamp` < ?").unwrap_or(""),
            );
            let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(session_id)
                .bind(epoch)
                .bind(since);
            if let Some(until) = until {
                query = query.bind(until);
            }
            let rows = query.fetch_all(&mut *conn).await?;
            return transcript_rows(&rows);
        };
        let mut out: Vec<TranscriptEventRow> = Vec::new();
        for segment in segments.iter().rev() {
            if out.len() as i64 >= cap_limit {
                break;
            }
            let remaining = cap_limit - out.len() as i64;
            let sql = format!(
                "SELECT seq, `timestamp`, event_type, payload FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
                   AND event_type IN {types}{kept} AND `timestamp` >= ? {until} \
                 ORDER BY seq DESC LIMIT ?",
                until = until.map(|_| "AND `timestamp` < ?").unwrap_or(""),
            );
            let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(&segment.session_id)
                .bind(segment.epoch)
                .bind(segment.low_exclusive)
                .bind(segment.high_inclusive)
                .bind(since);
            if let Some(until) = until {
                query = query.bind(until);
            }
            let rows = query.bind(remaining).fetch_all(&mut *conn).await?;
            out.extend(transcript_rows(&rows)?);
        }
        Ok(out)
    }

    /// How many conversation-content rows of the current epoch come after
    /// `after_seq`.
    pub async fn count_content_events_after(
        &self,
        session_id: &str,
        epoch: i64,
        after_seq: i64,
    ) -> Result<i64> {
        let mut conn = self.read_pool.acquire().await?;
        let session_cap = session_epoch_cap(&mut conn, session_id).await?;
        let cap = epoch_max_seq(&mut conn, session_id, epoch, session_cap).await?;
        let segments = load_lineage_segments_if_needed(&mut conn, session_id, epoch, cap).await?;
        let Some(segments) = segments else {
            let sql = format!(
                "SELECT CAST(COUNT(*) AS SIGNED) FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND event_type IN ({})",
                crate::events::content_event_types_sql()
            );
            let count: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
                .bind(session_id)
                .bind(epoch)
                .bind(after_seq)
                .fetch_one(&mut *conn)
                .await?;
            return Ok(count);
        };
        let types = crate::events::content_event_types_sql();
        let mut total = 0i64;
        for segment in &segments {
            let lower = after_seq.max(segment.low_exclusive);
            if segment.high_inclusive <= lower {
                continue;
            }
            let sql = format!(
                "SELECT CAST(COUNT(*) AS SIGNED) FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? AND event_type IN ({types})"
            );
            let count: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
                .bind(&segment.session_id)
                .bind(segment.epoch)
                .bind(lower)
                .bind(segment.high_inclusive)
                .fetch_one(&mut *conn)
                .await?;
            total += count;
        }
        Ok(total)
    }

    /// Transcript rows by journal seq in an open interval.
    #[allow(clippy::too_many_arguments)]
    pub async fn list_transcript_events_by_seq(
        &self,
        session_id: &str,
        epoch: i64,
        kinds: TranscriptKinds,
        after_excl: Option<i64>,
        before_excl: Option<i64>,
        newest_first: bool,
        max_rows: i64,
    ) -> Result<Vec<TranscriptEventRow>> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("events.transcript_by_seq");
        let max_rows = max_rows.clamp(1, 50_000);
        let (types, kept) = kinds.sql();
        let mut conn = self.read_pool.acquire().await?;
        let session_cap = session_epoch_cap(&mut conn, session_id).await?;
        let cap = epoch_max_seq(&mut conn, session_id, epoch, session_cap).await?;
        let segments = load_lineage_segments_if_needed(&mut conn, session_id, epoch, cap).await?;
        let Some(segments) = segments else {
            let mut sql = format!(
                "SELECT seq, `timestamp`, event_type, payload FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND event_type IN {types}{kept}"
            );
            if after_excl.is_some() {
                sql.push_str(" AND seq > ?");
            }
            if before_excl.is_some() {
                sql.push_str(" AND seq < ?");
            }
            sql.push_str(if newest_first {
                " ORDER BY seq DESC LIMIT ?"
            } else {
                " ORDER BY seq ASC LIMIT ?"
            });
            let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(session_id)
                .bind(epoch);
            if let Some(after) = after_excl {
                query = query.bind(after);
            }
            if let Some(before) = before_excl {
                query = query.bind(before);
            }
            let rows = query.bind(max_rows).fetch_all(&mut *conn).await?;
            return transcript_rows(&rows);
        };
        let mut out = Vec::new();
        let ordered: Vec<&LineageSegment> = if newest_first {
            segments.iter().rev().collect()
        } else {
            segments.iter().collect()
        };
        for segment in ordered {
            if out.len() as i64 >= max_rows {
                break;
            }
            let remaining = max_rows - out.len() as i64;
            let mut sql = format!(
                "SELECT seq, `timestamp`, event_type, payload FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
                   AND event_type IN {types}{kept}"
            );
            if after_excl.is_some() {
                sql.push_str(" AND seq > ?");
            }
            if before_excl.is_some() {
                sql.push_str(" AND seq < ?");
            }
            sql.push_str(if newest_first {
                " ORDER BY seq DESC LIMIT ?"
            } else {
                " ORDER BY seq ASC LIMIT ?"
            });
            let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(&segment.session_id)
                .bind(segment.epoch)
                .bind(segment.low_exclusive)
                .bind(segment.high_inclusive);
            if let Some(after) = after_excl {
                query = query.bind(after);
            }
            if let Some(before) = before_excl {
                query = query.bind(before);
            }
            let rows = query.bind(remaining).fetch_all(&mut *conn).await?;
            out.extend(transcript_rows(&rows)?);
        }
        Ok(out)
    }

    /// Journal seqs of tool boundary events in an open seq interval.
    pub async fn list_tool_boundary_seqs(
        &self,
        session_id: &str,
        epoch: i64,
        after_excl: Option<i64>,
        before_excl: Option<i64>,
        newest_first: bool,
        limit: i64,
    ) -> Result<Vec<i64>> {
        let limit = limit.clamp(1, 50_000);
        let mut conn = self.read_pool.acquire().await?;
        let session_cap = session_epoch_cap(&mut conn, session_id).await?;
        let cap = epoch_max_seq(&mut conn, session_id, epoch, session_cap).await?;
        let segments = load_lineage_segments_if_needed(&mut conn, session_id, epoch, cap).await?;
        let Some(segments) = segments else {
            let mut sql = String::from(
                "SELECT seq FROM session_events \
                 WHERE session_id = ? AND epoch = ? \
                   AND event_type IN ('tool.started', 'tool.completed', 'tool.failed', 'tool.cancelled')",
            );
            if after_excl.is_some() {
                sql.push_str(" AND seq > ?");
            }
            if before_excl.is_some() {
                sql.push_str(" AND seq < ?");
            }
            sql.push_str(if newest_first {
                " ORDER BY seq DESC LIMIT ?"
            } else {
                " ORDER BY seq ASC LIMIT ?"
            });
            let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(session_id)
                .bind(epoch);
            if let Some(after) = after_excl {
                query = query.bind(after);
            }
            if let Some(before) = before_excl {
                query = query.bind(before);
            }
            let rows = query.bind(limit).fetch_all(&mut *conn).await?;
            let mut out = Vec::with_capacity(rows.len());
            for row in &rows {
                out.push(row.try_get("seq")?);
            }
            return Ok(out);
        };
        let mut out = Vec::new();
        let ordered: Vec<&LineageSegment> = if newest_first {
            segments.iter().rev().collect()
        } else {
            segments.iter().collect()
        };
        for segment in ordered {
            if out.len() as i64 >= limit {
                break;
            }
            let remaining = limit - out.len() as i64;
            let mut sql = String::from(
                "SELECT seq FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
                   AND event_type IN ('tool.started', 'tool.completed', 'tool.failed', 'tool.cancelled')",
            );
            if after_excl.is_some() {
                sql.push_str(" AND seq > ?");
            }
            if before_excl.is_some() {
                sql.push_str(" AND seq < ?");
            }
            sql.push_str(if newest_first {
                " ORDER BY seq DESC LIMIT ?"
            } else {
                " ORDER BY seq ASC LIMIT ?"
            });
            let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(&segment.session_id)
                .bind(segment.epoch)
                .bind(segment.low_exclusive)
                .bind(segment.high_inclusive);
            if let Some(after) = after_excl {
                query = query.bind(after);
            }
            if let Some(before) = before_excl {
                query = query.bind(before);
            }
            let rows = query.bind(remaining).fetch_all(&mut *conn).await?;
            for row in &rows {
                out.push(row.try_get("seq")?);
            }
        }
        Ok(out)
    }

    /// How many times a notice of `code` for one turn was already said — by
    /// the runner or by the hub — and when the last of those lines was said.
    pub async fn turn_notice_count(
        &self,
        session_id: &str,
        turn_id: &str,
        code: &str,
    ) -> Result<(usize, Option<i64>)> {
        let mut conn = self.read_pool.acquire().await?;
        let session_cap = session_epoch_cap(&mut conn, session_id).await?;
        let Some((epoch, last_seq)) = session_cap else {
            return Ok((0, None));
        };
        let segments = load_lineage_segments(&mut conn, session_id, epoch, last_seq).await?;
        let mut n = 0i64;
        let mut last_at: Option<i64> = None;
        for segment in &segments {
            let row = sqlx::query(
                "SELECT COUNT(*) AS n, MAX(`timestamp`) AS last_at FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
                   AND turn_id = ? AND event_type = 'notice' \
                   AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.code')) = ?",
            )
            .bind(&segment.session_id)
            .bind(segment.epoch)
            .bind(segment.low_exclusive)
            .bind(segment.high_inclusive)
            .bind(turn_id)
            .bind(code)
            .fetch_one(&mut *conn)
            .await?;
            n += row.try_get::<i64, _>("n")?;
            let at: Option<i64> = row.try_get("last_at")?;
            if let Some(at) = at {
                last_at = Some(last_at.map_or(at, |cur| cur.max(at)));
            }
        }
        Ok((n.max(0) as usize, last_at))
    }

    /// How many times the silence of one turn was already spoken of.
    pub async fn turn_stall_notices(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Result<(usize, Option<i64>)> {
        self.turn_notice_count(session_id, turn_id, "turn.stalled")
            .await
    }

    /// What one turn did, as `(last_at, answered_at)`.
    pub async fn turn_activity(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Result<(Option<i64>, Option<i64>)> {
        let mut conn = self.read_pool.acquire().await?;
        let session_cap = session_epoch_cap(&mut conn, session_id).await?;
        let mut last_at: Option<i64> = None;
        let mut answered_at: Option<i64> = None;
        if let Some((epoch, last_seq)) = session_cap {
            let segments = load_lineage_segments(&mut conn, session_id, epoch, last_seq).await?;
            for segment in &segments {
                let row = sqlx::query(
                    "SELECT MAX(CASE WHEN event_type <> 'notice' THEN `timestamp` END) AS last_at, \
                            MAX(CASE WHEN event_type = 'usage.round_summary' THEN `timestamp` END) AS answered_at \
                     FROM session_events WHERE session_id = ? AND epoch = ? \
                       AND seq > ? AND seq <= ? AND turn_id = ?",
                )
                .bind(&segment.session_id)
                .bind(segment.epoch)
                .bind(segment.low_exclusive)
                .bind(segment.high_inclusive)
                .bind(turn_id)
                .fetch_one(&mut *conn)
                .await?;
                if let Some(at) = row.try_get::<Option<i64>, _>("last_at")? {
                    last_at = Some(last_at.map_or(at, |cur| cur.max(at)));
                }
                if let Some(at) = row.try_get::<Option<i64>, _>("answered_at")? {
                    answered_at = Some(answered_at.map_or(at, |cur| cur.max(at)));
                }
            }
        }
        Ok((last_at, answered_at))
    }

    /// Earlier tool events of one call id, oldest first, before `before_seq`.
    pub async fn list_tool_call_events_before(
        &self,
        session_id: &str,
        epoch: i64,
        call_id: &str,
        before_seq: i64,
        limit: i64,
    ) -> Result<Vec<TranscriptEventRow>> {
        let limit = limit.clamp(1, 512);
        let mut conn = self.read_pool.acquire().await?;
        let session_cap = session_epoch_cap(&mut conn, session_id).await?;
        let cap = epoch_max_seq(&mut conn, session_id, epoch, session_cap).await?;
        let segments = load_lineage_segments_if_needed(&mut conn, session_id, epoch, cap).await?;
        let Some(segments) = segments else {
            let sql = "SELECT seq, `timestamp`, event_type, payload FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq < ? AND event_type IN ( \
                   'tool.started', 'tool.updated', 'tool.output', 'tool.diff', \
                   'tool.completed', 'tool.failed', 'tool.cancelled') \
                   AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.tool.callId')) = ? \
                 ORDER BY seq ASC LIMIT ?";
            let rows = sqlx::query(sql)
                .bind(session_id)
                .bind(epoch)
                .bind(before_seq)
                .bind(call_id)
                .bind(limit)
                .fetch_all(&mut *conn)
                .await?;
            return transcript_rows(&rows);
        };
        let mut out = Vec::new();
        for segment in &segments {
            if out.len() as i64 >= limit {
                break;
            }
            let remaining = limit - out.len() as i64;
            let rows = sqlx::query(
                "SELECT seq, `timestamp`, event_type, payload FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? AND seq < ? \
                   AND event_type IN ( \
                     'tool.started', 'tool.updated', 'tool.output', 'tool.diff', \
                     'tool.completed', 'tool.failed', 'tool.cancelled') \
                   AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.tool.callId')) = ? \
                 ORDER BY seq ASC LIMIT ?",
            )
            .bind(&segment.session_id)
            .bind(segment.epoch)
            .bind(segment.low_exclusive)
            .bind(segment.high_inclusive)
            .bind(before_seq)
            .bind(call_id)
            .bind(remaining)
            .fetch_all(&mut *conn)
            .await?;
            out.extend(transcript_rows(&rows)?);
        }
        Ok(out)
    }

    /// The same lookback for many calls at once (lineage-aware).
    pub async fn list_tool_call_events_before_many(
        &self,
        session_id: &str,
        epoch: i64,
        bounds: &[(String, i64)],
        limit: i64,
    ) -> Result<std::collections::HashMap<String, Vec<TranscriptEventRow>>> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("events.tool_lookback");
        let limit = limit.clamp(1, 512) as usize;
        let mut out: std::collections::HashMap<String, Vec<TranscriptEventRow>> =
            std::collections::HashMap::new();
        let mut conn = self.read_pool.acquire().await?;
        let session_cap = session_epoch_cap(&mut conn, session_id).await?;
        let cap = epoch_max_seq(&mut conn, session_id, epoch, session_cap).await?;
        let segments = load_lineage_segments(&mut conn, session_id, epoch, cap).await?;
        for chunk in bounds.chunks(500) {
            let Some(max_before) = chunk.iter().map(|(_, seq)| *seq).max() else {
                continue;
            };
            let bound_of: std::collections::HashMap<&str, i64> =
                chunk.iter().map(|(id, seq)| (id.as_str(), *seq)).collect();
            let placeholders = vec!["?"; chunk.len()].join(", ");
            let start_sql = format!(
                "SELECT seq, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.tool.callId')) AS call_id \
                 FROM session_events \
                 WHERE session_id = ? AND event_type = 'tool.started' AND epoch = ? \
                   AND seq > ? AND seq <= ? AND seq < ? \
                   AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.tool.callId')) IN ({placeholders}) \
                 ORDER BY seq ASC"
            );
            let mut starts: std::collections::HashMap<String, i64> =
                std::collections::HashMap::new();
            for segment in &segments {
                let mut start_query = sqlx::query(sqlx::AssertSqlSafe(start_sql.clone()))
                    .bind(&segment.session_id)
                    .bind(segment.epoch)
                    .bind(segment.low_exclusive)
                    .bind(segment.high_inclusive)
                    .bind(max_before);
                for (call_id, _) in chunk {
                    start_query = start_query.bind(call_id);
                }
                let start_rows = start_query.fetch_all(&mut *conn).await?;
                for row in &start_rows {
                    let call_id: Option<String> = row.try_get("call_id")?;
                    let seq: i64 = row.try_get("seq")?;
                    let Some(call_id) = call_id else {
                        continue;
                    };
                    let Some(bound) = bound_of.get(call_id.as_str()) else {
                        continue;
                    };
                    if seq < *bound && !starts.contains_key(&call_id) {
                        starts.insert(call_id, seq);
                    }
                }
            }
            for (call_id, start_seq) in starts {
                let Some(bound) = bound_of.get(call_id.as_str()).copied() else {
                    continue;
                };
                let mut list = Vec::new();
                for segment in &segments {
                    if list.len() >= limit {
                        break;
                    }
                    let remaining = (limit - list.len()) as i64;
                    let rows = sqlx::query(
                        "SELECT seq, `timestamp`, event_type, payload \
                         FROM session_events \
                         WHERE session_id = ? AND epoch = ? \
                           AND seq > ? AND seq <= ? AND seq >= ? AND seq < ? \
                           AND event_type IN ( \
                             'tool.started', 'tool.updated', 'tool.output', 'tool.diff', \
                             'tool.completed', 'tool.failed', 'tool.cancelled') \
                           AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.tool.callId')) = ? \
                         ORDER BY seq ASC LIMIT ?",
                    )
                    .bind(&segment.session_id)
                    .bind(segment.epoch)
                    .bind(segment.low_exclusive)
                    .bind(segment.high_inclusive)
                    .bind(start_seq)
                    .bind(bound)
                    .bind(&call_id)
                    .bind(remaining)
                    .fetch_all(&mut *conn)
                    .await?;
                    list.extend(transcript_rows(&rows)?);
                }
                if !list.is_empty() {
                    out.insert(call_id, list);
                }
            }
        }
        for list in out.values_mut() {
            list.sort_by_key(|row| row.seq);
        }
        Ok(out)
    }

    /// When the reasoning stream `stream_id` first showed its text before
    /// `settled_seq` (lineage-aware).
    pub async fn thinking_stream_started_at(
        &self,
        session_id: &str,
        epoch: i64,
        stream_id: &str,
        settled_seq: i64,
    ) -> Result<Option<i64>> {
        let mut conn = self.read_pool.acquire().await?;
        let session_cap = session_epoch_cap(&mut conn, session_id).await?;
        let cap = epoch_max_seq(&mut conn, session_id, epoch, session_cap).await?;
        let segments = load_lineage_segments(&mut conn, session_id, epoch, cap).await?;
        let mut turn_start_seq = 0i64;
        for segment in &segments {
            let row = sqlx::query(
                "SELECT CAST(COALESCE(MAX(seq), 0) AS SIGNED) AS n FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? AND seq < ? \
                   AND event_type IN ('turn.started', 'thinking.settled')",
            )
            .bind(&segment.session_id)
            .bind(segment.epoch)
            .bind(segment.low_exclusive)
            .bind(segment.high_inclusive)
            .bind(settled_seq)
            .fetch_one(&mut *conn)
            .await?;
            turn_start_seq = turn_start_seq.max(row.try_get::<i64, _>("n")?);
        }
        for segment in &segments {
            if segment.high_inclusive <= turn_start_seq {
                continue;
            }
            let row = sqlx::query(
                "SELECT `timestamp` FROM session_events FORCE INDEX (PRIMARY) \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? AND seq > ? AND seq < ? \
                   AND event_type = 'thinking.delta' \
                   AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.stream.streamId')) = ? \
                 ORDER BY seq ASC LIMIT 1",
            )
            .bind(&segment.session_id)
            .bind(segment.epoch)
            .bind(segment.low_exclusive)
            .bind(segment.high_inclusive)
            .bind(turn_start_seq)
            .bind(settled_seq)
            .bind(stream_id)
            .fetch_optional(&mut *conn)
            .await?;
            if let Some(row) = row {
                return Ok(Some(row.try_get::<i64, _>("timestamp")?));
            }
        }
        Ok(None)
    }

    /// The highest number a session's turns were given as `turn_<n>`.
    pub async fn max_turn_number(&self, session_id: &str) -> Result<u64> {
        let mut conn = self.read_pool.acquire().await?;
        let session_cap = session_epoch_cap(&mut conn, session_id).await?;
        let mut max = 0u64;
        let mut turn_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
        if let Some((epoch, last_seq)) = session_cap {
            let segments = load_lineage_segments(&mut conn, session_id, epoch, last_seq).await?;
            for segment in &segments {
                let rows = sqlx::query(
                    "SELECT DISTINCT turn_id FROM session_events \
                     WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
                       AND turn_id LIKE 'turn_%'",
                )
                .bind(&segment.session_id)
                .bind(segment.epoch)
                .bind(segment.low_exclusive)
                .bind(segment.high_inclusive)
                .fetch_all(&mut *conn)
                .await?;
                for row in rows {
                    if let Some(id) = row.try_get::<Option<String>, _>("turn_id")? {
                        turn_ids.insert(id);
                    }
                }
            }
        }
        for turn_id in &turn_ids {
            if let Some(number) = turn_id
                .strip_prefix("turn_")
                .and_then(|rest| rest.parse::<u64>().ok())
            {
                max = max.max(number);
            }
        }
        Ok(max)
    }

    /// The last turn number a hub handed out for this session, if one was
    /// stored (see `session_turn_counters`).
    pub async fn get_turn_counter(&self, session_id: &str) -> Result<Option<i64>> {
        let row = sqlx::query("SELECT last_number FROM session_turn_counters WHERE session_id = ?")
            .bind(session_id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row.try_get("last_number")?)),
            None => Ok(None),
        }
    }

    /// Remember the highest turn number handed out for a session.
    pub async fn set_turn_counter(&self, session_id: &str, last_number: i64) -> Result<()> {
        sqlx::query(
            "INSERT INTO session_turn_counters (session_id, last_number, updated_at) \
             VALUES (?, ?, ?) \
             ON DUPLICATE KEY UPDATE \
               last_number = GREATEST(last_number, VALUES(last_number)), \
               updated_at = VALUES(updated_at)",
        )
        .bind(session_id)
        .bind(last_number)
        .bind(crate::store::now_ms())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The `seq` of the newest `thinking.settled` of each named stream.
    pub async fn latest_reasoning_settled_seqs(
        &self,
        session_id: &str,
        epoch: i64,
        stream_ids: &[String],
    ) -> Result<std::collections::HashMap<String, i64>> {
        let mut out = std::collections::HashMap::new();
        if stream_ids.is_empty() {
            return Ok(out);
        }
        let mut conn = self.read_pool.acquire().await?;
        let session_cap = session_epoch_cap(&mut conn, session_id).await?;
        let cap = epoch_max_seq(&mut conn, session_id, epoch, session_cap).await?;
        let segments = load_lineage_segments(&mut conn, session_id, epoch, cap).await?;
        let placeholders = vec!["?"; stream_ids.len()].join(", ");
        for segment in &segments {
            let sql = format!(
                "SELECT JSON_UNQUOTE(JSON_EXTRACT(payload, '$.stream.streamId')) AS stream_id, \
                        CAST(COALESCE(MAX(seq), 0) AS SIGNED) AS n FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
                   AND event_type = 'thinking.settled' \
                   AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.stream.streamId')) IN ({placeholders}) \
                 GROUP BY stream_id"
            );
            let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(&segment.session_id)
                .bind(segment.epoch)
                .bind(segment.low_exclusive)
                .bind(segment.high_inclusive);
            for id in stream_ids {
                query = query.bind(id);
            }
            for row in query.fetch_all(&mut *conn).await? {
                let stream_id: String = row.try_get("stream_id")?;
                let n: i64 = row.try_get("n")?;
                let e = out.entry(stream_id).or_insert(0);
                *e = (*e).max(n);
            }
        }
        Ok(out)
    }

    /// Streams in flight in the session's current epoch: deltas (or a
    /// snapshot) after the latest `turn.started`, not yet settled.
    pub async fn active_streams(&self, session_id: &str, epoch: i64) -> Result<Vec<ActiveStream>> {
        let mut tx = self.read_pool.begin().await?;
        let active = active_streams_in_tx(&mut tx, session_id, epoch).await?;
        tx.commit().await?;
        Ok(active)
    }

    /// Lineage-aware unread counts (`(session_id, epoch, after_seq)` inputs).
    pub async fn count_content_events_after_lineage_batch(
        &self,
        queries: &[(String, i64, i64)],
    ) -> Result<std::collections::HashMap<String, i64>> {
        let mut out = std::collections::HashMap::with_capacity(queries.len());
        if queries.is_empty() {
            return Ok(out);
        }
        let mut conn = self.read_pool.acquire().await?;
        let mut plain: Vec<&(String, i64, i64)> = Vec::new();
        let types = crate::events::content_event_types_sql();
        for chunk in queries.chunks(64) {
            let predicates = vec!["(session_id = ? AND epoch = ?)"; chunk.len()].join(" OR ");
            let cut_sql =
                format!("SELECT session_id, epoch FROM session_epoch_cuts WHERE {predicates}");
            let mut cut_query = sqlx::query(sqlx::AssertSqlSafe(cut_sql));
            for (sid, epoch, _) in chunk {
                cut_query = cut_query.bind(sid).bind(*epoch);
            }
            let cut_set: std::collections::HashSet<(String, i64)> = cut_query
                .fetch_all(&mut *conn)
                .await?
                .iter()
                .map(|row| -> Result<(String, i64)> {
                    Ok((row.try_get("session_id")?, row.try_get("epoch")?))
                })
                .collect::<Result<_>>()?;
            for query in chunk {
                let (sid, epoch, after_seq) = query;
                if !cut_set.contains(&(sid.clone(), *epoch)) {
                    plain.push(query);
                    continue;
                }
                let session_cap = session_epoch_cap(&mut conn, sid).await?;
                let cap = epoch_max_seq(&mut conn, sid, *epoch, session_cap).await?;
                let segments = load_lineage_segments(&mut conn, sid, *epoch, cap).await?;
                let mut total = 0i64;
                for segment in &segments {
                    let lower = (*after_seq).max(segment.low_exclusive);
                    if segment.high_inclusive <= lower {
                        continue;
                    }
                    let sql = format!(
                        "SELECT CAST(COUNT(*) AS SIGNED) FROM session_events \
                         WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
                           AND event_type IN ({types})"
                    );
                    let count: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
                        .bind(&segment.session_id)
                        .bind(segment.epoch)
                        .bind(lower)
                        .bind(segment.high_inclusive)
                        .fetch_one(&mut *conn)
                        .await?;
                    total += count;
                }
                out.insert(sid.clone(), total);
            }
        }
        for chunk in plain.chunks(64) {
            let predicates =
                vec!["(session_id = ? AND epoch = ? AND seq > ?)"; chunk.len()].join(" OR ");
            let sql = format!(
                "SELECT session_id, CAST(COUNT(*) AS SIGNED) AS cnt FROM session_events \
                 WHERE event_type IN ({types}) AND ({predicates}) \
                 GROUP BY session_id"
            );
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql));
            for (sid, epoch, after_seq) in chunk {
                q = q.bind(sid).bind(*epoch).bind(*after_seq);
            }
            for row in q.fetch_all(&mut *conn).await? {
                let sid: String = row.try_get("session_id")?;
                let cnt: i64 = row.try_get("cnt")?;
                out.insert(sid, cnt);
            }
        }
        Ok(out)
    }

    /// Viewport row positions for messages without an event_seq (lineage-aware).
    pub async fn visible_event_positions(
        &self,
        session_id: &str,
        epoch: i64,
    ) -> Result<Vec<(i64, i64)>> {
        let mut conn = self.read_pool.acquire().await?;
        let session_cap = session_epoch_cap(&mut conn, session_id).await?;
        let cap = epoch_max_seq(&mut conn, session_id, epoch, session_cap).await?;
        let segments = load_lineage_segments_if_needed(&mut conn, session_id, epoch, cap).await?;
        let Some(segments) = segments else {
            let rows = sqlx::query(
                "SELECT `timestamp`, seq FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND event_type IN ( \
                   'turn.started', 'turn.ended', 'message.settled', \
                   'thinking.settled', 'tool.started', 'tool.updated', \
                   'tool.output', 'tool.diff', 'tool.completed', 'tool.failed', \
                   'tool.cancelled', 'prompt.queued', 'prompt.consumed', \
                   'prompt.steered', 'prompt.cancelled', 'prompt.requeued') \
                 ORDER BY `timestamp` ASC, seq ASC LIMIT 200000",
            )
            .bind(session_id)
            .bind(epoch)
            .fetch_all(&mut *conn)
            .await?;
            let mut out = Vec::with_capacity(rows.len());
            for row in &rows {
                out.push((
                    row.try_get::<i64, _>("timestamp")?,
                    row.try_get::<i64, _>("seq")?,
                ));
            }
            return Ok(out);
        };
        let mut out = Vec::new();
        for segment in &segments {
            let rows = sqlx::query(
                "SELECT `timestamp`, seq FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? AND event_type IN ( \
                   'turn.started', 'turn.ended', 'message.settled', \
                   'thinking.settled', 'tool.started', 'tool.updated', \
                   'tool.output', 'tool.diff', 'tool.completed', 'tool.failed', \
                   'tool.cancelled', 'prompt.queued', 'prompt.consumed', \
                   'prompt.steered', 'prompt.cancelled', 'prompt.requeued') \
                 ORDER BY `timestamp` ASC, seq ASC LIMIT 200000",
            )
            .bind(&segment.session_id)
            .bind(segment.epoch)
            .bind(segment.low_exclusive)
            .bind(segment.high_inclusive)
            .fetch_all(&mut *conn)
            .await?;
            for row in &rows {
                out.push((
                    row.try_get::<i64, _>("timestamp")?,
                    row.try_get::<i64, _>("seq")?,
                ));
            }
        }
        out.sort_by_key(|(ts, seq)| (*ts, *seq));
        out.truncate(200_000);
        Ok(out)
    }

    /// Logical event timestamp of the highest seq `<= cap` in
    /// `(session_id, epoch)` via lineage (used by fork/rewind boundaries).
    pub async fn logical_event_timestamp_upto(
        &self,
        session_id: &str,
        epoch: i64,
        cap: i64,
    ) -> Result<Option<i64>> {
        let mut conn = self.read_pool.acquire().await?;
        let segments = load_lineage_segments(&mut conn, session_id, epoch, cap).await?;
        for segment in segments.iter().rev() {
            let row = sqlx::query(
                "SELECT `timestamp` FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
                 ORDER BY seq DESC LIMIT 1",
            )
            .bind(&segment.session_id)
            .bind(segment.epoch)
            .bind(segment.low_exclusive)
            .bind(segment.high_inclusive)
            .fetch_optional(&mut *conn)
            .await?;
            if let Some(row) = row {
                return Ok(Some(row.try_get("timestamp")?));
            }
        }
        Ok(None)
    }
}

/// Fold physical rows of a `list_transcript_*` read into transcript rows.
fn transcript_rows(rows: &[sqlx::mysql::MySqlRow]) -> Result<Vec<TranscriptEventRow>> {
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let payload: String = row.try_get("payload")?;
        out.push(TranscriptEventRow {
            seq: row.try_get("seq")?,
            timestamp: row.try_get("timestamp")?,
            event_type: row.try_get("event_type")?,
            payload: serde_json::from_str(&payload)?,
        });
    }
    Ok(out)
}

/// Fetch logical events across segments. `after` exclusive, `before`
/// exclusive, ascending or descending, up to `limit`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn fetch_events_paginated(
    conn: &mut sqlx::MySqlConnection,
    session_id: &str,
    epoch: i64,
    segments: &[LineageSegment],
    after: i64,
    before: Option<i64>,
    ascending: bool,
    limit: i64,
) -> Result<Vec<BerryEvent>> {
    let mut out = Vec::new();
    let ordered: Vec<&LineageSegment> = if ascending {
        segments.iter().collect()
    } else {
        segments.iter().rev().collect()
    };
    for segment in ordered {
        if out.len() as i64 >= limit {
            break;
        }
        let remaining = limit - out.len() as i64;
        let lower = after.max(segment.low_exclusive);
        if segment.high_inclusive <= lower || before.is_some_and(|b| lower >= b) {
            continue;
        }
        let sql = format!(
            "SELECT {EVENT_COLUMNS} FROM session_events \
             WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
               AND (? IS NULL OR seq < ?) \
             ORDER BY seq {} LIMIT ?",
            if ascending { "ASC" } else { "DESC" }
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&segment.session_id)
            .bind(segment.epoch)
            .bind(lower)
            .bind(segment.high_inclusive)
            .bind(before)
            .bind(before)
            .bind(remaining)
            .fetch_all(&mut *conn)
            .await?;
        for row in &rows {
            out.push(segment.map_event(row, session_id, epoch)?);
        }
    }
    Ok(out)
}

/// Lineage-aware active streams (used by `read_consistent_snapshot`).
pub(crate) async fn active_streams_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
    epoch: i64,
) -> Result<Vec<ActiveStream>> {
    const MAX_ACTIVE_BASELINE_CHARS: usize = 2_000_000;
    let conn = &mut **tx;
    let session_cap = session_epoch_cap(conn, session_id).await?;
    let cap = epoch_max_seq(conn, session_id, epoch, session_cap).await?;
    let segments = load_lineage_segments(conn, session_id, epoch, cap).await?;
    let mut boundary: Option<(i64, String)> = None;
    for segment in segments.iter().rev() {
        let row = sqlx::query(
            "SELECT seq, event_type FROM session_events \
             WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
               AND event_type IN ('turn.started','turn.ended') \
             ORDER BY seq DESC LIMIT 1",
        )
        .bind(&segment.session_id)
        .bind(segment.epoch)
        .bind(segment.low_exclusive)
        .bind(segment.high_inclusive)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some(row) = row {
            boundary = Some((row.try_get("seq")?, row.try_get("event_type")?));
            break;
        }
    }
    let Some((start_seq, boundary_type)) = boundary else {
        return Ok(Vec::new());
    };
    if boundary_type != "turn.started" {
        return Ok(Vec::new());
    }
    let mut rows: Vec<(i64, Option<String>, String)> = Vec::new();
    for segment in &segments {
        if rows.len() >= 2000 {
            break;
        }
        let lower = start_seq.max(segment.low_exclusive);
        if segment.high_inclusive <= lower {
            continue;
        }
        let remaining = (2000 - rows.len()) as i64;
        let sql_rows = sqlx::query(
            "SELECT seq, turn_id, payload FROM session_events \
             WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? AND event_type IN ( \
               'message.delta','thinking.delta','message.snapshot','thinking.snapshot', \
               'message.settled','thinking.settled') \
             ORDER BY seq ASC LIMIT ?",
        )
        .bind(&segment.session_id)
        .bind(segment.epoch)
        .bind(lower)
        .bind(segment.high_inclusive)
        .bind(remaining)
        .fetch_all(&mut *conn)
        .await?;
        for row in &sql_rows {
            rows.push((
                row.try_get("seq")?,
                row.try_get("turn_id")?,
                row.try_get("payload")?,
            ));
        }
    }
    let mut streams: Vec<ActiveStream> = Vec::new();
    let mut positions: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for (seq, turn_id, raw) in rows {
        let payload: BerryEventPayload = match serde_json::from_str(&raw) {
            Ok(payload) => payload,
            Err(_) => continue,
        };
        match payload {
            BerryEventPayload::MessageDelta { stream, delta, .. }
            | BerryEventPayload::ThinkingDelta { stream, delta, .. } => {
                let index = match positions.get(&stream.stream_id) {
                    Some(index) => *index,
                    None => {
                        positions.insert(stream.stream_id.clone(), streams.len());
                        streams.push(ActiveStream {
                            stream_id: stream.stream_id.clone(),
                            kind: stream.kind,
                            text: String::new(),
                            offset: 0,
                            turn_id: turn_id.clone(),
                            seq,
                        });
                        streams.len() - 1
                    }
                };
                let entry = &mut streams[index];
                entry.kind = stream.kind;
                entry.text.push_str(&delta);
                entry.seq = seq;
                if entry.turn_id.is_none() {
                    entry.turn_id = turn_id.clone();
                }
            }
            BerryEventPayload::MessageSnapshot { stream, text, .. }
            | BerryEventPayload::ThinkingSnapshot { stream, text, .. } => {
                let index = match positions.get(&stream.stream_id) {
                    Some(index) => *index,
                    None => {
                        positions.insert(stream.stream_id.clone(), streams.len());
                        streams.push(ActiveStream {
                            stream_id: stream.stream_id.clone(),
                            kind: stream.kind,
                            text: String::new(),
                            offset: 0,
                            turn_id: turn_id.clone(),
                            seq,
                        });
                        streams.len() - 1
                    }
                };
                let entry = &mut streams[index];
                entry.kind = stream.kind;
                entry.text = text;
                entry.seq = seq;
                if entry.turn_id.is_none() {
                    entry.turn_id = turn_id.clone();
                }
            }
            BerryEventPayload::MessageSettled { stream, .. }
            | BerryEventPayload::ThinkingSettled { stream, .. } => {
                if let Some(index) = positions.remove(&stream.stream_id) {
                    streams[index].seq = -1;
                }
            }
            _ => {}
        }
    }
    let mut active: Vec<ActiveStream> = streams
        .into_iter()
        .filter(|stream| stream.seq >= 0)
        .filter_map(|mut stream| {
            let chars = stream.text.chars().count();
            if chars > MAX_ACTIVE_BASELINE_CHARS {
                return None;
            }
            stream.offset = chars as u64;
            (!stream.text.is_empty()).then_some(stream)
        })
        .collect();
    active.sort_by_key(|stream| stream.seq);
    Ok(active)
}

/// One stream still in flight at the end of a session's current epoch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveStream {
    pub stream_id: String,
    pub kind: StreamKind,
    pub text: String,
    pub offset: u64,
    pub turn_id: Option<String>,
    pub seq: i64,
}

/// Which transcript-building events a [`Store::list_transcript_events`] read
/// asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TranscriptKinds {
    Tools,
    ReasoningSettled,
    Notices,
    Artifacts,
}

impl TranscriptKinds {
    fn sql(self) -> (&'static str, &'static str) {
        match self {
            Self::Tools => (
                "('tool.started', 'tool.updated', 'tool.output', 'tool.diff', 'tool.completed', \
                 'tool.failed', 'tool.cancelled')",
                "",
            ),
            Self::ReasoningSettled => ("('thinking.settled')", ""),
            Self::Notices => (
                "('notice')",
                " AND JSON_EXTRACT(payload, '$.inTranscript') = true",
            ),
            Self::Artifacts => ("('artifact.file', 'artifact.image')", ""),
        }
    }
}

/// One event of a transcript read.
#[derive(Debug, Clone)]
pub struct TranscriptEventRow {
    pub seq: i64,
    pub timestamp: i64,
    pub event_type: String,
    pub payload: serde_json::Value,
}
