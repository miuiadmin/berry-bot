//! berry-store auth repository tests (MySQL). Skipped when
//! BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::{SystemTime, UNIX_EPOCH};

use berry_store::{FirstUserOutcome, StoreError};
use common::TempDb;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[tokio::test]
async fn users_create_lookup_and_duplicate_conflict() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    assert_eq!(store.count_users().await.unwrap(), 0);
    assert!(store.get_user("missing").await.unwrap().is_none());
    assert!(store.get_user_by_username("alice").await.unwrap().is_none());

    let hash = "$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA";
    let user = store
        .create_user("ns-a", "alice", hash)
        .await
        .expect("create user alice");
    assert!(user.id.starts_with("usr_"));
    assert_eq!(user.username, "alice");
    assert_eq!(user.namespace, "ns-a");
    assert!(user.created_at > 0);
    assert_eq!(store.count_users().await.unwrap(), 1);

    let by_id = store.get_user(&user.id).await.unwrap().expect("user by id");
    assert_eq!(by_id.id, user.id);
    assert_eq!(by_id.username, "alice");
    assert_eq!(by_id.namespace, "ns-a");
    assert_eq!(by_id.created_at, user.created_at);

    let by_name = store
        .get_user_by_username("alice")
        .await
        .unwrap()
        .expect("user by username");
    assert_eq!(by_name.id, user.id);
    assert_eq!(by_name.namespace, "ns-a");
    assert_eq!(by_name.username, "alice");
    assert_eq!(by_name.password_hash.as_deref(), Some(hash));
    assert_eq!(by_name.without_hash().id, user.id);

    // Username uniqueness is global, not per namespace.
    let dup = store
        .create_user("ns-b", "alice", "other-hash")
        .await
        .expect_err("duplicate username must conflict");
    assert!(
        matches!(dup, StoreError::Conflict(_)),
        "expected StoreError::Conflict, got {dup:?}"
    );
    assert_eq!(store.count_users().await.unwrap(), 1);

    let bob = store
        .create_user("default", "bob", hash)
        .await
        .expect("create user bob");
    assert_eq!(bob.namespace, "default");
    assert_eq!(store.count_users().await.unwrap(), 2);

    db.cleanup().await;
}

#[tokio::test]
async fn tokens_create_find_expire_and_revoke() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let user = store
        .create_user("ns-a", "alice", "hash")
        .await
        .expect("create user");

    let now = now_ms();
    let expires = now + 60_000;
    let id = store
        .create_auth_token(
            "user",
            &user.id,
            Some("ns-a"),
            "hash-live",
            "client",
            Some(expires),
        )
        .await
        .expect("create token");
    assert!(id.starts_with("tok_"));

    let live = store
        .find_valid_token("hash-live")
        .await
        .unwrap()
        .expect("valid token found");
    assert_eq!(live.id, id);
    assert_eq!(live.subject_kind, "user");
    assert_eq!(live.subject_id, user.id);
    assert_eq!(live.namespace.as_deref(), Some("ns-a"));
    assert_eq!(live.token_hash, "hash-live");
    assert_eq!(live.scopes, "client");
    assert_eq!(live.expires_at, Some(expires));
    assert!(live.revoked_at.is_none());
    assert!(live.created_at > 0);
    assert!(
        store
            .find_valid_token("unknown-hash")
            .await
            .unwrap()
            .is_none()
    );

    // Expired token is not valid, but still inspectable by hash.
    let expired_id = store
        .create_auth_token(
            "user",
            &user.id,
            Some("ns-a"),
            "hash-expired",
            "client",
            Some(now - 1),
        )
        .await
        .expect("create expired token");
    assert!(
        store
            .find_valid_token("hash-expired")
            .await
            .unwrap()
            .is_none()
    );
    let expired = store
        .get_token_by_hash("hash-expired")
        .await
        .unwrap()
        .expect("expired token row");
    assert_eq!(expired.id, expired_id);
    assert_eq!(expired.revoked_at, None);

    // No expiry (NULL) is valid until revoked.
    let no_expiry_id = store
        .create_auth_token("user", &user.id, None, "hash-no-expiry", "client", None)
        .await
        .expect("create no-expiry token");
    let no_expiry = store
        .find_valid_token("hash-no-expiry")
        .await
        .unwrap()
        .expect("no-expiry token valid");
    assert_eq!(no_expiry.id, no_expiry_id);
    assert_eq!(no_expiry.expires_at, None);
    assert_eq!(no_expiry.namespace, None);

    // Revoke by id: first call flips it, second is a no-op.
    assert!(store.revoke_token(&id).await.unwrap());
    assert!(!store.revoke_token(&id).await.unwrap());
    assert!(store.find_valid_token("hash-live").await.unwrap().is_none());
    let revoked = store
        .get_token_by_hash("hash-live")
        .await
        .unwrap()
        .expect("revoked token row");
    assert!(revoked.revoked_at.is_some());

    // Revoke by hash.
    assert!(store.revoke_by_hash("hash-no-expiry").await.unwrap());
    assert!(!store.revoke_by_hash("hash-no-expiry").await.unwrap());
    assert!(
        store
            .find_valid_token("hash-no-expiry")
            .await
            .unwrap()
            .is_none()
    );
    assert!(!store.revoke_by_hash("missing-hash").await.unwrap());

    let all = store
        .list_tokens_for_subject("user", &user.id)
        .await
        .unwrap();
    assert_eq!(all.len(), 3);
    assert!(all.iter().any(|t| t.id == id));
    assert!(all.iter().any(|t| t.id == expired_id));
    assert!(all.iter().any(|t| t.id == no_expiry_id));

    db.cleanup().await;
}

#[tokio::test]
async fn create_first_user_if_none_sequential_outcomes() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    assert_eq!(store.count_users().await.unwrap(), 0);

    let first = store
        .create_first_user_if_none("default", "alice", "hash-a")
        .await
        .expect("first bootstrap");
    let user = match first {
        FirstUserOutcome::Created(user) => user,
        FirstUserOutcome::AlreadyExists => panic!("expected Created"),
    };
    assert_eq!(user.username, "alice");
    assert_eq!(user.namespace, "default");
    assert_eq!(store.count_users().await.unwrap(), 1);

    let second = store
        .create_first_user_if_none("default", "bob", "hash-b")
        .await
        .expect("second bootstrap");
    assert!(
        matches!(second, FirstUserOutcome::AlreadyExists),
        "second bootstrap must not insert: {second:?}"
    );
    assert_eq!(store.count_users().await.unwrap(), 1);
    assert!(store.get_user_by_username("bob").await.unwrap().is_none());
    assert!(store.get_user_by_username("alice").await.unwrap().is_some());

    db.cleanup().await;
}

#[tokio::test]
async fn create_first_user_if_none_concurrent_two_tasks() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store_a = db.store.clone();
    let store_b = db.store.clone();
    let (a, b) = tokio::join!(
        store_a.create_first_user_if_none("default", "race-a", "hash-a"),
        store_b.create_first_user_if_none("default", "race-b", "hash-b"),
    );
    let a = a.expect("task a");
    let b = b.expect("task b");
    let is_created = |o: &FirstUserOutcome| matches!(o, FirstUserOutcome::Created(_));
    let is_already = |o: &FirstUserOutcome| matches!(o, FirstUserOutcome::AlreadyExists);
    let created = [is_created(&a), is_created(&b)]
        .into_iter()
        .filter(|x| *x)
        .count();
    let already = [is_already(&a), is_already(&b)]
        .into_iter()
        .filter(|x| *x)
        .count();
    assert_eq!(created, 1, "exactly one Created: a={a:?} b={b:?}");
    assert_eq!(already, 1, "exactly one AlreadyExists: a={a:?} b={b:?}");
    assert_eq!(db.store.count_users().await.unwrap(), 1);
    let stored = db
        .store
        .get_user_by_username("race-a")
        .await
        .unwrap()
        .or(db.store.get_user_by_username("race-b").await.unwrap())
        .expect("winner persisted");
    assert_eq!(stored.namespace, "default");

    // Lock was released: a later bootstrap call still returns promptly.
    let later = db
        .store
        .create_first_user_if_none("default", "race-c", "hash-c")
        .await
        .expect("lock released after concurrent bootstrap");
    assert!(matches!(later, FirstUserOutcome::AlreadyExists));

    db.cleanup().await;
}

#[tokio::test]
async fn expired_tokens_deleted_and_excess_tokens_pruned_keep_newest() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    let now = now_ms();
    let expired = "1".repeat(64);
    let valid = "2".repeat(64);
    let forever = "3".repeat(64);
    store
        .create_auth_token(
            "user",
            "usr_t",
            Some("ns-a"),
            &expired,
            "client",
            Some(now - 1_000),
        )
        .await
        .unwrap();
    store
        .create_auth_token(
            "user",
            "usr_t",
            Some("ns-a"),
            &valid,
            "client",
            Some(now + 1_000_000),
        )
        .await
        .unwrap();
    store
        .create_auth_token("user", "usr_t", Some("ns-a"), &forever, "client", None)
        .await
        .unwrap();

    let removed = store.delete_expired_tokens(now).await.unwrap();
    assert_eq!(removed, 1);
    assert!(store.get_token_by_hash(&expired).await.unwrap().is_none());
    assert!(store.get_token_by_hash(&valid).await.unwrap().is_some());
    assert!(store.get_token_by_hash(&forever).await.unwrap().is_some());

    // Deterministic ordering via explicit created_at values.
    for i in 1..=5 {
        let hash = format!("{:064x}", i);
        sqlx::query(
            "INSERT INTO auth_tokens (id, subject_kind, subject_id, namespace, token_hash, scopes, expires_at, revoked_at, created_at) \
             VALUES (?, 'user', 'usr_cap', 'ns-a', ?, 'client', NULL, NULL, ?)",
        )
        .bind(format!("tok_cap_{i}"))
        .bind(&hash)
        .bind(1_000 + i as i64 * 100)
        .execute(store.pool())
        .await
        .unwrap();
    }
    // max_tokens == 0 is a no-op.
    assert_eq!(
        store
            .prune_excess_tokens("user", "usr_cap", 0)
            .await
            .unwrap(),
        0
    );
    let pruned = store
        .prune_excess_tokens("user", "usr_cap", 3)
        .await
        .unwrap();
    assert_eq!(pruned, 2, "two oldest tokens removed");
    let kept: Vec<String> = store
        .list_tokens_for_subject("user", "usr_cap")
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(
        kept,
        vec![
            "tok_cap_5".to_string(),
            "tok_cap_4".to_string(),
            "tok_cap_3".to_string()
        ]
    );
    // Other subjects are untouched.
    assert_eq!(
        store
            .prune_excess_tokens("user", "usr_other", 1)
            .await
            .unwrap(),
        0
    );

    db.cleanup().await;
}
