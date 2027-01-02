//! Model catalog records and relay tokens (MySQL). Skipped when
//! BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_protocol::{
    CatalogSourceClaude, CatalogSourceDsh, CollectModelSetupResponse, ModelCallAuditRow,
    ModelCatalogMachine, ModelCatalogModel, ModelCatalogSource, RelayGrant,
};
use berry_store::{CatalogModelRow, CatalogSourceRow, CatalogState, NewRelayToken};
use common::TempDb;
use serde_json::json;
use std::collections::BTreeMap;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

fn source(id: &str, base_url: &str) -> ModelCatalogSource {
    ModelCatalogSource {
        id: id.into(),
        name: format!("gateway {id}"),
        base_url: base_url.into(),
        machine_id: None,
        relay_machine_id: None,
        serving_runtime_id: None,
        former_ids: vec![],
        claude_former_ids: vec![],
        dsh_former_ids: vec![],
        dsh_route: None,
        claude: Some(CatalogSourceClaude {
            auth_env_name: "ANTHROPIC_AUTH_TOKEN".into(),
            fast_model: None,
            context_1m: true,
            extra: BTreeMap::new(),
        }),
        dsh: Some(dsh()),
        codex: None,
        disabled: false,
        discovered_at: Some(1_797_000_000_000),
        has_key: false,
        backup_source_id: None,
        extra: BTreeMap::new(),
    }
}

fn dsh() -> CatalogSourceDsh {
    CatalogSourceDsh {
        route_name: None,
        protocol: None,
        provider: None,
        extra: BTreeMap::new(),
    }
}

#[tokio::test]
async fn a_source_written_without_a_key_keeps_the_key_it_had() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    // The catalog starts empty.
    let empty = store.load_catalog().await.unwrap();
    assert!(empty.state.is_none());
    assert!(empty.sources.is_empty() && empty.models.is_empty());

    store
        .save_catalog_state(&CatalogState {
            revision: 7,
            updated_at: 1_000,
            disabled: false,
            ..Default::default()
        })
        .await
        .unwrap();
    store
        .upsert_catalog_sources(&[CatalogSourceRow {
            source: source("src_aaaaaaaa", "https://gw.example.com"),
            api_key_enc: Some(vec![9, 9, 9]),
            created_at: 1_700_000_000_000,
            updated_at: 0,
        }])
        .await
        .unwrap();

    // Whether the hub holds a key is read back from the sealed key alone.
    let loaded = store.load_catalog().await.unwrap();
    assert_eq!(loaded.state.as_ref().unwrap().revision, 7);
    assert_eq!(loaded.sources.len(), 1);
    assert!(loaded.sources[0].source.has_key);
    assert_eq!(
        loaded.sources[0].api_key_enc.as_deref(),
        Some(&[9u8, 9, 9][..])
    );
    assert_eq!(loaded.sources[0].created_at, 1_700_000_000_000);

    // The record is edited (renamed) and written back without a key.
    let mut edited = loaded.sources[0].source.clone();
    edited.name = "renamed".into();
    store
        .upsert_catalog_sources(&[CatalogSourceRow {
            source: edited,
            api_key_enc: None,
            created_at: 1_700_000_000_000,
            updated_at: 0,
        }])
        .await
        .unwrap();
    let loaded = store.load_catalog().await.unwrap();
    assert_eq!(loaded.sources[0].source.name, "renamed");
    assert_eq!(
        loaded.sources[0].api_key_enc.as_deref(),
        Some(&[9u8, 9, 9][..]),
        "a record re-written without a key keeps the key"
    );

    // The key is dropped on purpose, and set again.
    store
        .set_catalog_source_key("src_aaaaaaaa", None)
        .await
        .unwrap();
    assert!(
        !store.load_catalog().await.unwrap().sources[0]
            .source
            .has_key
    );
    store
        .set_catalog_source_key("src_aaaaaaaa", Some(&[1, 2, 3]))
        .await
        .unwrap();
    let loaded = store.load_catalog().await.unwrap();
    assert!(loaded.sources[0].source.has_key);
    assert_eq!(
        loaded.sources[0].api_key_enc.as_deref(),
        Some(&[1u8, 2, 3][..])
    );

    store.delete_catalog_source("src_aaaaaaaa").await.unwrap();
    assert!(store.load_catalog().await.unwrap().sources.is_empty());
    db.cleanup().await;
}

#[tokio::test]
async fn models_and_machines_round_trip_and_the_catalog_clears_as_a_whole() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    store
        .upsert_catalog_sources(&[CatalogSourceRow {
            source: source("src_bbbbbbbb", "https://other.example.com/v1"),
            api_key_enc: None,
            created_at: 1_700_000_000_000,
            updated_at: 0,
        }])
        .await
        .unwrap();
    let model = ModelCatalogModel {
        id: "m_11111111".into(),
        source_id: "src_bbbbbbbb".into(),
        model: "glm-5.4".into(),
        name: Some("GLM 5.4".into()),
        claude_model: None,
        dsh_model: Some(json!({"id": "glm-5.4", "maxTokens": 131072})),
        agents: vec!["claude".into(), "dsh".into()],
        shown_in_picker: true,
        tick_chosen: None,
        missing: None,
        origin: Some("machine".into()),
        extra: BTreeMap::new(),
    };
    store
        .upsert_catalog_models(&[CatalogModelRow {
            model: model.clone(),
            created_at: 1_700_000_000_001,
            updated_at: 0,
        }])
        .await
        .unwrap();
    let record = ModelCatalogMachine {
        name: "主机 A".into(),
        collected_at: 1_797_000_000_000,
        read_with: Some(3),
        last_read_error: None,
        setup_fingerprint: None,
        claude: None,
        dsh: None,
        extra: BTreeMap::new(),
    };
    store
        .upsert_catalog_machine("9713add0-machine", &record)
        .await
        .unwrap();

    let loaded = store.load_catalog().await.unwrap();
    assert_eq!(loaded.models[0].model, model);
    assert_eq!(loaded.models[0].created_at, 1_700_000_000_001);
    assert_eq!(loaded.machines.len(), 1);
    assert_eq!(loaded.machines[0].machine_id, "9713add0-machine");
    assert_eq!(loaded.machines[0].record, record);

    // Switched off: emptied, and remembered as switched off.
    store
        .clear_catalog(&CatalogState {
            revision: 8,
            updated_at: 2_000,
            disabled: true,
            ..Default::default()
        })
        .await
        .unwrap();
    let cleared = store.load_catalog().await.unwrap();
    assert!(cleared.sources.is_empty() && cleared.models.is_empty());
    assert!(cleared.machines.is_empty());
    assert!(cleared.state.unwrap().disabled);
    db.cleanup().await;
}

#[tokio::test]
async fn relay_tokens_are_stored_hashed_bound_and_expire_or_revoke() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let now = 1_797_000_000_000i64;
    for (hash, issued) in [("a".repeat(64), now), ("b".repeat(64), now + 10)] {
        store
            .insert_relay_token(&NewRelayToken {
                token_hash: hash,
                session_id: "sess_1".into(),
                machine_id: "machine-1".into(),
                namespace: "default".into(),
                gateways: vec!["claude:src_aaaaaaaa".into()],
                command_id: Some("cmd_1".into()),
                issued_at: issued,
            })
            .await
            .unwrap();
    }

    // Newest first.
    let tokens = store.relay_tokens_for_session("sess_1").await.unwrap();
    assert_eq!(tokens.len(), 2);
    assert_eq!(tokens[0].token_hash, "b".repeat(64));
    assert!(tokens[0].revoked_at.is_none());
    assert_eq!(tokens[0].gateways, vec!["claude:src_aaaaaaaa"]);
    assert_eq!(tokens[0].command_id.as_deref(), Some("cmd_1"));

    let by_hash = store
        .relay_token_by_hash(&"a".repeat(64))
        .await
        .unwrap()
        .expect("by hash");
    assert_eq!(by_hash.machine_id, "machine-1");
    store
        .touch_relay_token(&"a".repeat(64), now + 5_000)
        .await
        .unwrap();
    assert_eq!(
        store
            .relay_token_by_hash(&"a".repeat(64))
            .await
            .unwrap()
            .unwrap()
            .last_used_at,
        now + 5_000
    );

    // Revoking a session's tokens touches nothing else and is idempotent.
    assert_eq!(
        store
            .revoke_relay_tokens_for_session("sess_1", now + 6_000)
            .await
            .unwrap(),
        2
    );
    assert_eq!(
        store
            .revoke_relay_tokens_for_session("sess_1", now + 7_000)
            .await
            .unwrap(),
        0
    );

    // A revoked token is pruned once old enough; a live idle one too.
    store
        .insert_relay_token(&NewRelayToken {
            token_hash: "c".repeat(64),
            session_id: "sess_2".into(),
            machine_id: "machine-1".into(),
            namespace: "default".into(),
            gateways: vec![],
            command_id: None,
            issued_at: now + 20_000,
        })
        .await
        .unwrap();
    assert_eq!(store.prune_relay_tokens(now + 100).await.unwrap(), 0);
    assert_eq!(
        store.prune_relay_tokens(now + 10_000).await.unwrap(),
        2,
        "the two revoked tokens go; the live one was used later than the cutoff"
    );
    assert_eq!(
        store.revoke_all_relay_tokens(now + 30_000).await.unwrap(),
        1
    );
    assert_eq!(store.prune_relay_tokens(now + 40_000).await.unwrap(), 1);
    assert!(
        store
            .relay_tokens_for_session("sess_2")
            .await
            .unwrap()
            .is_empty()
    );
    db.cleanup().await;
}

#[tokio::test]
async fn model_calls_are_listed_newest_first_and_pruned_by_age() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let call = |at: i64, caller: &str, outcome: &str| ModelCallAuditRow {
        at,
        session_id: Some("sess_1".into()),
        caller: Some(caller.into()),
        provider: Some("hub".into()),
        gateway: "src_aaaaaaaa".into(),
        model: Some("glm-5.4".into()),
        outcome: outcome.into(),
        reason: None,
        reason_code: "ok".into(),
        status: Some(200),
        bytes_in: 10,
        bytes_out: 20,
        ms: 30,
        first_byte_ms: Some(12),
        input_tokens: None,
        output_tokens: None,
        cache_read_tokens: None,
        cache_write_tokens: None,
        reasoning_tokens: None,
        cost_usd_micros: None,
        usage_source: None,
    };
    for index in 0..3 {
        store
            .insert_model_call(&call(1_000 + index, "machine-1", "ok"))
            .await
            .unwrap();
    }
    store
        .insert_model_call(&call(2_000, "machine-2", "refused"))
        .await
        .unwrap();

    let all = store.recent_model_calls(500, None).await.unwrap();
    assert_eq!(all.len(), 4);
    assert_eq!(all[0].at, 2_000);
    assert_eq!(
        all[0].first_byte_ms,
        Some(12),
        "the gateway's first byte is on record"
    );
    assert_eq!(all[0].outcome, "refused");
    assert_eq!(all[1].bytes_out, 20);
    assert_eq!(all[1].status, Some(200));

    let mine = store
        .recent_model_calls(500, Some("machine-1"))
        .await
        .unwrap();
    assert_eq!(mine.len(), 3);
    assert!(
        mine.iter()
            .all(|row| row.caller.as_deref() == Some("machine-1"))
    );

    assert_eq!(store.prune_model_calls(1_001).await.unwrap(), 1);
    assert_eq!(store.recent_model_calls(500, None).await.unwrap().len(), 3);
    db.cleanup().await;
}

// Keep the imports honest: these wire types travel with every prompt.
#[allow(dead_code)]
fn wire_types(_grant: RelayGrant, _collect: CollectModelSetupResponse) {}
