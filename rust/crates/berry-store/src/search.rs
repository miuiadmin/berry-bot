//! Full-text search over `message_search` (MySQL InnoDB FULLTEXT with the
//! ngram parser) and substring search over session metadata (tag / title).
//!
//! The index table is a derived projection of `messages.content`:
//! [`Store::insert_message`](crate::Store::insert_message) keeps it in sync
//! transactionally, and [`Store::backfill_message_search`] rebuilds it from
//! existing `messages` rows (idempotent, for legacy data).

use serde_json::Value;
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::messages::{extract_searchable_text, write_search_row};
use crate::models::{MessageSearchHit, SessionRow};
use crate::sessions::{SESSION_COLUMNS, row_to_session};
use crate::{Result, Store};

/// Context characters kept on each side of the matched keyword in a snippet.
const SNIPPET_CONTEXT_CHARS: usize = 40;
/// Fallback snippet length (characters) when the exact query term is absent.
const SNIPPET_FALLBACK_CHARS: usize = 80;

/// Escape MySQL LIKE wildcards (`\`, `%`, `_`) so the query is matched as a
/// literal substring. Pair with `LIKE ? ESCAPE '\\'`.
fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for c in input.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '%' => out.push_str("\\%"),
            '_' => out.push_str("\\_"),
            _ => out.push(c),
        }
    }
    out
}

/// Case-insensitive char-level substring search (ASCII case folding; CJK and
/// other caseless scripts compare equal).
fn find_term_chars(haystack: &[char], term: &[char]) -> Option<usize> {
    if term.is_empty() || term.len() > haystack.len() {
        return None;
    }
    (0..=haystack.len() - term.len()).find(|&start| {
        haystack[start..start + term.len()]
            .iter()
            .zip(term.iter())
            .all(|(h, t)| h.to_lowercase().eq(t.to_lowercase()))
    })
}

/// Build a plain-text snippet around the earliest occurrence of any query
/// term: ~40 characters of context on each side (with `…` ellipses when the
/// text was truncated). When no term occurs verbatim, take the first 80
/// characters instead.
fn make_snippet(text: &str, query: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut best: Option<(usize, usize)> = None;
    for term in query.split_whitespace() {
        let term_chars: Vec<char> = term.chars().collect();
        if let Some(pos) = find_term_chars(&chars, &term_chars)
            && best.is_none_or(|(start, _)| pos < start)
        {
            best = Some((pos, term_chars.len()));
        }
    }
    match best {
        Some((pos, len)) => {
            let start = pos.saturating_sub(SNIPPET_CONTEXT_CHARS);
            let end = (pos + len + SNIPPET_CONTEXT_CHARS).min(chars.len());
            let mut snippet = String::new();
            if start > 0 {
                snippet.push('…');
            }
            snippet.extend(&chars[start..end]);
            if end < chars.len() {
                snippet.push('…');
            }
            snippet
        }
        None => {
            let end = chars.len().min(SNIPPET_FALLBACK_CHARS);
            let mut snippet: String = chars[..end].iter().collect();
            if chars.len() > SNIPPET_FALLBACK_CHARS {
                snippet.push('…');
            }
            snippet
        }
    }
}

fn row_to_hit(row: &MySqlRow, query: &str) -> Result<MessageSearchHit> {
    let text: String = row.try_get("text")?;
    Ok(MessageSearchHit {
        session_id: row.try_get("session_id")?,
        message_id: row.try_get("message_id")?,
        seq: row.try_get("seq")?,
        role: row.try_get("role")?,
        snippet: make_snippet(&text, query),
        created_at: row.try_get("created_at")?,
        session_tag: row.try_get("session_tag")?,
        session_title: row.try_get("session_title")?,
    })
}

impl Store {
    /// Rebuild the `message_search` index from every `messages` row. Existing
    /// index rows are cleared first, then each message with extractable text
    /// is upserted. Idempotent; returns the number of indexed rows.
    pub async fn backfill_message_search(&self) -> Result<i64> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM message_search")
            .execute(&mut *tx)
            .await?;
        let rows = sqlx::query("SELECT id, session_id, seq, content FROM messages")
            .fetch_all(&mut *tx)
            .await?;
        let mut indexed: i64 = 0;
        for row in rows {
            let id: String = row.try_get("id")?;
            let session_id: String = row.try_get("session_id")?;
            let seq: i64 = row.try_get("seq")?;
            let content_raw: String = row.try_get("content")?;
            let content: Value = serde_json::from_str(&content_raw)?;
            let text = extract_searchable_text(&content);
            if text.is_empty() {
                continue;
            }
            write_search_row(&mut tx, &session_id, &id, seq, &text).await?;
            indexed += 1;
        }
        tx.commit().await?;
        Ok(indexed)
    }

    /// Full-text search over indexed message text.
    ///
    /// - `session_id`: restrict to one session when provided;
    /// - `namespace`: restrict through `sessions.namespace` when provided
    ///   (`None` = all namespaces, used for Admin callers);
    /// - `limit`: clamped to `1..=500`.
    ///
    /// Uses MySQL `MATCH ... AGAINST (... IN NATURAL LANGUAGE MODE)` over the
    /// ngram FULLTEXT index, ordered by relevance then recency.
    pub async fn search_messages(
        &self,
        query: &str,
        session_id: Option<&str>,
        namespace: Option<&str>,
        limit: i64,
    ) -> Result<Vec<MessageSearchHit>> {
        let query = query.trim();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let limit = limit.clamp(1, 500);
        let mut sql = String::from(
            "SELECT ms.session_id, ms.message_id, ms.seq, m.role, m.created_at, ms.text, \
                    s.tag AS session_tag, s.title AS session_title, \
                    MATCH(ms.text) AGAINST(? IN NATURAL LANGUAGE MODE) AS score \
             FROM message_search ms \
             JOIN messages m ON m.id = ms.message_id AND m.session_id = ms.session_id \
             JOIN sessions s ON s.id = ms.session_id \
             WHERE MATCH(ms.text) AGAINST(? IN NATURAL LANGUAGE MODE)",
        );
        if session_id.is_some() {
            sql.push_str(" AND ms.session_id = ?");
        }
        if namespace.is_some() {
            sql.push_str(" AND s.namespace = ?");
        }
        sql.push_str(" ORDER BY score DESC, m.created_at DESC, m.id ASC LIMIT ?");

        let mut q = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(query)
            .bind(query);
        if let Some(session_id) = session_id {
            q = q.bind(session_id);
        }
        if let Some(namespace) = namespace {
            q = q.bind(namespace);
        }
        let q = q.bind(limit);
        let rows = q.fetch_all(&self.read_pool).await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(row_to_hit(row, query)?);
        }
        Ok(out)
    }

    /// Paginated full-text message search (`WB-P16`): returns `(hits, has_more)`.
    pub async fn search_messages_paged(
        &self,
        query: &str,
        session_id: Option<&str>,
        namespace: Option<&str>,
        limit: i64,
        offset: i64,
    ) -> Result<(Vec<MessageSearchHit>, bool)> {
        let query = query.trim();
        if query.is_empty() {
            return Ok((Vec::new(), false));
        }
        let limit = limit.clamp(1, 500);
        let offset = offset.max(0);
        let fetch = limit.saturating_add(1);
        let mut sql = String::from(
            "SELECT ms.session_id, ms.message_id, ms.seq, m.role, m.created_at, ms.text, \
                    s.tag AS session_tag, s.title AS session_title, \
                    MATCH(ms.text) AGAINST(? IN NATURAL LANGUAGE MODE) AS score \
             FROM message_search ms \
             JOIN messages m ON m.id = ms.message_id AND m.session_id = ms.session_id \
             JOIN sessions s ON s.id = ms.session_id \
             WHERE MATCH(ms.text) AGAINST(? IN NATURAL LANGUAGE MODE)",
        );
        if session_id.is_some() {
            sql.push_str(" AND ms.session_id = ?");
        }
        if namespace.is_some() {
            sql.push_str(" AND s.namespace = ?");
        }
        sql.push_str(" ORDER BY score DESC, m.created_at DESC, m.id ASC LIMIT ? OFFSET ?");

        let mut q = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(query)
            .bind(query);
        if let Some(session_id) = session_id {
            q = q.bind(session_id);
        }
        if let Some(namespace) = namespace {
            q = q.bind(namespace);
        }
        let q = q.bind(fetch).bind(offset);
        let rows = q.fetch_all(&self.read_pool).await?;
        let has_more = (rows.len() as i64) > limit;
        let mut out = Vec::with_capacity(rows.len().min(limit as usize));
        for row in rows.iter().take(limit as usize) {
            out.push(row_to_hit(row, query)?);
        }
        Ok((out, has_more))
    }

    /// Substring search over session metadata (`tag` / `title`, case-insensitive
    /// via the utf8mb4_unicode_ci collation). `namespace` filters when provided
    /// (`None` = all namespaces). Ordered by `updated_at DESC`.
    pub async fn search_sessions(
        &self,
        query: &str,
        namespace: Option<&str>,
        limit: i64,
    ) -> Result<Vec<SessionRow>> {
        let query = query.trim();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let limit = limit.clamp(1, 500);
        let pattern = format!("%{}%", escape_like(query));
        let mut sql = format!(
            "SELECT {SESSION_COLUMNS} FROM sessions \
             WHERE (tag LIKE ? ESCAPE '\\\\' OR title LIKE ? ESCAPE '\\\\')"
        );
        if namespace.is_some() {
            sql.push_str(" AND namespace = ?");
        }
        sql.push_str(" ORDER BY updated_at DESC, id ASC LIMIT ?");

        let mut q = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&pattern)
            .bind(&pattern);
        if let Some(namespace) = namespace {
            q = q.bind(namespace);
        }
        let q = q.bind(limit);
        let rows = q.fetch_all(&self.read_pool).await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(row_to_session(row)?);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_like_escapes_wildcards() {
        assert_eq!(escape_like("plain"), "plain");
        assert_eq!(escape_like("100%_x\\y"), "100\\%\\_x\\\\y");
    }

    #[test]
    fn snippet_centers_on_first_matching_term() {
        let long = format!("{}北京路{}", "前".repeat(60), "后".repeat(60));
        let snippet = make_snippet(&long, "北京路");
        assert!(snippet.contains("北京路"));
        assert!(snippet.starts_with('…'));
        assert!(snippet.ends_with('…'));
        let chars: Vec<char> = snippet.chars().collect();
        // 1 leading ellipsis + 40 context + 3 term + 40 context + 1 ellipsis.
        assert_eq!(chars.len(), 1 + 40 + 3 + 40 + 1);

        let short = "今天下午我们去北京路吃火锅";
        assert_eq!(make_snippet(short, "火锅"), short);
        assert_eq!(make_snippet(short, "北京路"), short);

        // Case-insensitive ASCII match keeps the original text casing.
        let hello = format!("xx {} yy", "HELLO world");
        assert!(make_snippet(&hello, "hello").contains("HELLO"));
    }

    #[test]
    fn snippet_falls_back_to_leading_chars_when_term_absent() {
        let text = "a".repeat(100);
        let snippet = make_snippet(&text, "zzz");
        assert_eq!(snippet.chars().count(), 81);
        assert!(snippet.ends_with('…'));
        let short = "only short text";
        assert_eq!(make_snippet(short, "zzz"), short);
    }
}
