//! The old hub's model catalog, out of its `settings.json` into the Rust
//! hub's tables (E-08). Run once when the old catalog is brought over, and
//! again after a change made in the old hub's settings page while both hubs
//! run: gateways, models and machine records are upserted by id.
//!
//! Precedence and idempotency:
//! * A row the store does not have yet is written with the old record.
//! * A row the store has is left as the Rust hub has it — it may have been
//!   edited there, or read anew from a machine — unless `replace` is asked
//!   for: the old record is then written over it.
//! * The old settings hold no keys (they lived on the machines, and the hub
//!   collects them when their runners connect), so a gateway's sealed key is
//!   never touched here.
//! * The catalog's revision is the old one on the first run; a later run
//!   that wrote something bumps it. Every write takes a stamp past the stored
//!   one, and the hub — which keeps the catalog in memory — reloads when it
//!   sees a newer stamp (`ModelCatalog::reload_if_stored_newer`).

use std::collections::HashSet;
use std::path::Path;
use std::time::Instant;

use berry_protocol::{ModelCatalogMachine, ModelCatalogModel, ModelCatalogSource};
use berry_store::{CatalogData, CatalogModelRow, CatalogSourceRow, CatalogState, Store};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ImportError;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// `modelCatalog` in the old hub's settings, as it was written.
#[derive(Debug, Deserialize)]
struct LegacyCatalog {
    revision: i64,
    #[serde(default)]
    sources: Vec<Value>,
    #[serde(default)]
    models: Vec<Value>,
    #[serde(default)]
    machines: std::collections::BTreeMap<String, Value>,
}

/// What one catalog import did.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogImportReport {
    /// The old catalog's revision.
    pub revision: i64,
    pub sources_total: u64,
    /// Written on this run: new, or (with `replace`) different from what the
    /// store had.
    pub sources_written: u64,
    /// Already in the store, left as the Rust hub has them.
    pub sources_kept: u64,
    pub models_total: u64,
    pub models_written: u64,
    pub models_kept: u64,
    /// Naming a gateway the catalog does not hold.
    pub models_skipped: u64,
    pub machines_total: u64,
    pub machines_written: u64,
    pub machines_kept: u64,
    /// Whether the catalog's revision row was written.
    pub state_written: bool,
    pub warnings: Vec<String>,
    pub dry_run: bool,
    pub duration_ms: u64,
}

/// Read the old catalog out of the hub's `settings.json`.
fn read_legacy_catalog(settings: &Path) -> Result<LegacyCatalog, ImportError> {
    let text = std::fs::read_to_string(settings)
        .map_err(|err| ImportError::InvalidSchema(format!("{}: {err}", settings.display())))?;
    let root: Value = serde_json::from_str(&text).map_err(|err| {
        ImportError::InvalidSchema(format!("{} is not JSON: {err}", settings.display()))
    })?;
    let catalog = root.get("modelCatalog").ok_or_else(|| {
        ImportError::InvalidSchema(format!(
            "{} holds no modelCatalog: the old hub never had a catalog",
            settings.display()
        ))
    })?;
    Ok(serde_json::from_value(catalog.clone())?)
}

/// One entry as a record; a malformed one is skipped and counted.
fn entry<T: serde::de::DeserializeOwned>(
    value: &Value,
    kind: &str,
    warnings: &mut Vec<String>,
) -> Option<T> {
    match serde_json::from_value(value.clone()) {
        Ok(entry) => Some(entry),
        Err(err) => {
            warnings.push(format!(
                "a {kind} of the old catalog cannot be read and was skipped: {err}"
            ));
            None
        }
    }
}

/// The old catalog, read and checked.
struct Parsed {
    revision: i64,
    sources: Vec<ModelCatalogSource>,
    models: Vec<ModelCatalogModel>,
    machines: Vec<(String, ModelCatalogMachine)>,
    skipped: u64,
}

fn parse(legacy: LegacyCatalog, warnings: &mut Vec<String>) -> Parsed {
    let sources: Vec<ModelCatalogSource> = legacy
        .sources
        .iter()
        .filter_map(|value| entry(value, "gateway", warnings))
        .collect();
    let source_ids: HashSet<&str> = sources.iter().map(|source| source.id.as_str()).collect();
    let mut models = Vec::new();
    let mut skipped = 0;
    for value in &legacy.models {
        let Some(model) = entry::<ModelCatalogModel>(value, "model", warnings) else {
            skipped += 1;
            continue;
        };
        if !source_ids.contains(model.source_id.as_str()) {
            skipped += 1;
            warnings.push(format!(
                "model {} names gateway {}, which the old catalog does not hold; skipped",
                model.id, model.source_id
            ));
            continue;
        }
        models.push(model);
    }
    let machines = legacy
        .machines
        .iter()
        .filter_map(|(id, value)| {
            entry::<ModelCatalogMachine>(value, "machine record", warnings)
                .map(|record| (id.clone(), record))
        })
        .collect();
    Parsed {
        revision: legacy.revision,
        sources,
        models,
        machines,
        skipped,
    }
}

/// Async entry point. When `dry_run` is true the old settings are only read
/// and counted; MySQL is not contacted and nothing is written.
pub async fn import_catalog_async(
    settings: &Path,
    mysql_url: &str,
    dry_run: bool,
    replace: bool,
) -> Result<CatalogImportReport, ImportError> {
    let start = Instant::now();
    let legacy = read_legacy_catalog(settings)?;
    let mut warnings = Vec::new();
    let parsed = parse(legacy, &mut warnings);
    let mut report = CatalogImportReport {
        revision: parsed.revision,
        sources_total: parsed.sources.len() as u64,
        models_total: parsed.models.len() as u64 + parsed.skipped,
        models_skipped: parsed.skipped,
        machines_total: parsed.machines.len() as u64,
        warnings,
        dry_run,
        ..Default::default()
    };
    if dry_run {
        report.duration_ms = start.elapsed().as_millis() as u64;
        return Ok(report);
    }

    let store = Store::connect_and_migrate(mysql_url).await?;
    let CatalogData {
        state,
        sources: existing_sources,
        models: existing_models,
        machines: existing_machines,
    } = store.load_catalog().await?;
    let now = now_ms();

    let source_rows: Vec<CatalogSourceRow> = parsed
        .sources
        .iter()
        .filter(|source| {
            let existing = existing_sources
                .iter()
                .find(|row| row.source.id == source.id);
            let write = match existing {
                None => true,
                Some(row) => replace && row.source != **source,
            };
            if write {
                report.sources_written += 1;
            } else {
                report.sources_kept += 1;
            }
            write
        })
        .map(|source| CatalogSourceRow {
            // A gateway written without a sealed key keeps the key that is stored.
            source: source.clone(),
            api_key_enc: None,
            created_at: source.discovered_at.unwrap_or(now),
            updated_at: now,
        })
        .collect();

    let model_rows: Vec<CatalogModelRow> = parsed
        .models
        .iter()
        .filter(|model| {
            let existing = existing_models.iter().find(|row| row.model.id == model.id);
            let write = match existing {
                None => true,
                Some(row) => replace && row.model != **model,
            };
            if write {
                report.models_written += 1;
            } else {
                report.models_kept += 1;
            }
            write
        })
        .map(|model| CatalogModelRow {
            model: model.clone(),
            created_at: 0,
            updated_at: now,
        })
        .collect();

    let machine_rows: Vec<(String, ModelCatalogMachine)> = parsed
        .machines
        .iter()
        .filter(|(id, record)| {
            let existing = existing_machines.iter().find(|row| row.machine_id == *id);
            let write = match existing {
                None => true,
                Some(row) => replace && row.record != *record,
            };
            if write {
                report.machines_written += 1;
            } else {
                report.machines_kept += 1;
            }
            write
        })
        .map(|(id, record)| (id.clone(), record.clone()))
        .collect();

    if !source_rows.is_empty() {
        store.upsert_catalog_sources(&source_rows).await?;
    }
    if !model_rows.is_empty() {
        store.upsert_catalog_models(&model_rows).await?;
    }
    for (id, record) in &machine_rows {
        store.upsert_catalog_machine(id, record).await?;
    }

    let wrote = report.sources_written + report.models_written + report.machines_written > 0;
    match (&state, wrote) {
        // First run: the old revision, so that what was revisioned against
        // the old catalog starts from where it was.
        (None, _) | (Some(_), true) => {
            let stamp = store.next_catalog_stamp().await?;
            store
                .save_catalog_state(&CatalogState {
                    revision: match &state {
                        None => parsed.revision,
                        Some(state) => state.revision.max(parsed.revision) + 1,
                    },
                    updated_at: stamp,
                    disabled: false,
                    // What the owner forgot stays forgotten.
                    forgotten: state.map(|state| state.forgotten).unwrap_or_default(),
                })
                .await?;
            report.state_written = true;
        }
        (Some(_), false) => {}
    }
    report.duration_ms = start.elapsed().as_millis() as u64;
    Ok(report)
}

/// Synchronous facade of [`import_catalog_async`] for the CLI.
pub fn import_catalog(
    settings: &Path,
    mysql_url: &str,
    dry_run: bool,
    replace: bool,
) -> Result<CatalogImportReport, ImportError> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return Err(ImportError::Runtime(
            "import_catalog cannot be called inside a tokio runtime; use import_catalog_async"
                .into(),
        ));
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|err| ImportError::Runtime(err.to_string()))?
        .block_on(import_catalog_async(settings, mysql_url, dry_run, replace))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SETTINGS: &str = r#"{
      "publicUrl": "https://berry.example.com",
      "modelCatalogUsed": true,
      "modelCatalog": {
        "revision": 16887,
        "updatedAt": 1798324273017,
        "sources": [
          {"id": "src_aaaaaaaa", "name": "home", "baseUrl": "https://gw.example.com",
           "formerIds": ["src_old00001"], "claudeFormerIds": ["src_old00001"],
           "claude": {"authEnvName": "ANTHROPIC_AUTH_TOKEN", "context1m": false}, "dsh": {},
           "discoveredAt": 1798324273012},
          {"id": "src_bbbbbbbb", "name": "kiro", "baseUrl": "http://127.0.0.1:18789",
           "machineId": "03b67e4e-e9b4-4ad5-9b77-87041e02f7f6", "dshRoute": "kiro-local",
           "dsh": {"routeName": "kiro-local", "protocol": "openai-responses",
                   "provider": {"displayName": "kiro", "api": "openai-responses"}}},
          {"name": "no id", "baseUrl": "https://nowhere.example.com"}
        ],
        "models": [
          {"id": "m_00000001", "sourceId": "src_aaaaaaaa", "model": "glm-5.4",
           "dshModel": {"id": "glm-5.4", "maxTokens": 8192}, "agents": ["claude", "dsh"],
           "shownInPicker": true, "tickChosen": true, "origin": "machine"},
          {"id": "m_00000002", "sourceId": "src_gone0000", "model": "lost", "agents": ["dsh"],
           "shownInPicker": true}
        ],
        "machines": {
          "9713add0-7d5f-40cd-bf84-29583121c5d0": {
            "name": "home machine", "collectedAt": 1798324268309, "readWith": 3,
            "setupFingerprint": "abc",
            "claude": {"status": "managed", "ownSourceId": "src_aaaaaaaa",
                       "seats": {"ANTHROPIC_MODEL": "glm-5.4"}},
            "dsh": {"status": "routes", "ownSourceId": "src_aaaaaaaa", "defaultModelId": "deepseek-v4-flash",
                    "ownRoutes": [{"routeId": "super", "displayName": "super", "sourceId": "src_aaaaaaaa",
                                   "models": [{"id": "glm-5.4", "name": "GLM 5.4"}],
                                   "config": {"api": "anthropic-messages", "apiKeyEnv": "SUPER_KEY"}}],
                    "ownLlmConfig": {"baseURL": "https://gw.example.com"}, "ownModels": []}
          }
        }
      }
    }"#;

    #[test]
    fn the_old_catalog_is_read_as_the_new_hub_keeps_it() {
        let dir =
            std::env::temp_dir().join(format!("berry-importer-catalog-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        std::fs::write(&path, SETTINGS).unwrap();

        let legacy = read_legacy_catalog(&path).unwrap();
        let mut warnings = Vec::new();
        let parsed = parse(legacy, &mut warnings);
        assert_eq!(parsed.revision, 16887);
        assert_eq!(parsed.sources.len(), 2, "{warnings:?}");
        assert_eq!(
            parsed.sources[0].claude.as_ref().unwrap().auth_env_name,
            "ANTHROPIC_AUTH_TOKEN"
        );
        assert_eq!(
            parsed.sources[0].former_ids,
            vec!["src_old00001".to_string()]
        );
        assert_eq!(
            parsed.sources[1].machine_id.as_deref(),
            Some("03b67e4e-e9b4-4ad5-9b77-87041e02f7f6")
        );
        // A model of a gateway the catalog does not hold is skipped, counted, and said.
        assert_eq!(parsed.models.len(), 1);
        assert_eq!(
            parsed.models[0].dsh_model.as_ref().unwrap()["maxTokens"],
            8192
        );
        assert_eq!(parsed.skipped, 1);
        let (_, machine) = &parsed.machines[0];
        assert_eq!(
            machine.claude.as_ref().unwrap().own_source_id.as_deref(),
            Some("src_aaaaaaaa")
        );
        assert_eq!(
            machine.dsh.as_ref().unwrap().own_routes[0]
                .config
                .as_ref()
                .unwrap()["apiKeyEnv"],
            "SUPER_KEY"
        );
        assert_eq!(warnings.len(), 2, "{warnings:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_without_a_catalog_are_refused() {
        let dir =
            std::env::temp_dir().join(format!("berry-importer-nocatalog-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        std::fs::write(&path, r#"{"publicUrl": "https://berry.example.com"}"#).unwrap();
        assert!(read_legacy_catalog(&path).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
