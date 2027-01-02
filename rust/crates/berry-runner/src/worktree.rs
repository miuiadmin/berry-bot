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

fn scrub(cmd: &mut Command) {
    for key in crate::child_env::secret_env_keys() {
        cmd.env_remove(key);
    }
}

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

fn random_4hex() -> String {
    let rng = ring::rand::SystemRandom::new();
    let mut bytes = [0u8; 2];
    if ring::rand::SecureRandom::fill(&rng, &mut bytes).is_err() {
        let fallback = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.subsec_nanos() as u16)
            .unwrap_or(1);
        bytes = fallback.to_le_bytes();
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Legacy `<MMDD>-<4 hex>` default worktree name (`legacy-worktree.json`).
fn default_worktree_name() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as libc::time_t)
        .unwrap_or(0);
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let local = unsafe { libc::localtime_r(&secs, &mut tm) };
    let (month, day) = if local.is_null() {
        (1, 1)
    } else {
        (tm.tm_mon + 1, tm.tm_mday)
    };
    format!("{month:02}{day:02}-{}", random_4hex())
}

/// Normalize a user-provided worktree label into a directory name, exactly as
/// the legacy runner did: lowercase, every run of non `[a-z0-9]` becomes `-`,
/// trim leading/trailing `-`, and fall back to `<MMDD>-<4 hex>` when empty.
pub fn sanitize_worktree_name(raw: Option<&str>) -> String {
    let raw = raw.map(str::trim).unwrap_or("");
    let mut out = String::new();
    let mut pending_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            if pending_dash && !out.is_empty() {
                out.push('-');
            }
            pending_dash = false;
            out.push(ch.to_ascii_lowercase());
        } else {
            pending_dash = true;
        }
        if out.len() >= 80 {
            break;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() {
        default_worktree_name()
    } else {
        out
    }
}

fn branch_exists(repo_dir: &Path, branch: &str) -> bool {
    let mut cmd = Command::new("git");
    scrub(&mut cmd);
    cmd.env("SUDO_ASKPASS", "/bin/false")
        .args([
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ])
        .current_dir(repo_dir)
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<String, RpcError> {
    let mut git = Command::new("git");
    scrub(&mut git);
    let output = git
        .env("SUDO_ASKPASS", "/bin/false")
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

/// Create a sibling Git worktree for `repo_dir` from `HEAD`, matching the
/// legacy contract (`legacy-worktree.json`): directory
/// `<repo_parent>/<repo_name>-worktrees/<name>` on branch `berry-bot-<name>`,
/// up to 5 attempts (the first uses the normalized base name, retries append
/// `-<4 hex>`), skipping an existing path or branch.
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

    let base_name = sanitize_worktree_name(requested_name);
    let worktrees_root = parent.join(format!("{repo_name}-worktrees"));
    std::fs::create_dir_all(&worktrees_root).map_err(|err| {
        rpc_err(
            "io_error",
            format!("cannot create worktrees directory: {err}"),
        )
    })?;

    let mut last_error: Option<RpcError> = None;
    for attempt in 0..5 {
        let name = if attempt == 0 {
            base_name.clone()
        } else {
            format!("{base_name}-{}", random_4hex())
        };
        let branch = format!("berry-bot-{name}");
        let candidate_path = worktrees_root.join(&name);
        if candidate_path.exists() || branch_exists(&toplevel, &branch) {
            last_error = Some(rpc_err(
                "already_exists",
                "worktree name or branch already exists",
            ));
            continue;
        }
        let target_str = candidate_path.to_string_lossy().to_string();
        if let Err(err) = run_git(
            &toplevel,
            &["worktree", "add", "-b", &branch, &target_str, "HEAD"],
        ) {
            let _ = std::fs::remove_dir_all(&candidate_path);
            last_error = Some(err);
            continue;
        }
        return Ok(WorktreeCreated {
            worktree_path: target_str,
            branch,
            base_path: toplevel.to_string_lossy().to_string(),
            name,
            created_at: Some(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0),
            ),
        });
    }
    Err(last_error.unwrap_or_else(|| rpc_err("git_error", "could not create a worktree")))
}

/// Remove a worktree the hub created for a session (`hub.local
/// gitWorktreeRemove`), only when it sits under the expected sibling
/// `<repo>-worktrees/` root of `repo_dir` (canonical paths). `Ok` when it is
/// already gone — removal is idempotent.
pub fn remove_worktree(repo_dir: &Path, worktree_path: &Path) -> Result<(), RpcError> {
    let toplevel = PathBuf::from(run_git(repo_dir, &["rev-parse", "--show-toplevel"])?);
    let repo_name = toplevel
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| rpc_err("git_error", "cannot determine repository directory name"))?;
    let parent = toplevel
        .parent()
        .ok_or_else(|| rpc_err("git_error", "repository has no parent directory"))?;
    let worktrees_root = parent.join(format!("{repo_name}-worktrees"));
    let root = std::fs::canonicalize(&worktrees_root)
        .map_err(|_| rpc_err("invalid_params", "not a worktree made for this repository"))?;
    let target = match std::fs::canonicalize(worktree_path) {
        Ok(target) => target,
        Err(_) => {
            // Already gone: prune the stale metadata entry, if any.
            let _ = run_git(&toplevel, &["worktree", "prune"]);
            return Ok(());
        }
    };
    if !target.starts_with(&root) {
        return Err(rpc_err(
            "invalid_params",
            "worktree is outside this repository's worktrees directory",
        ));
    }
    run_git(
        &toplevel,
        &["worktree", "remove", "--force", &target.to_string_lossy()],
    )?;
    Ok(())
}

/// Export the legacy `BERRY_WORKTREE_*` contract into an agent's child
/// process when the session runs in a git worktree (Berry 2.1 `RC-M7`,
/// `rust/docs/parity/fixtures/legacy-worktree.json`). No-op otherwise; only
/// these five variables, never tokens.
pub fn apply_worktree_env(
    cmd: &mut tokio::process::Command,
    worktree: Option<&berry_protocol::WorktreeInfo>,
) {
    for key in crate::child_env::secret_env_keys() {
        cmd.env_remove(key);
    }
    // Agent child processes must never be able to answer an OS sudo prompt.
    cmd.env("SUDO_ASKPASS", "/bin/false");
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
    fn sanitize_normalizes_like_the_legacy_runner() {
        assert_eq!(
            sanitize_worktree_name(Some("feat/my-fix_1")),
            "feat-my-fix-1"
        );
        assert_eq!(
            sanitize_worktree_name(Some("Hello   World!!")),
            "hello-world"
        );
        assert_eq!(sanitize_worktree_name(Some("../escape")), "escape");
        assert_eq!(
            sanitize_worktree_name(Some("-leading-dash")),
            "leading-dash"
        );
        assert_eq!(sanitize_worktree_name(Some("/abs/path")), "abs-path");
        let default = sanitize_worktree_name(None);
        assert_eq!(default.len(), 9, "{default}"); // MMDD-4hex
        assert_eq!(default.as_bytes()[4], b'-', "{default}");
        assert!(
            default[..4].chars().all(|c| c.is_ascii_digit()),
            "{default}"
        );
        assert!(
            default[5..].chars().all(|c| c.is_ascii_hexdigit()),
            "{default}"
        );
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
        assert_eq!(created.name, "feat-worktree-check");
        assert_eq!(created.branch, "berry-bot-feat-worktree-check");
        assert_eq!(
            wt_path.file_name().and_then(|s| s.to_str()),
            Some("feat-worktree-check")
        );
        assert_eq!(
            run_git(&wt_path, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap(),
            "berry-bot-feat-worktree-check"
        );
        // Same hint again collides on path/branch and retries with a suffix.
        let second = create_worktree(&repo, Some("feat/worktree-check")).unwrap();
        assert_ne!(second.name, created.name);
        assert!(second.branch.starts_with("berry-bot-feat-worktree-check-"));
        remove_worktree(&repo, Path::new(&second.worktree_path)).unwrap();

        remove_worktree(&repo, &wt_path).unwrap();
        assert!(!wt_path.exists(), "worktree directory removed");
        remove_worktree(&repo, &wt_path).expect("removal is idempotent");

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
            .filter(|(_, v)| v.is_some())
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
        assert_eq!(
            env.len(),
            6,
            "five contract variables + SUDO_ASKPASS: {env:?}"
        );
        assert_eq!(get("SUDO_ASKPASS").as_deref(), Some("/bin/false"));

        let mut bare = tokio::process::Command::new("true");
        apply_worktree_env(&mut bare, None);
        let bare_env: Vec<_> = bare
            .as_std()
            .get_envs()
            .filter(|(_, v)| v.is_some())
            .collect();
        assert_eq!(bare_env.len(), 1);
        assert!(bare_env.iter().any(|(k, _)| *k == "SUDO_ASKPASS"));
    }
}
