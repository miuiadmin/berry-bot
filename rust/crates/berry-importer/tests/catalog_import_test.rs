//! The old hub's model catalog into the Rust hub's tables (MySQL): once
//! everything, after that only what is missing — and with `replace` the old
//! record where it differs.
//!
//! Require `BERRY_TEST_MYSQL_URL` (e.g.
//! `mysql://root:root@127.0.0.1:33307/berry_test`); when unset the test
//! skips with a note.

mod common;

use berry_importer::import_catalog_async;
use common::{TempDb, base_url};
use std::time::{SystemTime, UNIX_EPOCH};

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

const SETTINGS: &str = r#"{
  "modelCatalogUsed": true,
  "modelCatalog": {
    "revision": 16887,
    "updatedAt": 1798324273017,
    "sources": [
      {"id": "src_aaaaaaaa", "name": "home", "baseUrl": "https://gw.example.com",
       "claude": {"authEnvName": "ANTHROPIC_AUTH_TOKEN", "context1m": false}, "dsh": {},
       "discoveredAt": 1798324273012},
      {"id": "src_bbbbbbbb", "name": "office", "baseUrl": "https://office.example.com"}
    ],
    "models": [
      {"id": "m_00000001", "sourceId": "src_aaaaaaaa", "model": "glm-5.4",
       "agents": ["claude", "dsh"], "shownInPicker": true, "tickChosen": true}
    ],
    "machines": {
      "9713add0-7d5f-40cd-bf84-29583121c5d0": {
        "name": "home machine", "collectedAt": 1798324268309, "readWith": 3,
        "claude": {"status": "managed", "ownSourceId": "src_aaaaaaaa", "seats": {}}
      }
    }
  }
}"#;

/// The catalog after the old hub renamed a gateway and gained a model.
const SETTINGS_LATER: &str = r#"{
  "modelCatalog": {
    "revision": 16900,
    "sources": [
      {"id": "src_aaaaaaaa", "name": "home, renamed", "baseUrl": "https://gw.example.com"},
      {"id": "src_bbbbbbbb", "name": "office", "baseUrl": "https://office.example.com"}
    ],
    "models": [
      {"id": "m_00000001", "sourceId": "src_aaaaaaaa", "model": "glm-5.4", "agents": ["claude"], "shownInPicker": true},
      {"id": "m_00000002", "sourceId": "src_bbbbbbbb", "model": "gpt-x", "agents": ["dsh"], "shownInPicker": true}
    ],
    "machines": {}
  }
}"#;

struct Fixture(std::path::PathBuf);

impl Fixture {
    fn write(&self, text: &str) {
        std::fs::write(self.0.join("settings.json"), text).unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn the_old_catalog_is_brought_over_once_then_only_what_is_missing() {
    if base_url().is_none() {
        eprintln!("{SKIP}");
        return;
    }
    let db = TempDb::new().await.expect("temp db");
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "berry-importer-catalog-{}-{nanos:x}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let fixture = Fixture(dir);
    let settings = fixture.0.join("settings.json");
    fixture.write(SETTINGS);

    // A dry run reads and counts, and writes nothing.
    let report = import_catalog_async(&settings, &db.url, true, false)
        .await
        .unwrap();
    assert!(report.dry_run);
    assert!(!report.state_written);
    assert_eq!(
        (
            report.sources_total,
            report.models_total,
            report.machines_total
        ),
        (2, 1, 1)
    );
    let data = db.store.load_catalog().await.unwrap();
    assert!(data.state.is_none() && data.sources.is_empty());

    // The first run brings everything, under the old revision, with no key.
    let report = import_catalog_async(&settings, &db.url, false, false)
        .await
        .unwrap();
    assert_eq!(
        (
            report.sources_written,
            report.models_written,
            report.machines_written
        ),
        (2, 1, 1),
        "{report:?}"
    );
    assert!(report.state_written);
    let data = db.store.load_catalog().await.unwrap();
    let state = data.state.clone().expect("state");
    assert_eq!(state.revision, 16887);
    assert_eq!(data.sources.len(), 2);
    assert_eq!(data.models.len(), 1);
    assert_eq!(data.machines.len(), 1);
    assert_eq!(
        data.machines[0].machine_id,
        "9713add0-7d5f-40cd-bf84-29583121c5d0"
    );
    assert!(data.sources.iter().all(|row| row.api_key_enc.is_none()));
    assert_eq!(
        data.sources[0].created_at, 1798324273012,
        "the gateway's own discovery time"
    );

    // A second run finds everything there and writes nothing.
    let report = import_catalog_async(&settings, &db.url, false, false)
        .await
        .unwrap();
    assert_eq!(
        (
            report.sources_written,
            report.models_written,
            report.machines_written
        ),
        (0, 0, 0),
        "{report:?}"
    );
    assert_eq!(
        (
            report.sources_kept,
            report.models_kept,
            report.machines_kept
        ),
        (2, 1, 1)
    );
    assert!(!report.state_written);
    let again = db.store.load_catalog().await.unwrap();
    assert_eq!(
        again.state.unwrap().updated_at,
        state.updated_at,
        "the stamp did not move"
    );

    // The old hub went on: the new hub takes only what it has no row for,
    // and keeps its own where it has one.
    fixture.write(SETTINGS_LATER);
    let report = import_catalog_async(&settings, &db.url, false, false)
        .await
        .unwrap();
    assert_eq!(
        (
            report.sources_written,
            report.models_written,
            report.machines_written
        ),
        (0, 1, 0),
        "{report:?}"
    );
    assert!(report.state_written, "what was added is a change");
    let data = db.store.load_catalog().await.unwrap();
    let later = data.state.clone().unwrap();
    assert_eq!(
        later.revision, 16901,
        "the old revision is the floor, then one on"
    );
    assert!(
        later.updated_at > state.updated_at,
        "a write takes a newer stamp"
    );
    assert_eq!(
        data.sources[0].source.name, "home",
        "the new hub's row is kept"
    );
    assert_eq!(data.models.len(), 2);

    // With `replace` the old record wins where it differs, and only there.
    let report = import_catalog_async(&settings, &db.url, false, true)
        .await
        .unwrap();
    assert_eq!(
        (
            report.sources_written,
            report.models_written,
            report.machines_written
        ),
        (1, 1, 0),
        "{report:?}"
    );
    let data = db.store.load_catalog().await.unwrap();
    assert_eq!(data.sources[0].source.name, "home, renamed");
    // The old revision is the floor: a catalog that went further is never taken back.
    assert_eq!(data.state.clone().unwrap().revision, 16902);
    assert!(data.state.unwrap().updated_at > later.updated_at);

    db.cleanup().await;
}
