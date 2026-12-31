//! Git worktree creation for `hub.local` (`op: "gitWorktreeCreate"`, Berry 2.1 `RC-M7`).
//!
//! Creates an isolated sibling worktree `<repo_parent>/<repo_name>-worktrees/<name>`
//! on a fresh branch from `HEAD` (`git worktree add -b <branch> <path> HEAD`),
//! sanitizing user-supplied names against path traversal and cleaning up any
//! half-created directory on failure.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use berry_protocol::RpcError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeCreated {
    pub worktree_path: String,
    pub branch: String,
    pub base_path: String,
    pub name: String,
    /// Epoch ms when the worktree was made (`BERRY_WORKTREE_CREATED_AT`).
    pub created_at: Option<i64>,
}

fn rpc_err(code: &str, message: impl Into<String>) -> RpcError {
    RpcError::new(code, message.into())
}

/// Sanitize a user-provided worktree / branch label (or synthesize one).
/// Rejects path traversal (`..`), leading dashes/slashes, and control chars.
pub fn sanitize_worktree_name(raw: Option<&str>) -> Result<String, RpcError> {
    let trimmed = raw.map(str::trim).unwrap_or("");
    if trimmed.is_empty() {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        return Ok(format!("wt-{:x}", secs & 0xffff_ffff));
    }
    if trimmed.contains("..")
        || trimmed.starts_with('-')
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.contains('\\')
        || trimmed.len() > 80
    {
        return Err(rpc_err("invalid_params", "invalid worktree name"));
    }
    let valid = trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/'));
    if !valid {
        return Err(rpc_err(
            "invalid_params",
            "worktree name may only contain letters, digits, '-', '_', '.', or '/'",
        ));
    }
    Ok(trimmed.to_string())
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<String, RpcError> {
    let output = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|err| rpc_err("git_error", format!("failed to run git: {err}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(rpc_err(
            "git_error",
            if stderr.is_empty() {
                format!("git {} failed with {}", args.join(" "), output.status)
            } else {
                stderr
            },
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Create a sibling Git worktree for `repo_dir` from `HEAD`.
pub fn create_worktree(
    repo_dir: &Path,
    requested_name: Option<&str>,
) -> Result<WorktreeCreated, RpcError> {
    if !repo_dir.is_dir() {
        return Err(rpc_err(
            "not_found",
            format!("directory does not exist: {}", repo_dir.display()),
        ));
    }
    let toplevel = PathBuf::from(run_git(repo_dir, &["rev-parse", "--show-toplevel"])?);
    let repo_name = toplevel
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| rpc_err("git_error", "cannot determine repository directory name"))?;
    let parent = toplevel
        .parent()
        .ok_or_else(|| rpc_err("git_error", "repository has no parent directory"))?;

    let branch_base = sanitize_worktree_name(requested_name)?;
    let dir_leaf = branch_base.replace('/', "-");
    let worktrees_root = parent.join(format!("{repo_name}-worktrees"));
    std::fs::create_dir_all(&worktrees_root).map_err(|err| {
        rpc_err(
            "io_error",
            format!("cannot create worktrees directory: {err}"),
        )
    })?;

    // Avoid colliding with an existing worktree path or branch.
    let mut candidate_branch = branch_base.clone();
    let mut candidate_path = worktrees_root.join(&dir_leaf);
    if candidate_path.exists() {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.subsec_micros())
            .unwrap_or(1);
        candidate_branch = format!("{branch_base}-{suffix:x}");
        candidate_path = worktrees_root.join(format!("{dir_leaf}-{suffix:x}"));
    }

    let target_str = candidate_path.to_string_lossy().to_string();
    let result = run_git(
        &toplevel,
        &[
            "worktree",
            "add",
            "-b",
            &candidate_branch,
            &target_str,
            "HEAD",
        ],
    );
    if let Err(err) = result {
        // Best-effort cleanup of any partial directory on failure.
        let _ = std::fs::remove_dir_all(&candidate_path);
        return Err(err);
    }

    Ok(WorktreeCreated {
        worktree_path: target_str,
        branch: candidate_branch,
        base_path: toplevel.to_string_lossy().to_string(),
        name: branch_base,
        created_at: Some(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0),
        ),
    })
}

/// Export the legacy `BERRY_WORKTREE_*` contract into an agent's child
/// process when the session runs in a git worktree (Berry 2.1 `RC-M7`,
/// `rust/docs/parity/fixtures/legacy-worktree.json`). No-op otherwise; only
/// these five variables, never tokens.
pub fn apply_worktree_env(
    cmd: &mut tokio::process::Command,
    worktree: Option<&berry_protocol::WorktreeInfo>,
) {
    let Some(worktree) = worktree else {
        return;
    };
    cmd.env("BERRY_WORKTREE_BASE_PATH", &worktree.base_path);
    cmd.env("BERRY_WORKTREE_BRANCH", &worktree.branch);
    cmd.env("BERRY_WORKTREE_NAME", &worktree.name);
    cmd.env("BERRY_WORKTREE_PATH", &worktree.worktree_path);
    cmd.env(
        "BERRY_WORKTREE_CREATED_AT",
        worktree.created_at.unwrap_or_default().to_string(),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_rejects_traversal_and_accepts_branch_names() {
        assert_eq!(
            sanitize_worktree_name(Some("feat/my-fix_1")).unwrap(),
            "feat/my-fix_1"
        );
        assert!(sanitize_worktree_name(Some("../escape")).is_err());
        assert!(sanitize_worktree_name(Some("-leading-dash")).is_err());
        assert!(sanitize_worktree_name(Some("/abs/path")).is_err());
        assert!(sanitize_worktree_name(Some("bad space")).is_err());
        assert!(sanitize_worktree_name(None).unwrap().starts_with("wt-"));
    }

    #[test]
    fn create_worktree_creates_sibling_git_worktree_on_new_branch() {
        let root = std::env::temp_dir().join(format!(
            "berry-wt-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let repo = root.join("demo-repo");
        std::fs::create_dir_all(&repo).unwrap();
        run_git(&repo, &["init"]).unwrap();
        run_git(&repo, &["config", "user.email", "test@berry.local"]).unwrap();
        run_git(&repo, &["config", "user.name", "Berry Test"]).unwrap();
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        run_git(&repo, &["add", "README.md"]).unwrap();
        run_git(&repo, &["commit", "-m", "init"]).unwrap();

        let created = create_worktree(&repo, Some("feat/worktree-check")).unwrap();
        let wt_path = PathBuf::from(&created.worktree_path);
        assert!(wt_path.is_dir());
        assert!(wt_path.join(".git").is_file());
        assert_eq!(created.branch, "feat/worktree-check");
        assert_eq!(
            run_git(&wt_path, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap(),
            "feat/worktree-check"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn worktree_env_exports_the_five_legacy_variables_and_nothing_without_a_worktree() {
        let info = berry_protocol::WorktreeInfo {
            worktree_path: "/repo-worktrees/wt1".into(),
            branch: "berry-bot-wt1".into(),
            base_path: "/repo".into(),
            name: "wt1".into(),
            created_at: Some(1_700_000_000_000),
        };
        let mut cmd = tokio::process::Command::new("true");
        apply_worktree_env(&mut cmd, Some(&info));
        let env: Vec<(String, Option<String>)> = cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|v| v.to_string_lossy().into_owned()),
                )
            })
            .collect();
        let get = |name: &str| {
            env.iter()
                .find(|(k, _)| k == name)
                .and_then(|(_, v)| v.clone())
        };
        assert_eq!(get("BERRY_WORKTREE_BASE_PATH").as_deref(), Some("/repo"));
        assert_eq!(
            get("BERRY_WORKTREE_BRANCH").as_deref(),
            Some("berry-bot-wt1")
        );
        assert_eq!(get("BERRY_WORKTREE_NAME").as_deref(), Some("wt1"));
        assert_eq!(
            get("BERRY_WORKTREE_PATH").as_deref(),
            Some("/repo-worktrees/wt1")
        );
        assert_eq!(
            get("BERRY_WORKTREE_CREATED_AT").as_deref(),
            Some("1700000000000")
        );
        assert_eq!(env.len(), 5, "exactly the five contract variables: {env:?}");

        let mut bare = tokio::process::Command::new("true");
        apply_worktree_env(&mut bare, None);
        assert_eq!(bare.as_std().get_envs().count(), 0);
    }
}
