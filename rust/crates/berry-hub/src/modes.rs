//! Session permission / interaction modes (D-03).
//!
//! The canonical vocabulary mirrors the legacy `shared/src/modes.ts`
//! `PERMISSION_MODES` list. `permission_mode` is additionally constrained to
//! the session agent/flavor's allowed modes (ported from the legacy
//! `shared/src/flavors.ts` `permissionModes` tables), and an explicit machine
//! capability allowlist (`capabilities.permissionModes` / `interactionModes`)
//! narrows the set further when declared by the runner.

use berry_protocol::SessionModeDto;
use berry_store::SessionRow;
use serde_json::Value;

/// Canonical permission mode vocabulary (legacy `shared/src/modes.ts`).
pub const PERMISSION_MODES: &[&str] = &[
    "default",
    "acceptEdits",
    "auto",
    "bypassPermissions",
    "plan",
    "ask",
    "debug",
    "autoReview",
    "read-only",
    "safe-yolo",
    "yolo",
    "request-review",
    "always-proceed",
];

/// Interaction modes use the same canonical vocabulary (e.g. `default`,
/// `plan`, `ask`, ...). No per-flavor allowlist is applied to this axis.
pub const INTERACTION_MODES: &[&str] = PERMISSION_MODES;

/// Fallback allowlist for unknown/missing flavors (legacy behavior: Claude).
pub const DEFAULT_PERMISSION_MODES: &[&str] = &[
    "default",
    "acceptEdits",
    "auto",
    "bypassPermissions",
    "plan",
];

pub fn is_known_permission_mode(mode: &str) -> bool {
    PERMISSION_MODES.contains(&mode)
}

pub fn is_known_interaction_mode(mode: &str) -> bool {
    INTERACTION_MODES.contains(&mode)
}

/// Allowed permission modes for an agent/flavor key (ported from
/// `shared/src/flavors.ts`; unknown flavors fall back to Claude's list).
pub fn permission_modes_for_flavor(flavor: &str) -> &'static [&'static str] {
    match flavor {
        "agy" => &["request-review", "acceptEdits", "plan", "always-proceed"],
        "claude" => DEFAULT_PERMISSION_MODES,
        "codex" => &["default", "read-only", "autoReview", "yolo"],
        "dsh" => &["default", "read-only", "safe-yolo", "yolo"],
        "copilot" => &["default", "read-only", "safe-yolo", "yolo"],
        "cursor" => &["default", "plan", "ask", "debug", "autoReview", "yolo"],
        "gemini" => &["default", "read-only", "safe-yolo", "yolo"],
        "grok" => &["default", "auto", "plan", "bypassPermissions"],
        "kimi" => &["default", "read-only", "safe-yolo", "yolo"],
        "opencode" => &["default", "plan", "yolo"],
        "pi" => &[],
        "hermes" => &["default", "safe-yolo", "yolo"],
        "berry" => &["default", "read-only", "safe-yolo", "yolo"],
        "zcode" => &["default", "read-only", "safe-yolo", "yolo"],
        _ => DEFAULT_PERMISSION_MODES,
    }
}

pub fn is_permission_mode_allowed_for_flavor(mode: &str, flavor: &str) -> bool {
    permission_modes_for_flavor(flavor).contains(&mode)
}

/// The session's agent/flavor key: `metadata.flavor` when present and
/// non-blank, else `session.agent`, else `"claude"`.
pub fn flavor_for_session(session: &SessionRow) -> String {
    session
        .metadata
        .as_ref()
        .and_then(|meta| meta.get("flavor"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            session
                .agent
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "claude".to_string())
}

/// Read an explicit mode allowlist from a machine's `capabilities` JSON.
///
/// `Some(list)` (including an empty list) means the machine declared a
/// constraint on that axis; `None` means no constraint is declared. Both
/// camelCase and snake_case keys are accepted.
pub fn machine_mode_allowlist(
    capabilities: Option<&Value>,
    camel_key: &str,
    snake_key: &str,
) -> Option<Vec<String>> {
    let object = capabilities?.as_object()?;
    let value = object.get(camel_key).or_else(|| object.get(snake_key))?;
    let array = value.as_array()?;
    Some(
        array
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
    )
}

/// Build the protocol [`SessionModeDto`] from a session row.
pub fn mode_dto_for_session(session: &SessionRow) -> SessionModeDto {
    SessionModeDto {
        mode: None,
        permission_mode: session.permission_mode.clone(),
        interaction_mode: session.interaction_mode.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vocabulary_matches_legacy_modes_ts() {
        for mode in [
            "default",
            "acceptEdits",
            "auto",
            "bypassPermissions",
            "plan",
            "ask",
            "debug",
            "autoReview",
            "read-only",
            "safe-yolo",
            "yolo",
            "request-review",
            "always-proceed",
        ] {
            assert!(is_known_permission_mode(mode), "{mode}");
            assert!(is_known_interaction_mode(mode), "{mode}");
        }
        assert!(!is_known_permission_mode("bogus"));
        assert!(!is_known_interaction_mode(""));
    }

    #[test]
    fn flavor_allowlists_match_legacy_flavors_ts() {
        assert!(is_permission_mode_allowed_for_flavor("plan", "claude"));
        assert!(!is_permission_mode_allowed_for_flavor("yolo", "claude"));
        assert!(is_permission_mode_allowed_for_flavor(
            "acceptEdits",
            "claude"
        ));
        assert!(is_permission_mode_allowed_for_flavor("yolo", "codex"));
        assert!(!is_permission_mode_allowed_for_flavor(
            "acceptEdits",
            "codex"
        ));
        assert!(is_permission_mode_allowed_for_flavor("ask", "cursor"));
        assert!(is_permission_mode_allowed_for_flavor("plan", "opencode"));
        assert!(is_permission_mode_allowed_for_flavor("yolo", "opencode"));
        assert!(!is_permission_mode_allowed_for_flavor("default", "pi"));
        assert!(permission_modes_for_flavor("pi").is_empty());
        // Unknown flavors fall back to Claude's list.
        assert!(is_permission_mode_allowed_for_flavor(
            "bypassPermissions",
            "unknown-flavor"
        ));
        assert!(!is_permission_mode_allowed_for_flavor(
            "yolo",
            "unknown-flavor"
        ));
    }

    #[test]
    fn session_flavor_prefers_metadata_then_agent() {
        let mut session = SessionRow {
            id: "s".into(),
            namespace: "default".into(),
            machine_id: None,
            tag: None,
            agent: Some("codex".into()),
            model: None,
            cwd: None,
            status: "active".into(),
            title: None,
            title_locked: false,
            pinned: false,
            pinned_at: None,
            permission_mode: None,
            interaction_mode: None,
            metadata: None,
            epoch: 0,
            last_seq: 0,
            last_event_at: None,
            created_at: 0,
            updated_at: 0,
        };
        assert_eq!(flavor_for_session(&session), "codex");
        session.metadata = Some(serde_json::json!({"flavor": "claude"}));
        assert_eq!(flavor_for_session(&session), "claude");
        session.agent = None;
        session.metadata = None;
        assert_eq!(flavor_for_session(&session), "claude");
    }

    #[test]
    fn machine_capability_allowlist_reads_camel_and_snake() {
        let caps = serde_json::json!({
            "permissionModes": ["default", "plan"],
            "interaction_modes": ["default"]
        });
        assert_eq!(
            machine_mode_allowlist(Some(&caps), "permissionModes", "permission_modes"),
            Some(vec!["default".to_string(), "plan".to_string()])
        );
        assert_eq!(
            machine_mode_allowlist(Some(&caps), "interactionModes", "interaction_modes"),
            Some(vec!["default".to_string()])
        );
        assert_eq!(
            machine_mode_allowlist(
                Some(&serde_json::json!({"test": true})),
                "permissionModes",
                "permission_modes"
            ),
            None
        );
        assert_eq!(
            machine_mode_allowlist(
                Some(&serde_json::json!({"permissionModes": []})),
                "permissionModes",
                "permission_modes"
            ),
            Some(vec![])
        );
    }
}
