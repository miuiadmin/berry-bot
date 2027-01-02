//! Logical epoch lineage (`session_epoch_cuts`) resolver (Berry 2.2 `W1-03`).
//!
//! Fork and rewind no longer copy historical events into a new session/epoch.
//! Instead an epoch records one pointer in `session_epoch_cuts`:
//! `(session_id, epoch) -> (parent_session_id, parent_epoch, cutoff_seq)`.
//! The logical current epoch is the ancestor prefix `seq <= cutoff_seq`
//! stitched ahead of the epoch's own physical rows `seq > cutoff_seq`.
//!
//! Old builds physically copied the prefix and still wrote a cut pointer. Such
//! a legacy epoch holds physical rows at `seq <= cutoff_seq`; lineage walking
//! stops there and treats its own rows as the complete log, so old data keeps
//! reading exactly as before.
//!
//! Reads map every inherited row onto the requesting session/epoch and mark
//! it `origin = replay`; a same-session rewind additionally re-keys the event
//! id with the new epoch (`<id>:r<epoch>`), matching the old physical replay
//! id contract so event ids stayed unique per session.

use std::collections::HashSet;

use berry_protocol::{BerryEvent, Origin};
use sha2::{Digest, Sha256};
use sqlx::mysql::MySqlRow;
use sqlx::{MySqlConnection, Row};

use crate::Result;

/// One physical `(session_id, epoch, seq)` slice of a logical epoch.
#[derive(Debug, Clone)]
pub(crate) struct LineageSegment {
    pub session_id: String,
    pub epoch: i64,
    /// Inclusive lower bound excluded from the slice (`seq > low_exclusive`).
    pub low_exclusive: i64,
    /// Inclusive upper bound (`seq <= high_inclusive`).
    pub high_inclusive: i64,
    /// Same-session rewind epochs whose `replayed_id` transformation applies,
    /// in application order (oldest hop first).
    pub rekey_epochs: Vec<i64>,
    /// True when the rows come from an ancestor epoch and read as `replay`.
    pub inherited: bool,
    /// Timestamp of the cut that makes the segment inherited, mirroring the
    /// old physical replay's `ingested_at = now` for copied history.
    pub ingested_at_override: Option<i64>,
}

/// The id a copied event takes when replayed into a later epoch of the same
/// session: the epoch is appended after as much of the original id as the
/// column has room for.
pub(crate) fn replayed_id(event_id: &str, epoch: i64) -> String {
    /// `session_events.event_id` is `VARCHAR(128)`.
    const EVENT_ID_MAX: usize = 128;
    let suffix = format!(":r{epoch}");
    if event_id.len() + suffix.len() <= EVENT_ID_MAX {
        return format!("{event_id}{suffix}");
    }
    const DIGEST_CHARS: usize = 12;
    let keep = char_boundary_at_most(event_id, EVENT_ID_MAX - DIGEST_CHARS - 1);
    let digest = hex::encode(Sha256::digest(format!("{epoch}:{event_id}").as_bytes()));
    format!("{}:{}", &event_id[..keep], &digest[..DIGEST_CHARS])
}

/// The largest char boundary of `text` that is at most `max` bytes.
fn char_boundary_at_most(text: &str, max: usize) -> usize {
    let mut end = text.len().min(max);
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    end
}

impl LineageSegment {
    /// Map one physical row into the requesting logical session/epoch.
    pub(crate) fn map_event(
        &self,
        row: &MySqlRow,
        target_session_id: &str,
        target_epoch: i64,
    ) -> Result<BerryEvent> {
        let mut event = crate::events::row_to_event(row)?;
        event.session_id = target_session_id.to_string();
        event.epoch = Some(target_epoch);
        if self.inherited {
            event.origin = Some(Origin::Replay);
            if let Some(at) = self.ingested_at_override {
                event.ingested_at = Some(at);
            }
        }
        for epoch in &self.rekey_epochs {
            event.event_id = replayed_id(&event.event_id, *epoch);
        }
        Ok(event)
    }

    /// Whether the logical event id is a transformation of `physical_id`.
    pub(crate) fn logical_id_is(&self, physical_id: &str, logical_id: &str) -> bool {
        let mut id = physical_id.to_string();
        for epoch in &self.rekey_epochs {
            id = replayed_id(&id, *epoch);
        }
        id == logical_id
    }

    /// Candidate physical event id that maps to `logical_id`, if the rewind
    /// suffixes can be reversed.
    pub(crate) fn physical_id_candidate(&self, logical_id: &str) -> Option<String> {
        if self.rekey_epochs.is_empty() {
            return Some(logical_id.to_string());
        }
        let mut id = logical_id.to_string();
        for epoch in self.rekey_epochs.iter().rev() {
            let suffix = format!(":r{epoch}");
            id = id.strip_suffix(&suffix)?.to_string();
        }
        Some(id)
    }
}

/// Load the parent cut pointer of one `(session_id, epoch)`.
pub(crate) async fn load_epoch_cut(
    conn: &mut MySqlConnection,
    session_id: &str,
    epoch: i64,
) -> Result<Option<(String, i64, i64, i64)>> {
    let row = sqlx::query(
        "SELECT parent_session_id, parent_epoch, cutoff_seq, created_at \
         FROM session_epoch_cuts WHERE session_id = ? AND epoch = ? LIMIT 1",
    )
    .bind(session_id)
    .bind(epoch)
    .fetch_optional(&mut *conn)
    .await?;
    match row {
        Some(row) => Ok(Some((
            row.try_get("parent_session_id")?,
            row.try_get("parent_epoch")?,
            row.try_get("cutoff_seq")?,
            row.try_get("created_at")?,
        ))),
        None => Ok(None),
    }
}

/// Whether `(session_id, epoch)` holds physically copied rows at or before
/// `cutoff` (legacy fork/rewind data written by an older hub).
async fn has_copied_prefix(
    conn: &mut MySqlConnection,
    session_id: &str,
    epoch: i64,
    cutoff: i64,
) -> Result<bool> {
    if cutoff <= 0 {
        return Ok(false);
    }
    let found: i64 = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM session_events \
         WHERE session_id = ? AND epoch = ? AND seq <= ? LIMIT 1)",
    )
    .bind(session_id)
    .bind(epoch)
    .bind(cutoff)
    .fetch_one(&mut *conn)
    .await?;
    Ok(found != 0)
}

/// A resolved logical epoch: physical slices in ascending logical seq order.
struct Node {
    session_id: String,
    epoch: i64,
    /// Cutoff when the ancestor prefix is resolved logically; `None` when the
    /// node's physical rows are self-contained (root, legacy copy, or stop).
    cut: Option<i64>,
    cap: i64,
}

/// Resolve `(session_id, epoch)` into lineage segments with logical seq capped
/// at `cap`. Returns `None` when the epoch carries no zero-copy lineage (no cut
/// row, or a legacy copied prefix): callers can take the direct SQL path.
pub(crate) async fn load_lineage_segments_if_needed(
    conn: &mut MySqlConnection,
    session_id: &str,
    epoch: i64,
    cap: i64,
) -> Result<Option<Vec<LineageSegment>>> {
    let mut nodes: Vec<Node> = Vec::new();
    let mut visited: HashSet<(String, i64)> = HashSet::new();
    visited.insert((session_id.to_string(), epoch));
    let mut cur_sid = session_id.to_string();
    let mut cur_epoch = epoch;
    let mut cur_cap = cap;
    let mut root_cut_at: Option<i64> = None;
    loop {
        let Some((parent_sid, parent_epoch, cutoff, cut_at)) =
            load_epoch_cut(&mut *conn, &cur_sid, cur_epoch).await?
        else {
            if nodes.is_empty() {
                return Ok(None);
            }
            nodes.push(Node {
                session_id: cur_sid,
                epoch: cur_epoch,
                cut: None,
                cap: cur_cap,
            });
            break;
        };
        if has_copied_prefix(&mut *conn, &cur_sid, cur_epoch, cutoff).await?
            || visited.contains(&(parent_sid.clone(), parent_epoch))
            || nodes.len() >= 32
        {
            if nodes.is_empty() {
                // Legacy physically copied epoch (or malformed self cut): the
                // direct physical read is already the complete logical log.
                return Ok(None);
            }
            nodes.push(Node {
                session_id: cur_sid,
                epoch: cur_epoch,
                cut: None,
                cap: cur_cap,
            });
            break;
        }
        if nodes.is_empty() {
            root_cut_at = Some(cut_at);
        }
        nodes.push(Node {
            session_id: cur_sid,
            epoch: cur_epoch,
            cut: Some(cutoff),
            cap: cur_cap,
        });
        visited.insert((parent_sid.clone(), parent_epoch));
        cur_sid = parent_sid;
        cur_epoch = parent_epoch;
        cur_cap = cur_cap.min(cutoff);
    }

    let mut segments: Vec<LineageSegment> = Vec::with_capacity(nodes.len());
    for (pos, node) in nodes.iter().enumerate().rev() {
        let low = node.cut.unwrap_or(0);
        if node.cap <= low {
            continue;
        }
        let mut rekey_epochs = Vec::new();
        // Same-session rewind hops from the node toward the requested epoch
        // re-key its event ids, oldest hop first.
        for j in (0..pos).rev() {
            if nodes[j].cut.is_some() && nodes[j].session_id == nodes[j + 1].session_id {
                rekey_epochs.push(nodes[j].epoch);
            }
        }
        let inherited = pos != 0;
        segments.push(LineageSegment {
            session_id: node.session_id.clone(),
            epoch: node.epoch,
            low_exclusive: if node.cut.is_some() { low } else { 0 },
            high_inclusive: node.cap,
            rekey_epochs,
            inherited,
            ingested_at_override: if inherited { root_cut_at } else { None },
        });
    }
    if segments.is_empty() {
        // Logical epoch is empty (e.g. fork/rewind to seq 0). Return an empty
        // segment list rather than falling back to physical rows.
        return Ok(Some(Vec::new()));
    }
    Ok(Some(segments))
}

/// Resolve unconditionally: a non-lineaged epoch yields one self-contained
/// segment over its own physical rows (`seq > 0 AND seq <= cap`).
pub(crate) async fn load_lineage_segments(
    conn: &mut MySqlConnection,
    session_id: &str,
    epoch: i64,
    cap: i64,
) -> Result<Vec<LineageSegment>> {
    if let Some(segments) =
        load_lineage_segments_if_needed(&mut *conn, session_id, epoch, cap).await?
    {
        return Ok(segments);
    }
    Ok(vec![LineageSegment {
        session_id: session_id.to_string(),
        epoch,
        low_exclusive: 0,
        high_inclusive: cap,
        rekey_epochs: Vec::new(),
        inherited: false,
        ingested_at_override: None,
    }])
}

/// Logical maximum seq of `(session_id, epoch)` from its head row, physical
/// rows, or cut pointer, falling back to `session.last_seq` for the current
/// epoch.
pub(crate) async fn epoch_max_seq(
    conn: &mut MySqlConnection,
    session_id: &str,
    epoch: i64,
    session_epoch: Option<(i64, i64)>,
) -> Result<i64> {
    if let Some((cur_epoch, last_seq)) = session_epoch
        && cur_epoch == epoch
    {
        return Ok(last_seq);
    }
    let head: Option<i64> = sqlx::query_scalar(
        "SELECT last_seq FROM session_event_heads WHERE session_id = ? AND epoch = ?",
    )
    .bind(session_id)
    .bind(epoch)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(last_seq) = head {
        return Ok(last_seq);
    }
    let physical: i64 = sqlx::query_scalar(
        "SELECT CAST(COALESCE(MAX(seq), 0) AS SIGNED) FROM session_events \
         WHERE session_id = ? AND epoch = ?",
    )
    .bind(session_id)
    .bind(epoch)
    .fetch_one(&mut *conn)
    .await?;
    if physical > 0 {
        return Ok(physical);
    }
    if let Some((_, _, cutoff, _)) = load_epoch_cut(&mut *conn, session_id, epoch).await? {
        return Ok(cutoff);
    }
    Ok(0)
}

/// Fetch `(epoch, last_seq)` of a session for [`epoch_max_seq`].
pub(crate) async fn session_epoch_cap(
    conn: &mut MySqlConnection,
    session_id: &str,
) -> Result<Option<(i64, i64)>> {
    let row = sqlx::query("SELECT epoch, last_seq FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_optional(&mut *conn)
        .await?;
    match row {
        Some(row) => Ok(Some((row.try_get("epoch")?, row.try_get("last_seq")?))),
        None => Ok(None),
    }
}

/// Count how many logical events of `(session_id, epoch)` with `seq <= cap`
/// have an id matching `logical_id`.
pub(crate) async fn find_lineaged_event_by_id(
    conn: &mut MySqlConnection,
    session_id: &str,
    epoch: i64,
    cap: i64,
    logical_id: &str,
) -> Result<Option<(i64, i64, i64, String, String)>> {
    let segments = load_lineage_segments_if_needed(&mut *conn, session_id, epoch, cap).await?;
    let Some(segments) = segments else {
        return Ok(None);
    };
    for segment in &segments {
        let Some(candidate) = segment.physical_id_candidate(logical_id) else {
            continue;
        };
        let row = sqlx::query(
            "SELECT event_id, seq, ingested_at, event_type, payload, event_id \
             FROM session_events \
             WHERE session_id = ? AND epoch = ? AND event_id = ? \
               AND seq > ? AND seq <= ? LIMIT 1",
        )
        .bind(&segment.session_id)
        .bind(segment.epoch)
        .bind(&candidate)
        .bind(segment.low_exclusive)
        .bind(segment.high_inclusive)
        .fetch_optional(&mut *conn)
        .await?;
        let Some(row) = row else {
            continue;
        };
        let physical_id: String = row.try_get("event_id")?;
        if !segment.logical_id_is(&physical_id, logical_id) {
            continue;
        }
        let seq: i64 = row.try_get("seq")?;
        let mut ingested_at: i64 = row.try_get("ingested_at")?;
        if segment.inherited
            && let Some(at) = segment.ingested_at_override
        {
            ingested_at = at;
        }
        let event_type: String = row.try_get("event_type")?;
        let payload: String = row.try_get("payload")?;
        return Ok(Some((epoch, seq, ingested_at, event_type, payload)));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewind_rekeying_matches_the_physical_replay_id_contract() {
        assert_eq!(replayed_id("evt-1", 1), "evt-1:r1");
        // A same-session rewind chain composes left-to-right, and reversing
        // the suffixes recovers the physical id.
        let mut id = "evt-1".to_string();
        id = replayed_id(&id, 1);
        id = replayed_id(&id, 2);
        assert_eq!(id, "evt-1:r1:r2");
        let segment = LineageSegment {
            session_id: "s".into(),
            epoch: 0,
            low_exclusive: 0,
            high_inclusive: 10,
            rekey_epochs: vec![1, 2],
            inherited: true,
            ingested_at_override: Some(42),
        };
        assert!(segment.logical_id_is("evt-1", "evt-1:r1:r2"));
        assert!(!segment.logical_id_is("evt-1", "evt-1:r1"));
        assert_eq!(
            segment.physical_id_candidate("evt-1:r1:r2").as_deref(),
            Some("evt-1")
        );
        assert!(segment.physical_id_candidate("evt-1").is_none());
    }

    #[test]
    fn long_non_ascii_ids_keep_char_boundaries_and_stay_distinct() {
        let id = "事件".repeat(60);
        let rekeyed = replayed_id(&id, 7);
        assert!(rekeyed.len() <= 128);
        assert!(rekeyed.is_char_boundary(rekeyed.len()));
        assert_ne!(rekeyed, replayed_id(&id, 8));
        assert!(rekeyed.contains(":"));
    }
}
