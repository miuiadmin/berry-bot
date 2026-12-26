//! berry-store search tests (MySQL FULLTEXT ngram + session metadata).
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_store::{NewMessage, NewSession, Store};
use common::TempDb;
use serde_json::{Value, json};
use sqlx::Row;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

async fn make_session(store: &Store, tag: &str, namespace: &str) -> String {
    store
        .create_session(NewSession {
            tag: Some(tag.to_string()),
            namespace: Some(namespace.to_string()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session")
        .id
}

async fn add_message(
    store: &Store,
    id: &str,
    session_id: &str,
    seq: i64,
    role: &str,
    content: Value,
    created_at: i64,
) {
    store
        .insert_message(NewMessage {
            id: id.to_string(),
            session_id: session_id.to_string(),
            seq,
            local_id: None,
            role: Some(role.to_string()),
            content,
            created_at,
        })
        .await
        .expect("insert message");
}

async fn count_search_rows(store: &Store) -> i64 {
    let row = sqlx::query("SELECT CAST(COUNT(*) AS SIGNED) AS n FROM message_search")
        .fetch_one(store.pool())
        .await
        .expect("count message_search");
    row.try_get("n").expect("count column")
}

async fn set_updated_at(store: &Store, session_id: &str, updated_at: i64) {
    sqlx::query("UPDATE sessions SET updated_at = ? WHERE id = ?")
        .bind(updated_at)
        .bind(session_id)
        .execute(store.pool())
        .await
        .expect("set updated_at");
}

// ---------------------------------------------------------------------------
// 1. Chinese + English full-text hits, content shapes, snippet
// ---------------------------------------------------------------------------

#[tokio::test]
async fn search_messages_hits_chinese_and_english() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "搜索会话", "default").await;
    store.set_session_title(&sid, "北京路聚餐").await.unwrap();

    add_message(
        store,
        "m-cn",
        &sid,
        1,
        "user",
        json!({"type": "text", "text": "今天下午我们去北京路吃火锅，晚上还要去逛街"}),
        1_700_000_000_001,
    )
    .await;
    add_message(
        store,
        "m-en",
        &sid,
        2,
        "assistant",
        json!({"type": "text", "text": "hello world search this is a test message"}),
        1_700_000_000_002,
    )
    .await;
    // Array-of-blocks content shape.
    add_message(
        store,
        "m-blocks",
        &sid,
        3,
        "assistant",
        json!([
            {"type": "text", "text": "我们来讨论全文搜索的实现"},
            {"type": "tool_use", "name": "Bash", "input": {"command": "ls"}}
        ]),
        1_700_000_000_003,
    )
    .await;
    // Bare string content shape.
    add_message(
        store,
        "m-string",
        &sid,
        4,
        "user",
        json!("plain string content zeta"),
        1_700_000_000_004,
    )
    .await;
    // No searchable text -> skipped by the index.
    add_message(
        store,
        "m-notext",
        &sid,
        5,
        "assistant",
        json!({"type": "tool_use", "id": "tool-1"}),
        1_700_000_000_005,
    )
    .await;
    assert_eq!(count_search_rows(store).await, 4);

    // Chinese ngram hit on >= 2-char terms.
    let hits = store
        .search_messages("北京路", None, None, 10)
        .await
        .unwrap();
    assert_eq!(hits.len(), 1, "hits: {hits:?}");
    let hit = &hits[0];
    assert_eq!(hit.session_id, sid);
    assert_eq!(hit.message_id, "m-cn");
    assert_eq!(hit.seq, 1);
    assert_eq!(hit.role.as_deref(), Some("user"));
    assert_eq!(hit.created_at, 1_700_000_000_001);
    assert_eq!(hit.session_tag.as_deref(), Some("搜索会话"));
    assert_eq!(hit.session_title.as_deref(), Some("北京路聚餐"));
    assert!(hit.snippet.contains("北京路"), "snippet: {}", hit.snippet);

    let hotpot = store.search_messages("火锅", None, None, 10).await.unwrap();
    assert!(hotpot.iter().any(|h| h.message_id == "m-cn"));

    // English words.
    let hello = store
        .search_messages("hello world", None, None, 10)
        .await
        .unwrap();
    assert!(hello.iter().any(|h| h.message_id == "m-en"));
    assert!(hello[0].snippet.contains("hello"));

    // Blocks array and bare-string contents are indexed too.
    let blocks = store
        .search_messages("全文搜索", None, None, 10)
        .await
        .unwrap();
    assert!(blocks.iter().any(|h| h.message_id == "m-blocks"));
    let string_hit = store.search_messages("zeta", None, None, 10).await.unwrap();
    assert!(string_hit.iter().any(|h| h.message_id == "m-string"));

    // The no-text message has no index row.
    let tool = store.search_messages("tool", None, None, 10).await.unwrap();
    assert!(!tool.iter().any(|h| h.message_id == "m-notext"));

    // Empty query returns nothing.
    assert!(
        store
            .search_messages("   ", None, None, 10)
            .await
            .unwrap()
            .is_empty()
    );

    db.cleanup().await;
}

#[tokio::test]
async fn search_messages_snippet_truncates_long_text() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "snippet", "default").await;
    let text = format!("{}关键搜索词{}", "甲".repeat(60), "乙".repeat(60));
    add_message(
        store,
        "m-long",
        &sid,
        1,
        "assistant",
        json!({"type": "text", "text": text}),
        1_700_000_000_010,
    )
    .await;

    let hits = store
        .search_messages("关键搜索词", None, None, 10)
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);
    let snippet = &hits[0].snippet;
    assert!(snippet.contains("关键搜索词"), "snippet: {snippet}");
    assert!(snippet.starts_with('…'), "snippet: {snippet}");
    assert!(snippet.ends_with('…'), "snippet: {snippet}");

    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 2. Filters: session id, namespace, limit
// ---------------------------------------------------------------------------

#[tokio::test]
async fn search_messages_filters_by_session_namespace_and_limit() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid_a1 = make_session(store, "a1", "ns-a").await;
    let sid_a2 = make_session(store, "a2", "ns-a").await;
    let sid_b = make_session(store, "b1", "ns-b").await;

    add_message(
        store,
        "ma1",
        &sid_a1,
        1,
        "user",
        json!({"type": "text", "text": "ns-a 会话一的火锅记录"}),
        1_000,
    )
    .await;
    add_message(
        store,
        "ma2",
        &sid_a2,
        1,
        "user",
        json!({"type": "text", "text": "ns-a 会话二的火锅记录"}),
        2_000,
    )
    .await;
    add_message(
        store,
        "mb1",
        &sid_b,
        1,
        "user",
        json!({"type": "text", "text": "ns-b 会话的火锅记录"}),
        3_000,
    )
    .await;

    // No filter -> all three namespaces' hits.
    let all = store.search_messages("火锅", None, None, 10).await.unwrap();
    assert_eq!(all.len(), 3, "all: {all:?}");

    // Namespace filter.
    let only_a = store
        .search_messages("火锅", None, Some("ns-a"), 10)
        .await
        .unwrap();
    let mut ids: Vec<&str> = only_a.iter().map(|h| h.message_id.as_str()).collect();
    ids.sort_unstable();
    assert_eq!(ids, vec!["ma1", "ma2"]);

    let only_b = store
        .search_messages("火锅", None, Some("ns-b"), 10)
        .await
        .unwrap();
    assert_eq!(
        only_b
            .iter()
            .map(|h| h.message_id.as_str())
            .collect::<Vec<_>>(),
        vec!["mb1"]
    );

    let none = store
        .search_messages("火锅", None, Some("ns-missing"), 10)
        .await
        .unwrap();
    assert!(none.is_empty());

    // Session filter.
    let only_s = store
        .search_messages("火锅", Some(&sid_a2), None, 10)
        .await
        .unwrap();
    assert_eq!(only_s.len(), 1);
    assert_eq!(only_s[0].message_id, "ma2");
    // Session + namespace filter combined.
    let cross = store
        .search_messages("火锅", Some(&sid_b), Some("ns-a"), 10)
        .await
        .unwrap();
    assert!(
        cross.is_empty(),
        "foreign session in ns-a must not match: {cross:?}"
    );

    // Limit: equal relevance, newest created_at first.
    for i in 1..=5 {
        add_message(
            store,
            &format!("limited-{i}"),
            &sid_a1,
            i,
            "user",
            json!({"type": "text", "text": "完全相同的火锅文本"}),
            10_000 + i,
        )
        .await;
    }
    let top2 = store
        .search_messages("火锅", Some(&sid_a1), None, 2)
        .await
        .unwrap();
    assert_eq!(top2.len(), 2);
    assert_eq!(top2[0].message_id, "limited-5");
    assert_eq!(top2[1].message_id, "limited-4");
    // Limit is clamped to at least 1.
    let clamped = store
        .search_messages("火锅", Some(&sid_a1), None, 0)
        .await
        .unwrap();
    assert_eq!(clamped.len(), 1);

    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 3. Index sync on insert_message update (replace + delete when text empty)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn insert_message_update_replaces_search_index() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "update", "default").await;

    add_message(
        store,
        "m-upd",
        &sid,
        1,
        "user",
        json!({"type": "text", "text": "old alpha content"}),
        1_000,
    )
    .await;
    let old = store
        .search_messages("alpha", None, None, 10)
        .await
        .unwrap();
    assert_eq!(old.len(), 1);
    assert_eq!(old[0].message_id, "m-upd");

    // Same id, new content: old text replaced in message_search.
    add_message(
        store,
        "m-upd",
        &sid,
        1,
        "user",
        json!({"type": "text", "text": "new beta content"}),
        2_000,
    )
    .await;
    let still_old = store
        .search_messages("alpha", None, None, 10)
        .await
        .unwrap();
    assert!(
        !still_old.iter().any(|h| h.message_id == "m-upd"),
        "old content must stop matching: {still_old:?}"
    );
    let new_hits = store.search_messages("beta", None, None, 10).await.unwrap();
    assert_eq!(new_hits.len(), 1);
    assert_eq!(new_hits[0].message_id, "m-upd");
    assert!(new_hits[0].snippet.contains("beta"));
    assert_eq!(count_search_rows(store).await, 1);

    // Updating to content without text removes the index row.
    add_message(
        store,
        "m-upd",
        &sid,
        1,
        "user",
        json!({"type": "tool_use", "id": "t-1"}),
        3_000,
    )
    .await;
    let after_empty = store.search_messages("beta", None, None, 10).await.unwrap();
    assert!(
        after_empty.is_empty(),
        "empty content must clear index: {after_empty:?}"
    );
    assert_eq!(count_search_rows(store).await, 0);

    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 4. Backfill from legacy rows inserted directly with SQL
// ---------------------------------------------------------------------------

#[tokio::test]
async fn backfill_message_search_indexes_legacy_rows_idempotently() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "backfill", "default").await;

    // Legacy rows written directly, bypassing insert_message.
    let legacy = [
        (
            "legacy-1",
            json!({"type": "text", "text": "遗留数据里的北京路火锅"}),
        ),
        (
            "legacy-2",
            json!({"type": "text", "text": "legacy hello world"}),
        ),
        ("legacy-3", json!({"type": "tool_use", "id": "t2"})),
    ];
    for (i, (id, content)) in legacy.iter().enumerate() {
        sqlx::query(
            "INSERT INTO messages (id, session_id, seq, role, content, created_at) \
             VALUES (?, ?, ?, 'user', ?, ?)",
        )
        .bind(id)
        .bind(&sid)
        .bind(i as i64 + 1)
        .bind(serde_json::to_string(content).unwrap())
        .bind(1_000 + i as i64)
        .execute(store.pool())
        .await
        .expect("insert legacy message");
    }
    assert_eq!(count_search_rows(store).await, 0);
    let before = store
        .search_messages("北京路", None, None, 10)
        .await
        .unwrap();
    assert!(before.is_empty(), "no index yet: {before:?}");

    // First backfill indexes legacy-1 and legacy-2 (legacy-3 has no text).
    let indexed = store.backfill_message_search().await.unwrap();
    assert_eq!(indexed, 2);
    assert_eq!(count_search_rows(store).await, 2);
    let hits = store
        .search_messages("北京路", None, None, 10)
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].message_id, "legacy-1");
    assert_eq!(hits[0].seq, 1);
    assert!(hits[0].snippet.contains("北京路"));
    let en = store
        .search_messages("hello world", None, None, 10)
        .await
        .unwrap();
    assert!(en.iter().any(|h| h.message_id == "legacy-2"));

    // Idempotent: running again yields the same count and no duplicates.
    let again = store.backfill_message_search().await.unwrap();
    assert_eq!(again, 2);
    assert_eq!(count_search_rows(store).await, 2);

    // A message inserted normally after backfill is also searchable.
    add_message(
        store,
        "fresh-1",
        &sid,
        9,
        "assistant",
        json!({"type": "text", "text": "新鲜上海烤鸭"}),
        9_000,
    )
    .await;
    let fresh = store.search_messages("烤鸭", None, None, 10).await.unwrap();
    assert_eq!(fresh.len(), 1);
    assert_eq!(fresh[0].message_id, "fresh-1");

    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 5. search_sessions: tag / title substring + namespace + LIKE escaping
// ---------------------------------------------------------------------------

#[tokio::test]
async fn search_sessions_matches_tag_and_title_with_namespace_filter() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let s1 = make_session(store, "alpha-project", "ns-a").await;
    let s2 = make_session(store, "beta-task", "ns-a").await;
    let s3 = make_session(store, "alpha-other", "ns-b").await;
    store.set_session_title(&s2, "北京火锅计划").await.unwrap();
    store.set_session_title(&s3, "Alpha Title").await.unwrap();
    set_updated_at(store, &s1, 300).await;
    set_updated_at(store, &s2, 100).await;
    set_updated_at(store, &s3, 200).await;

    // "alpha" matches tag on s1/s3 and title on s3, case-insensitively.
    let all = store.search_sessions("alpha", None, 10).await.unwrap();
    let ids: Vec<&str> = all.iter().map(|s| s.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![s1.as_str(), s3.as_str()],
        "ordered by updated_at desc"
    );

    let only_a = store
        .search_sessions("alpha", Some("ns-a"), 10)
        .await
        .unwrap();
    assert_eq!(
        only_a.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        vec![s1.as_str()]
    );

    // Title substring (Chinese).
    let title_hits = store.search_sessions("火锅", None, 10).await.unwrap();
    assert_eq!(
        title_hits.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        vec![s2.as_str()]
    );
    assert_eq!(title_hits[0].title.as_deref(), Some("北京火锅计划"));
    assert_eq!(title_hits[0].namespace, "ns-a");

    // Namespace filter excludes other namespaces.
    let none = store
        .search_sessions("火锅", Some("ns-b"), 10)
        .await
        .unwrap();
    assert!(none.is_empty());

    // Limit respected.
    let limited = store.search_sessions("alpha", None, 1).await.unwrap();
    assert_eq!(limited.len(), 1);
    assert_eq!(limited[0].id, s1);

    // Empty query -> empty.
    assert!(
        store
            .search_sessions("   ", None, 10)
            .await
            .unwrap()
            .is_empty()
    );

    db.cleanup().await;
}

#[tokio::test]
async fn search_sessions_escapes_like_wildcards() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let plain = make_session(store, "plain-session", "ns-a").await;
    let pct = make_session(store, "100%done", "ns-a").await;
    let under = make_session(store, "a_b", "ns-a").await;

    // `%` is literal: only the tag that actually contains `%` matches.
    let pct_hits = store.search_sessions("%", None, 10).await.unwrap();
    assert_eq!(
        pct_hits.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        vec![pct.as_str()]
    );
    // `_` is literal as well.
    let under_hits = store.search_sessions("a_b", None, 10).await.unwrap();
    assert_eq!(
        under_hits.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        vec![under.as_str()]
    );
    // Backslash is escaped too (no query error, no match).
    let bslash = store.search_sessions("\\", None, 10).await.unwrap();
    assert!(bslash.is_empty());
    // Sanity: plain substring still works.
    let plain_hits = store.search_sessions("plain", None, 10).await.unwrap();
    assert_eq!(
        plain_hits.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        vec![plain.as_str()]
    );

    db.cleanup().await;
}
