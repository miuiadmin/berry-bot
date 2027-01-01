//! Model catalog loaded for `GET /api/v1/models` (M3 B2, partial Parity E-07).
//!
//! The catalog is a static snapshot read once at startup:
//! - `BERRY_MODEL_CATALOG_FILE` unset → a small built-in list (`source =
//!   "builtin"`, `updatedAt = null`);
//! - `BERRY_MODEL_CATALOG_FILE` set → JSON from that file. Both an envelope
//!   `{"models": [...]}` and a bare array `[...]` are accepted; `source` is
//!   `"file:<path>"` and `updatedAt` is the file's mtime in epoch ms.
//!
//! Invalid JSON, unreadable files, blank model ids and duplicate ids are hard
//! errors ([`CatalogError`]) so a broken catalog fails hub startup fast.
//!
//! The built-in list is distilled from the legacy TS defaults:
//! - Claude aliases `opus` / `fable` / `sonnet` / `haiku` with labels from
//!   `shared/src/models.ts` (`CLAUDE_MODEL_LABELS` / `CLAUDE_MODEL_PRESETS`);
//!   presets resolve to 1M-context models (`web/src/chat/modelConfig.ts`) and
//!   accept effort levels `low`..`max` with default `max`
//!   (`shared/src/effort.ts`);
//! - Gemini presets from `shared/src/models.ts` (`GEMINI_MODEL_LABELS`);
//! - Codex default `gpt-5.4` (D6: polluted `gpt-5.5` channel removed) and a
//!   generic `gpt-5.2` (Pi `/model` example, same file; no `agents`, so usable
//!   by any agent). Codex context window 258,400 and Pi 200,000 match
//!   `web/src/chat/modelConfig.ts`; Codex effort levels come from
//!   `CODEX_REASONING_EFFORT_OPTIONS` in
//!   `web/src/components/NewSession/types.ts`.

use std::fmt;
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use berry_protocol::ModelInfo;
use serde_json::Value;

/// `source` reported when the built-in catalog is used.
pub const BUILTIN_SOURCE: &str = "builtin";

/// Failure to load or validate a model catalog. Startup should abort on this.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogError(pub String);

impl fmt::Display for CatalogError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for CatalogError {}

/// A loaded catalog snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadedModelCatalog {
    pub models: Vec<ModelInfo>,
    pub source: String,
    pub updated_at: Option<i64>,
}

/// Load the model catalog from an optional JSON file, or fall back to the
/// built-in model list when `file` is `None`.
pub fn load_model_catalog(file: Option<&Path>) -> Result<LoadedModelCatalog, CatalogError> {
    match file {
        None => Ok(LoadedModelCatalog {
            models: builtin_models(),
            source: BUILTIN_SOURCE.to_string(),
            updated_at: None,
        }),
        Some(path) => load_from_file(path),
    }
}

fn load_from_file(path: &Path) -> Result<LoadedModelCatalog, CatalogError> {
    let raw = fs::read_to_string(path).map_err(|err| {
        CatalogError(format!(
            "failed to read model catalog {}: {err}",
            path.display()
        ))
    })?;
    let value: Value = serde_json::from_str(&raw).map_err(|err| {
        CatalogError(format!(
            "invalid JSON in model catalog {}: {err}",
            path.display()
        ))
    })?;
    let models_value = match &value {
        Value::Array(_) => value,
        Value::Object(map) => map.get("models").cloned().ok_or_else(|| {
            CatalogError(format!(
                "model catalog {} must be a JSON array or an object with a `models` array",
                path.display()
            ))
        })?,
        _ => {
            return Err(CatalogError(format!(
                "model catalog {} must be a JSON array or an object with a `models` array",
                path.display()
            )));
        }
    };
    if !models_value.is_array() {
        return Err(CatalogError(format!(
            "model catalog {} `models` must be a JSON array",
            path.display()
        )));
    }
    let models: Vec<ModelInfo> = serde_json::from_value(models_value)
        .map_err(|err| CatalogError(format!("invalid model entry in {}: {err}", path.display())))?;
    let models = validate_models(models)?;
    let updated_at = fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|dur| i64::try_from(dur.as_millis()).ok());
    Ok(LoadedModelCatalog {
        models,
        source: format!("file:{}", path.display()),
        updated_at,
    })
}

/// Trim ids and reject blank or duplicate ids.
fn validate_models(models: Vec<ModelInfo>) -> Result<Vec<ModelInfo>, CatalogError> {
    let mut seen = std::collections::HashSet::with_capacity(models.len());
    let mut out = Vec::with_capacity(models.len());
    for mut model in models {
        let id = model.id.trim();
        if id.is_empty() {
            return Err(CatalogError(
                "model catalog contains a model with an empty id".into(),
            ));
        }
        if id.len() != model.id.len() {
            model.id = id.to_string();
        }
        if !seen.insert(model.id.clone()) {
            return Err(CatalogError(format!(
                "model catalog contains duplicate model id `{}`",
                model.id
            )));
        }
        out.push(model);
    }
    Ok(out)
}

/// Filter catalog models for an optional `agent` query parameter.
///
/// - `agent == None` → every model, in catalog order;
/// - `agent == Some(a)` → generic models (`agents: null`) plus models whose
///   `agents` list contains `a`, in catalog order. When no model lists `a`
///   explicitly (an unknown agent), the result is empty rather than generic
///   models alone.
pub fn filter_models_for_agent(models: &[ModelInfo], agent: Option<&str>) -> Vec<ModelInfo> {
    let Some(agent) = agent.map(str::trim).filter(|a| !a.is_empty()) else {
        return models.to_vec();
    };
    let has_specific = models.iter().any(|model| {
        model
            .agents
            .as_ref()
            .is_some_and(|agents| agents.iter().any(|candidate| candidate == agent))
    });
    if !has_specific {
        return Vec::new();
    }
    models
        .iter()
        .filter(|model| match &model.agents {
            None => true,
            Some(agents) => agents.iter().any(|candidate| candidate == agent),
        })
        .cloned()
        .collect()
}

const CLAUDE_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh"];

#[allow(clippy::too_many_arguments)]
fn entry(
    id: &str,
    name: &str,
    provider: &str,
    group: &str,
    description: &str,
    context_window: Option<i64>,
    reasoning_effort_options: &[&str],
    default_reasoning_effort: Option<&str>,
    agents: Option<&[&str]>,
) -> ModelInfo {
    ModelInfo {
        id: id.to_string(),
        name: Some(name.to_string()),
        provider: Some(provider.to_string()),
        group: Some(group.to_string()),
        description: Some(description.to_string()),
        context_window,
        max_output_tokens: None,
        reasoning_effort_options: reasoning_effort_options
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
        default_reasoning_effort: default_reasoning_effort.map(str::to_string),
        supports_vision: Some(true),
        agents: agents.map(|list| list.iter().map(|s| (*s).to_string()).collect()),
        tags: Vec::new(),
        deprecated: None,
        source_id: None,
        source_name: None,
        source_runtime: None,
        source_protocol: None,
        available: None,
        unavailable_reason: None,
        is_current: None,
    }
}

/// Built-in model catalog used when `BERRY_MODEL_CATALOG_FILE` is unset.
pub fn builtin_models() -> Vec<ModelInfo> {
    let claude = Some(&["claude"][..]);
    let codex = Some(&["codex"][..]);
    let gemini = Some(&["gemini"][..]);
    vec![
        entry(
            "opus",
            "Opus",
            "anthropic",
            "claude",
            "Claude Opus alias (newest Opus model, 1M context)",
            Some(1_000_000),
            CLAUDE_EFFORTS,
            Some("max"),
            claude,
        ),
        entry(
            "fable",
            "Fable",
            "anthropic",
            "claude",
            "Claude Fable alias (newest Fable model, 1M context)",
            Some(1_000_000),
            CLAUDE_EFFORTS,
            Some("max"),
            claude,
        ),
        entry(
            "sonnet",
            "Sonnet",
            "anthropic",
            "claude",
            "Claude Sonnet alias (newest Sonnet model, 1M context)",
            Some(1_000_000),
            CLAUDE_EFFORTS,
            Some("max"),
            claude,
        ),
        entry(
            "haiku",
            "Haiku",
            "anthropic",
            "claude",
            "Claude Haiku alias (newest Haiku model, 1M context)",
            Some(1_000_000),
            CLAUDE_EFFORTS,
            Some("max"),
            claude,
        ),
        entry(
            "gpt-5.4",
            "GPT-5.4",
            "openai",
            "codex",
            "Codex default model (Codex App Server context window)",
            Some(258_400),
            CODEX_EFFORTS,
            None,
            codex,
        ),
        entry(
            "gpt-5.2",
            "GPT-5.2",
            "openai",
            "generic",
            "Generic OpenAI-compatible model (Pi /model example, usable by any agent)",
            Some(200_000),
            CODEX_EFFORTS,
            None,
            None,
        ),
        entry(
            "gemini-2.5-pro",
            "Gemini 2.5 Pro",
            "google",
            "gemini",
            "Gemini 2.5 Pro",
            None,
            &[],
            None,
            gemini,
        ),
        entry(
            "gemini-2.5-flash",
            "Gemini 2.5 Flash",
            "google",
            "gemini",
            "Gemini 2.5 Flash",
            None,
            &[],
            None,
            gemini,
        ),
        entry(
            "gemini-2.5-flash-lite",
            "Gemini 2.5 Flash Lite",
            "google",
            "gemini",
            "Gemini 2.5 Flash Lite",
            None,
            &[],
            None,
            gemini,
        ),
        entry(
            "gemini-3.1-pro-preview",
            "Gemini 3.1 Pro Preview",
            "google",
            "gemini",
            "Gemini 3.1 Pro Preview",
            None,
            &[],
            None,
            gemini,
        ),
        entry(
            "gemini-3-flash-preview",
            "Gemini 3 Flash Preview",
            "google",
            "gemini",
            "Gemini 3 Flash Preview",
            None,
            &[],
            None,
            gemini,
        ),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_path(name: &str) -> PathBuf {
        let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "berry-catalog-test-{}-{}-{n}-{name}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ))
    }

    #[test]
    fn builtin_catalog_is_non_empty_with_unique_ids_and_covers_agents() {
        let catalog = load_model_catalog(None).expect("builtin catalog");
        assert_eq!(catalog.source, "builtin");
        assert!(catalog.updated_at.is_none());
        assert!(
            (5..=15).contains(&catalog.models.len()),
            "builtin size = {}",
            catalog.models.len()
        );
        let unique: std::collections::HashSet<_> = catalog.models.iter().map(|m| &m.id).collect();
        assert_eq!(
            unique.len(),
            catalog.models.len(),
            "builtin ids must be unique"
        );
        assert!(
            catalog
                .models
                .iter()
                .all(|m| !m.id.trim().is_empty() && m.name.is_some()),
            "builtin entries need ids and names"
        );
        assert!(catalog.models.iter().any(|m| m.id == "opus"));
        assert!(catalog.models.iter().any(|m| m.id == "gpt-5.4"));
        assert!(!catalog.models.iter().any(|m| m.id == "gpt-5.5"));
        assert!(catalog.models.iter().any(|m| m.agents.is_none()));
        assert!(catalog.models.iter().any(|m| {
            m.agents
                .as_deref()
                .is_some_and(|a| a.contains(&"codex".to_string()))
        }));
    }

    #[test]
    fn filter_models_for_agent_includes_generic_and_rejects_unknown() {
        let catalog = load_model_catalog(None).expect("builtin catalog");
        let claude = filter_models_for_agent(&catalog.models, Some("claude"));
        assert!(!claude.is_empty());
        assert!(claude.iter().all(|m| {
            m.agents
                .as_ref()
                .is_none_or(|agents| agents.iter().any(|a| a == "claude"))
        }));
        assert!(
            claude.iter().any(|m| m.agents.is_none()),
            "generic models must be included when filtering by a known agent"
        );
        assert!(
            claude.iter().any(|m| m.id == "opus"),
            "claude-specific models included"
        );
        assert!(
            !claude.iter().any(|m| m.id == "gpt-5.4"),
            "other agent's models must be excluded"
        );

        let codex = filter_models_for_agent(&catalog.models, Some("codex"));
        assert!(codex.iter().any(|m| m.id == "gpt-5.4"));
        assert!(codex.iter().any(|m| m.id == "gpt-5.2"));
        assert!(!codex.iter().any(|m| m.id == "opus"));

        assert!(
            filter_models_for_agent(&catalog.models, Some("unknown-agent")).is_empty(),
            "unknown agent yields empty list"
        );
        assert!(
            filter_models_for_agent(&catalog.models, Some("  ")).len() == catalog.models.len(),
            "blank agent param means no filter"
        );
        assert_eq!(
            filter_models_for_agent(&catalog.models, None).len(),
            catalog.models.len()
        );
    }

    #[test]
    fn file_catalog_accepts_envelope_and_bare_array() {
        let path = temp_path("catalog.json");
        fs::write(
            &path,
            r#"{"models":[{"id":"alpha","agents":["claude"]},{"id":"universal"}]}"#,
        )
        .unwrap();
        let catalog = load_model_catalog(Some(&path)).expect("envelope catalog");
        assert_eq!(catalog.models.len(), 2);
        assert_eq!(catalog.models[0].id, "alpha");
        assert_eq!(catalog.models[1].id, "universal");
        assert_eq!(catalog.source, format!("file:{}", path.display()));
        assert!(catalog.updated_at.is_some(), "file mtime should be set");

        fs::write(&path, r#"[{"id":"beta","agents":["codex"]}]"#).unwrap();
        let bare = load_model_catalog(Some(&path)).expect("bare array catalog");
        assert_eq!(bare.models.len(), 1);
        assert_eq!(bare.models[0].id, "beta");
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn file_catalog_errors_on_missing_invalid_blank_and_duplicate() {
        let missing = temp_path("missing.json");
        let err = load_model_catalog(Some(&missing)).unwrap_err();
        assert!(err.0.contains("failed to read"), "{err}");

        let path = temp_path("bad.json");
        fs::write(&path, "{not json").unwrap();
        let err = load_model_catalog(Some(&path)).unwrap_err();
        assert!(err.0.contains("invalid JSON"), "{err}");

        fs::write(&path, r#"{"notModels":[]}"#).unwrap();
        let err = load_model_catalog(Some(&path)).unwrap_err();
        assert!(err.0.contains("`models`"), "{err}");

        fs::write(&path, r#"[{"id":"  "}]"#).unwrap();
        let err = load_model_catalog(Some(&path)).unwrap_err();
        assert!(err.0.contains("empty id"), "{err}");

        fs::write(&path, r#"[{"id":"dup"},{"id":" dup "}]"#).unwrap();
        let err = load_model_catalog(Some(&path)).unwrap_err();
        assert!(err.0.contains("duplicate model id `dup`"), "{err}");

        // Missing fields are tolerated (serde defaults).
        fs::write(&path, r#"[{"id":"bare"}]"#).unwrap();
        let ok = load_model_catalog(Some(&path)).expect("minimal model");
        assert!(ok.models[0].reasoning_effort_options.is_empty());
        assert!(ok.models[0].agents.is_none());
        let _ = fs::remove_file(&path);
    }
}
