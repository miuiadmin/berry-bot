//! Connection-level logical event helpers shared by fork/rewind, projection
//! rebuild and snapshot reads (Berry 2.2 `W1-03`).

use berry_protocol::BerryEvent;
use sqlx::{MySqlConnection, Row};

use crate::Result;
use crate::lineage::{load_lineage_segments, load_lineage_segments_if_needed};
use crate::lineage_events::fetch_events_paginated;

/// Fetch logical events of `(session_id, epoch)` with `seq > after_excl`,
/// capped at `cap`, ascending or descending. Returns `None` when the epoch
/// has no lineage (caller runs the direct physical SQL / reads).
pub(crate) async fn list_events_between_in_conn(
    conn: &mut MySqlConnection,
    session_id: &str,
    epoch: i64,
    cap: i64,
    after_excl: i64,
    limit: i64,
    ascending: bool,
) -> Result<Option<Vec<BerryEvent>>> {
    let Some(segments) =
        load_lineage_segments_if_needed(&mut *conn, session_id, epoch, cap).await?
    else {
        return Ok(None);
    };
    if segments.is_empty() {
        return Ok(Some(Vec::new()));
    }
    Ok(Some(
        fetch_events_paginated(
            &mut *conn, session_id, epoch, &segments, after_excl, None, ascending, limit,
        )
        .await?,
    ))
}

/// Timestamp of the last logical event at seq `<= cap` in `(session, epoch)`.
pub(crate) async fn timestamp_upto_in_conn(
    conn: &mut MySqlConnection,
    session_id: &str,
    epoch: i64,
    cap: i64,
) -> Result<Option<i64>> {
    let segments = load_lineage_segments(&mut *conn, session_id, epoch, cap).await?;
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

/// Highest seq of a conversation-content event at or before `cap` in the
/// logical epoch.
pub(crate) async fn max_content_seq_upto_in_conn(
    conn: &mut MySqlConnection,
    session_id: &str,
    epoch: i64,
    cap: i64,
) -> Result<i64> {
    let segments = load_lineage_segments(&mut *conn, session_id, epoch, cap).await?;
    let content_types = crate::events::content_event_types_sql();
    let sql = format!(
        "SELECT CAST(COALESCE(MAX(seq), 0) AS SIGNED) FROM session_events \
         WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
           AND event_type IN ({content_types})"
    );
    let mut max = 0i64;
    for segment in &segments {
        let row = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.clone()))
            .bind(&segment.session_id)
            .bind(segment.epoch)
            .bind(segment.low_exclusive)
            .bind(segment.high_inclusive)
            .fetch_one(&mut *conn)
            .await?;
        max = max.max(row);
    }
    Ok(max)
}

/// Number of logical events at seq `<= cap` in `(session, epoch)`.
pub(crate) async fn count_events_upto_in_conn(
    conn: &mut MySqlConnection,
    session_id: &str,
    epoch: i64,
    cap: i64,
) -> Result<i64> {
    let segments = load_lineage_segments(&mut *conn, session_id, epoch, cap).await?;
    let mut total = 0i64;
    for segment in &segments {
        let count: i64 = sqlx::query_scalar(
            "SELECT CAST(COUNT(*) AS SIGNED) FROM session_events \
             WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ?",
        )
        .bind(&segment.session_id)
        .bind(segment.epoch)
        .bind(segment.low_exclusive)
        .bind(segment.high_inclusive)
        .fetch_one(&mut *conn)
        .await?;
        total += count;
    }
    Ok(total)
}

/// Find the logical event at `seq` in `(session, epoch)` capped at `cap`.
pub(crate) async fn event_at_seq_in_conn(
    conn: &mut MySqlConnection,
    session_id: &str,
    epoch: i64,
    cap: i64,
    seq: i64,
) -> Result<Option<BerryEvent>> {
    let segments = load_lineage_segments(&mut *conn, session_id, epoch, cap).await?;
    for segment in &segments {
        if seq <= segment.low_exclusive || seq > segment.high_inclusive {
            continue;
        }
        let row = sqlx::query(
            "SELECT event_id, schema_version, session_id, turn_id, epoch, seq, `timestamp`, \
                    source_seq, ingested_at, source_json, channel, origin, parent_event_id, \
                    correlation_id, payload \
             FROM session_events WHERE session_id = ? AND epoch = ? AND seq = ?",
        )
        .bind(&segment.session_id)
        .bind(segment.epoch)
        .bind(seq)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some(row) = row {
            return Ok(Some(segment.map_event(&row, session_id, epoch)?));
        }
    }
    Ok(None)
}
