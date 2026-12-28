//! Permission modes (D-03): the vocabulary, and which each agent flavor has.
//!
//! Shared by the hub — which validates a switch — and the store, which
//! gives a session its mode as it is created, and reads what the old hub
//! recorded where a session's column is still empty.

/// Canonical permission mode vocabulary (the old `shared/src/modes.ts`).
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

/// Allowed permission modes for a flavor that has no list of its own (the
/// old hub's: Claude's).
pub const DEFAULT_PERMISSION_MODES: &[&str] = &[
    "default",
    "acceptEdits",
    "auto",
    "bypassPermissions",
    "plan",
];

/// Allowed permission modes for an agent flavor (the old
/// `shared/src/flavors.ts` `permissionModes` tables; a flavor that has no
/// entry takes Claude's list).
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

/// Whether `mode` is one the flavor may be launched in.
pub fn is_permission_mode_allowed_for_flavor(mode: &str, flavor: &str) -> bool {
    permission_modes_for_flavor(flavor).contains(&mode)
}

/// The modes that mean "work without asking", in the order a flavor's own
/// name for it is picked (the old `YOLO_EQUIVALENTS`).
const UNRESTRICTED: &[&str] = &["yolo", "always-proceed", "bypassPermissions"];

/// The mode a flavor works without asking in: the first of the unrestricted
/// names it has. `None` for a flavor that has none (pi is never asked).
pub fn unrestricted_permission_mode(flavor: &str) -> Option<&'static str> {
    let launch = permission_modes_for_flavor(flavor);
    UNRESTRICTED
        .iter()
        .copied()
        .find(|mode| launch.contains(mode))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_flavor_gets_its_own_name_for_unrestricted_work() {
        assert_eq!(
            unrestricted_permission_mode("claude"),
            Some("bypassPermissions")
        );
        assert_eq!(unrestricted_permission_mode("dsh"), Some("yolo"));
        assert_eq!(unrestricted_permission_mode("agy"), Some("always-proceed"));
        assert_eq!(unrestricted_permission_mode("pi"), None);
        assert_eq!(
            unrestricted_permission_mode("whatever"),
            Some("bypassPermissions")
        );
    }
}
