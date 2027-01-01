//! Machine registry behaviour that taking over a legacy installation
//! depends on (MySQL). Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_store::{MachineRegistration, NewMachine};
use common::TempDb;
use serde_json::json;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

#[tokio::test]
async fn a_connecting_runner_keeps_the_name_the_row_already_has() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    // The importer named the machine; the runner itself sends no name.
    store
        .register_machine(MachineRegistration {
            id: "machine-1".into(),
            name: Some("主机 A".into()),
            ..Default::default()
        })
        .await
        .unwrap();

    let online = store
        .upsert_machine(NewMachine {
            id: "machine-1".into(),
            name: None,
            runner_version: Some("0.1.0".into()),
            capabilities: Some(json!({"agents": ["claude", "dsh"]})),
            online: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(online.name.as_deref(), Some("主机 A"));
    assert_eq!(online.online_state, "online");
    assert_eq!(online.runner_version.as_deref(), Some("0.1.0"));
    assert_eq!(online.capabilities.as_ref().unwrap()["agents"][1], "dsh");

    // A later connection that advertises nothing keeps what was advertised.
    let again = store
        .upsert_machine(NewMachine {
            id: "machine-1".into(),
            runner_version: None,
            capabilities: None,
            online: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(again.runner_version.as_deref(), Some("0.1.0"));
    assert_eq!(again.capabilities.as_ref().unwrap()["agents"][0], "claude");
    assert_eq!(again.name.as_deref(), Some("主机 A"));

    db.cleanup().await;
}

#[tokio::test]
async fn registering_a_machine_leaves_a_connected_one_untouched() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let live = store
        .upsert_machine(NewMachine {
            id: "machine-1".into(),
            name: Some("主机 A".into()),
            runner_version: Some("0.1.0".into()),
            capabilities: Some(json!({"agents": ["dsh"]})),
            online: true,
            ..Default::default()
        })
        .await
        .unwrap();
    let seen_before = live.last_seen_at;

    // A re-run of the importer while the runner is connected must not take
    // the machine offline, nor redate or rename it.
    let after = store
        .register_machine(MachineRegistration {
            id: "machine-1".into(),
            name: Some("old name".into()),
            runner_version: Some("0.2.87".into()),
            created_at: Some(1_700_000_000_000),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(after.online_state, "online");
    assert_eq!(after.last_seen_at, seen_before);
    assert_eq!(after.runner_version.as_deref(), Some("0.1.0"));
    assert_eq!(after.capabilities.as_ref().unwrap()["agents"][0], "dsh");
    assert_eq!(after.name.as_deref(), Some("主机 A"));
    assert_eq!(after.created_at, live.created_at);

    db.cleanup().await;
}

#[tokio::test]
async fn a_registered_machine_starts_offline_and_can_be_named_later() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let row = store
        .register_machine(MachineRegistration {
            id: "03b67e4e-e9b4-4ad5-9b77-87041e02f7f6".into(),
            runner_version: Some("0.2.87".into()),
            created_at: Some(1_760_000_000_000),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(row.online_state, "offline");
    assert_eq!(row.last_seen_at, None);
    assert_eq!(row.created_at, 1_760_000_000_000);
    assert_eq!(row.namespace, "default");
    assert_eq!(row.name, None);

    // The row had no name: the next registration fills it, nothing else moves.
    let named = store
        .register_machine(MachineRegistration {
            id: "03b67e4e-e9b4-4ad5-9b77-87041e02f7f6".into(),
            name: Some("主机 B".into()),
            runner_version: Some("0.2.86".into()),
            created_at: Some(1),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(named.name.as_deref(), Some("主机 B"));
    assert_eq!(named.runner_version.as_deref(), Some("0.2.87"));
    assert_eq!(named.created_at, 1_760_000_000_000);
    assert_eq!(named.online_state, "offline");
    assert_eq!(store.list_machines(None).await.unwrap().len(), 1);

    db.cleanup().await;
}
