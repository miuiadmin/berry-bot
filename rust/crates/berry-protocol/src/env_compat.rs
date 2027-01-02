//! Migration aliases between the canonical `BERRY_RUNTIME_*` environment
//! names and the legacy `BERRY_RUNNER_*` names (`2.2-W0-12` / L-19).
//!
//! The runtime, hub and CLI read the legacy spellings internally today so an
//! upgraded binary keeps accepting an unchanged `runner.env` / launch script.
//! [`install_aliases`] mirrors every canonical value onto its legacy name and
//! vice versa at process startup, so either spelling works for the migration
//! window. The legacy aliases are removed once deployments are migrated.

use std::ffi::OsString;

pub const LEGACY_PREFIX: &str = "BERRY_RUNNER_";
pub const CANONICAL_PREFIX: &str = "BERRY_RUNTIME_";

/// The canonical spelling of an environment variable name, when it belongs to
/// the migrated `BERRY_RUNNER_*` namespace.
pub fn canonical_name(name: &str) -> Option<String> {
    name.strip_prefix(LEGACY_PREFIX)
        .map(|suffix| format!("{CANONICAL_PREFIX}{suffix}"))
}

/// The legacy spelling of a canonical `BERRY_RUNTIME_*` variable.
pub fn legacy_name(name: &str) -> Option<String> {
    name.strip_prefix(CANONICAL_PREFIX)
        .map(|suffix| format!("{LEGACY_PREFIX}{suffix}"))
}

fn non_empty(value: Option<OsString>) -> Option<OsString> {
    value.filter(|v| !v.is_empty())
}

/// Mirror `BERRY_RUNTIME_*` and `BERRY_RUNNER_*` variables at process start.
/// The canonical name wins when both are set.
///
/// Must run before the process starts worker threads: it calls `set_var`, which
/// is only sound while the environment is still single-threaded. Every binary
/// entry point calls it synchronously before building a Tokio runtime.
pub fn install_aliases() {
    let snapshot: Vec<(String, OsString)> = std::env::vars_os()
        .filter_map(|(key, value)| key.into_string().ok().map(|key| (key, value)))
        .collect();
    // Canonical args: first pass copies canonical -> legacy (canonical wins).
    for (key, value) in &snapshot {
        let Some(legacy) = legacy_name(key) else {
            continue;
        };
        if non_empty(Some(value.clone())).is_some() {
            // SAFETY: documented single-threaded startup requirement.
            unsafe { std::env::set_var(legacy, value) };
        }
    }
    // Legacy-only args: copy legacy -> canonical when the canonical name is
    // absent, so children and new-name readers see the configured value too.
    for (key, value) in &snapshot {
        let Some(canonical) = canonical_name(key) else {
            continue;
        };
        if non_empty(Some(value.clone())).is_some()
            && non_empty(std::env::var_os(&canonical)).is_none()
        {
            // SAFETY: documented single-threaded startup requirement.
            unsafe { std::env::set_var(canonical, value) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_map_between_legacy_and_canonical_prefixes() {
        assert_eq!(
            canonical_name("BERRY_RUNNER_STATE_DIR").as_deref(),
            Some("BERRY_RUNTIME_STATE_DIR")
        );
        assert_eq!(
            legacy_name("BERRY_RUNTIME_TOKEN").as_deref(),
            Some("BERRY_RUNNER_TOKEN")
        );
        assert_eq!(canonical_name("BERRY_AGENT_SPEC"), None);
        assert_eq!(legacy_name("BERRY_HUB_URL"), None);
    }
}
