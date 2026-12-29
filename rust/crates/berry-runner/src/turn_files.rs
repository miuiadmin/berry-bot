//! Where the files a turn writes for its agent go: Claude Code's settings
//! file, dsh's session overlay and its sidecar bridges' files. Each is
//! fresh for a turn and gone when it is over, may carry the session's token,
//! and must sit outside every session's working directory — where the
//! agent's tools do not look — while staying this user's own.
//!
//! The runner, which knows its state directory, names the place for every
//! turn it runs ([`crate::turn::TurnRunner::with_turn_files_dir`]). The
//! environment is not asked when a turn runs: what this process inherited
//! says nothing about the runner a turn serves — on a machine that runs one,
//! it is that runner's own configuration, and a turn run from elsewhere
//! (a test) wrote beside its files (2026-12-29).

use std::path::{Path, PathBuf};

/// The turns' files under `state_dir`, or — a runner without a state
/// directory, or a turn run on its own — this user's temporary directory.
pub fn under(state_dir: Option<&Path>) -> PathBuf {
    state_dir
        .map(|dir| dir.join("tmp"))
        .unwrap_or_else(|| std::env::temp_dir().join("berry-runner"))
}

/// Claude Code's settings files of a turn (`--settings`, `--mcp-config`).
pub fn claude_settings_dir(turn_files_dir: &Path) -> PathBuf {
    turn_files_dir.join("claude-settings")
}

/// dsh's session overlay of a turn (`--patch`).
pub fn dsh_overlay_dir(turn_files_dir: &Path) -> PathBuf {
    turn_files_dir.join("dsh-overlays")
}

/// The files of dsh's sidecar bridges of a turn.
pub fn dsh_bridges_dir(turn_files_dir: &Path) -> PathBuf {
    turn_files_dir.join("dsh-bridges")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_state_directory_names_the_place_and_without_one_it_is_the_users_temporary_directory() {
        assert_eq!(
            under(Some(Path::new("/state"))),
            PathBuf::from("/state/tmp")
        );
        assert_eq!(under(None), std::env::temp_dir().join("berry-runner"));
        let root = under(Some(Path::new("/state")));
        assert_eq!(
            claude_settings_dir(&root),
            PathBuf::from("/state/tmp/claude-settings")
        );
        assert_eq!(
            dsh_overlay_dir(&root),
            PathBuf::from("/state/tmp/dsh-overlays")
        );
        assert_eq!(
            dsh_bridges_dir(&root),
            PathBuf::from("/state/tmp/dsh-bridges")
        );
    }
}
