//! berry-store device registration tests (MySQL). Skipped when
//! BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_store::token_hash;
use common::TempDb;
use sqlx::Row;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

fn sorted_ids(rows: &[berry_store::DeviceRow]) -> Vec<String> {
    let mut ids: Vec<String> = rows.iter().map(|row| row.id.clone()).collect();
    ids.sort();
    ids
}

#[tokio::test]
async fn upsert_device_is_idempotent_and_keys_on_token_hash() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    let first = store
        .upsert_device(Some("usr_a"), "ios", "apns-token-1", Some("phone-1"))
        .await
        .expect("first upsert");
    assert!(first.id.starts_with("dev_"));
    assert_eq!(first.user_id.as_deref(), Some("usr_a"));
    assert_eq!(first.platform, "ios");
    assert_eq!(first.push_token, "apns-token-1");
    assert_eq!(first.device_id.as_deref(), Some("phone-1"));
    assert!(first.created_at > 0);
    assert!(first.updated_at.is_some());

    // Same owner re-registering updates the row in place.
    let second = store
        .upsert_device(Some("usr_a"), "ios", "apns-token-1", Some("phone-2"))
        .await
        .expect("second upsert");
    assert_eq!(second.id, first.id, "same token must reuse the row id");
    assert_eq!(second.user_id.as_deref(), Some("usr_a"));
    assert_eq!(second.device_id.as_deref(), Some("phone-2"));
    assert_eq!(second.push_token, "apns-token-1");
    assert_eq!(second.created_at, first.created_at);
    assert!(second.updated_at.unwrap() >= first.updated_at.unwrap());

    // L-07: another user cannot take over the device by re-registering its
    // token; the row keeps its original owner and metadata.
    let err = store
        .upsert_device(Some("usr_b"), "ios", "apns-token-1", Some("evil-phone"))
        .await
        .expect_err("cross-user rebind must fail");
    assert!(
        matches!(err, berry_store::StoreError::DeviceOwnedByOther(_)),
        "unexpected error: {err:?}"
    );
    let unchanged = store.get_device(&first.id).await.unwrap().expect("device");
    assert_eq!(unchanged.user_id.as_deref(), Some("usr_a"));
    assert_eq!(unchanged.device_id.as_deref(), Some("phone-2"));

    // Admin refresh (user_id = None) keeps the existing owner.
    let admin_refresh = store
        .upsert_device(None, "ios", "apns-token-1", Some("phone-3"))
        .await
        .expect("admin refresh");
    assert_eq!(admin_refresh.id, first.id);
    assert_eq!(admin_refresh.user_id.as_deref(), Some("usr_a"));
    assert_eq!(admin_refresh.device_id.as_deref(), Some("phone-3"));

    // A 512-character token is upserted through the hash (not indexed raw).
    let long_token = "t".repeat(512);
    let long_first = store
        .upsert_device(Some("usr_a"), "android", &long_token, None)
        .await
        .expect("long token insert");
    let long_second = store
        .upsert_device(Some("usr_a"), "android", &long_token, Some("pixel"))
        .await
        .expect("long token upsert");
    assert_eq!(long_second.id, long_first.id);
    assert_eq!(long_second.push_token.len(), 512);
    assert_eq!(long_second.device_id.as_deref(), Some("pixel"));

    // The same token under another platform, and another token under the same
    // platform, are distinct devices.
    let other_platform = store
        .upsert_device(Some("usr_a"), "android", "apns-token-1", None)
        .await
        .expect("other platform");
    assert_ne!(other_platform.id, first.id);
    let other_token = store
        .upsert_device(Some("usr_a"), "ios", "apns-token-2", None)
        .await
        .expect("other token");
    assert_ne!(other_token.id, first.id);

    let count: i64 = sqlx::query_scalar("SELECT CAST(COUNT(*) AS SIGNED) FROM devices")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(count, 4, "two upserted tokens + two distinct devices");

    // token_hash is sha256(push_token) hex, not the plaintext token.
    let row = sqlx::query("SELECT token_hash FROM devices WHERE id = ?")
        .bind(&first.id)
        .fetch_one(store.pool())
        .await
        .unwrap();
    let stored: String = row.try_get("token_hash").unwrap();
    assert_eq!(stored, token_hash("apns-token-1"));
    assert_eq!(stored.len(), 64);
    assert_ne!(stored, "apns-token-1");

    // Admin-registered devices are unowned and may be claimed by a user; once
    // claimed, another user cannot take them over.
    let unowned = store
        .upsert_device(None, "web", "tok-unowned", None)
        .await
        .expect("admin register");
    assert!(unowned.user_id.is_none());
    let claimed = store
        .upsert_device(Some("usr_a"), "web", "tok-unowned", Some("browser"))
        .await
        .expect("claim unowned device");
    assert_eq!(claimed.id, unowned.id);
    assert_eq!(claimed.user_id.as_deref(), Some("usr_a"));
    assert_eq!(claimed.device_id.as_deref(), Some("browser"));
    let err = store
        .upsert_device(Some("usr_b"), "web", "tok-unowned", None)
        .await
        .expect_err("claimed device must not be rebound");
    assert!(
        matches!(err, berry_store::StoreError::DeviceOwnedByOther(_)),
        "unexpected error: {err:?}"
    );

    // A raw duplicate insert is rejected by UNIQUE(platform, token_hash).
    let dup = sqlx::query(
        "INSERT INTO devices (id, user_id, platform, push_token, token_hash, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind("dev_dup")
    .bind("usr_a")
    .bind("ios")
    .bind("apns-token-1")
    .bind(&stored)
    .bind(1_i64)
    .bind(1_i64)
    .execute(store.pool())
    .await;
    assert!(
        dup.is_err(),
        "duplicate (platform, token_hash) must be rejected"
    );

    db.cleanup().await;
}

#[tokio::test]
async fn devices_list_filters_by_user_and_delete_checks_ownership() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    let a1 = store
        .upsert_device(Some("usr_a"), "ios", "tok-a1", Some("a-phone"))
        .await
        .unwrap();
    let a2 = store
        .upsert_device(Some("usr_a"), "android", "tok-a2", None)
        .await
        .unwrap();
    let b1 = store
        .upsert_device(Some("usr_b"), "ios", "tok-b1", None)
        .await
        .unwrap();
    let anon = store
        .upsert_device(None, "web", "tok-anon", None)
        .await
        .unwrap();

    let a_devices = store.list_devices(Some("usr_a")).await.unwrap();
    assert_eq!(
        sorted_ids(&a_devices),
        sorted_ids(&[a1.clone(), a2.clone()])
    );
    assert!(
        a_devices
            .iter()
            .all(|d| d.user_id.as_deref() == Some("usr_a"))
    );

    let b_devices = store.list_devices(Some("usr_b")).await.unwrap();
    assert_eq!(sorted_ids(&b_devices), vec![b1.id.clone()]);

    let all = store.list_devices(None).await.unwrap();
    assert_eq!(
        sorted_ids(&all),
        sorted_ids(&[a1.clone(), a2.clone(), b1.clone(), anon.clone()])
    );
    assert!(
        store
            .list_devices(Some("usr_missing"))
            .await
            .unwrap()
            .is_empty()
    );

    let fetched = store.get_device(&a1.id).await.unwrap().expect("get device");
    assert_eq!(fetched.push_token, "tok-a1");
    assert_eq!(fetched.device_id.as_deref(), Some("a-phone"));
    assert!(store.get_device("dev_missing").await.unwrap().is_none());

    // Another user cannot delete a device they do not own.
    assert!(!store.delete_device(&a1.id, Some("usr_b")).await.unwrap());
    assert!(store.get_device(&a1.id).await.unwrap().is_some());
    assert!(
        !store
            .delete_device("dev_missing", Some("usr_a"))
            .await
            .unwrap()
    );

    // The owner can delete their own device; a second delete is a no-op.
    assert!(store.delete_device(&a1.id, Some("usr_a")).await.unwrap());
    assert!(store.get_device(&a1.id).await.unwrap().is_none());
    assert!(!store.delete_device(&a1.id, Some("usr_a")).await.unwrap());

    // An unowned (admin-registered) device cannot be deleted by a random user.
    assert!(!store.delete_device(&anon.id, Some("usr_a")).await.unwrap());
    assert!(store.get_device(&anon.id).await.unwrap().is_some());

    // Admin (None) can delete any device, owned or not.
    assert!(store.delete_device(&b1.id, None).await.unwrap());
    assert!(store.delete_device(&anon.id, None).await.unwrap());
    assert!(store.delete_device(&a2.id, None).await.unwrap());
    assert!(store.list_devices(None).await.unwrap().is_empty());

    db.cleanup().await;
}
