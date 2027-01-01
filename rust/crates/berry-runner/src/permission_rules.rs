//! What an "always allow" leaves behind for a session.
//!
//! A person who answers a permission request with *allow always* means: not
//! again for **this exact request**, in this session, in later turns too. The
//! agents do not keep that across turns — Berry runs Claude and Codex one
//! process per turn, and an ACP agent's session-scoped grant dies with it — so
//! the runner keeps it in `permission-rules.json` under its state dir and
//! answers the agent itself when a later request matches a rule.
//!
//! Rules are deliberately narrow and fail closed:
//!
//! - `command` — the **exact argv** of every simple command in the request
//!   (after shell unquoting and path canonicalisation). There are no
//!   first-word, first-two-words or subcommand prefix rules: allowing
//!   `rm -rf build` does not allow any other `rm`, `git commit -m a` does not
//!   allow another commit message, and `git -C repo commit` never turns into
//!   a prefix that reaches `git -C repo push`. Shells, interpreters and
//!   destructive/file utilities are never remembered at all; compound
//!   commands match only when every part is covered by an existing rule.
//! - `path` — one exact file (resolved: `~`/`$HOME`, cwd, `..`, symlinks).
//! - `dir` — an explicit directory grant (`grantRoot` / `grant_root`), which
//!   covers that directory and its descendants only.
//! - `tool` rules are gone: a tool name alone never answers a later request.
//! - every rule also records the session's permission mode and only answers
//!   requests in the same mode.
//!
//! The sensitive-path valve ([`crate::sensitive_paths`]) sits in front of all
//! of them: a request touching a credential, key, agent configuration, system
//! directory or anything outside home/temp is never recorded and never
//! matched, and shell syntax the valve cannot parse safely is treated the
//! same way.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::sensitive_paths::{
    command_touches_sensitive_with, home_dir, is_sensitive_resolved, is_wrapper_token,
    parse_shell_command, path_within_with, paths_equal_with, resolve_path, token_basename,
};

/// Rules kept for one session at most; the oldest go first.
pub const MAX_RULES_PER_SESSION: usize = 300;

const RULES_FILE: &str = "permission-rules.json";

/// Kill switch for remembered "always allow" rules (A-10 / D1 follow-up):
/// `BERRY_PERMISSION_RULES=off|0|false|no` makes the runner neither load nor
/// remember rules — every request is asked again. The file on disk is left
/// untouched, so turning the switch back on restores the remembered rules.
pub const RULES_ENV: &str = "BERRY_PERMISSION_RULES";
const RULES_VERSION: u32 = 2;

/// Input keys that name a file, a directory grant, or a shell command across agents.
const FILE_PATH_KEYS: &[&str] = &[
    "path",
    "file_path",
    "filePath",
    "notebook_path",
    "filename",
    "file",
    "uri",
];
const DIRECTORY_KEYS: &[&str] = &["grantRoot", "grant_root"];
const COMMAND_KEYS: &[&str] = &["command", "cmd"];

/// Executables that are never remembered by an "always allow": shells,
/// interpreters, and tools that delete/overwrite or arbitrarily run or read
/// files. They can still be approved one request at a time.
const UNRULEABLE_TOOLS: &[&str] = &[
    "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "python", "python2", "python3",
    "pypy", "pypy3", "node", "nodejs", "deno", "bun", "bunx", "npx", "pnpx", "perl", "ruby", "php",
    "lua", "awk", "gawk", "mawk", "sed", "rm", "rmdir", "mv", "cp", "chmod", "chown", "chgrp",
    "chattr", "ln", "dd", "shred", "truncate", "tee", "cat", "tac", "find", "xargs", "env", "sudo",
    "doas", "su", "kill", "pkill", "killall", "shutdown", "reboot", "halt",
];

/// Rendering a session's "always" answers: the mode and cwd of the request.
#[derive(Debug, Clone, Copy, Default)]
pub struct PermissionRuleContext<'a> {
    pub cwd: Option<&'a Path>,
    pub mode: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rule {
    /// `command`, `path` or `dir`.
    pub scope: String,
    /// Exact unquoted/canonicalised argv for a `command` rule.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub argv: Vec<String>,
    /// Resolved absolute path for a `path` / `dir` rule.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub path: String,
    /// Permission mode the rule was recorded in; a rule never crosses modes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

/// What a permission request is about, read off the unified record's title and input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Subject<'a> {
    /// A shell command (`input.command` / `input.cmd`).
    Command(&'a str),
    /// A file (`input.path` and its kin).
    Path(&'a str),
    /// An explicit directory grant (`input.grantRoot` / `grant_root`).
    Directory(&'a str),
    /// A tool by name, for everything else. Never remembered.
    Tool(&'a str),
}

fn str_at<'a>(input: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| input.get(key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// Read what a request is about: a command if its input carries one, else an
/// explicit directory grant, else a file path, else the tool by title.
pub fn subject_of<'a>(title: Option<&'a str>, input: Option<&'a Value>) -> Subject<'a> {
    let object = input.filter(|value| value.is_object());
    if let Some(command) = object.and_then(|input| str_at(input, COMMAND_KEYS)) {
        return Subject::Command(command);
    }
    if let Some(directory) = object.and_then(|input| str_at(input, DIRECTORY_KEYS)) {
        return Subject::Directory(directory);
    }
    if let Some(path) = object.and_then(|input| str_at(input, FILE_PATH_KEYS)) {
        return Subject::Path(path);
    }
    Subject::Tool(
        title
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(""),
    )
}

fn is_assignment_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The executable of one simple command, skipping leading `VAR=value` assignments.
fn executable_of(segment: &[String]) -> Option<&str> {
    segment
        .iter()
        .find(|token| !is_assignment_key(token.split_once('=').map_or("", |(k, _)| k)))
        .map(|token| token_basename(token))
}

fn is_unruleable_tool(executable: &str) -> bool {
    let folded = executable.to_lowercase();
    UNRULEABLE_TOOLS.iter().any(|tool| folded == *tool)
}

fn value_looks_like_path(token: &str) -> bool {
    if token.is_empty() || token.contains("://") {
        return false;
    }
    token.starts_with('/')
        || token.starts_with('~')
        || token.starts_with('$')
        || token.starts_with('.')
        || token.contains('/')
}

/// Canonicalise one argv token for exact comparison: expand/canonicalise path
/// arguments and path-valued `--flag=value` / `VAR=value` arguments; leave
/// ordinary words and flags untouched.
fn canonical_argument(token: &str, ctx: &PermissionRuleContext<'_>, home: Option<&Path>) -> String {
    if token.contains("://") {
        return token.to_string();
    }
    if let Some((key, value)) = token.split_once('=')
        && (is_assignment_key(key) || key.starts_with('-'))
        && !value.is_empty()
    {
        let value = if value_looks_like_path(value) {
            resolve_path(value, ctx.cwd, home)
                .and_then(|path| path.to_str().map(str::to_string))
                .unwrap_or_else(|| value.to_string())
        } else {
            value.to_string()
        };
        return format!("{key}={value}");
    }
    if value_looks_like_path(token) {
        return resolve_path(token, ctx.cwd, home)
            .and_then(|path| path.to_str().map(str::to_string))
            .unwrap_or_else(|| token.to_string());
    }
    token.to_string()
}

impl Subject<'_> {
    /// Whether the sensitive-path valve guards it: it is asked of the person every time.
    pub fn sensitive(&self) -> bool {
        self.sensitive_with(None)
    }

    pub fn sensitive_with(&self, cwd: Option<&Path>) -> bool {
        match self {
            Subject::Command(command) => command_touches_sensitive_with(command, cwd),
            Subject::Path(path) | Subject::Directory(path) => {
                let home = home_dir();
                match resolve_path(path, cwd, home.as_deref()) {
                    Some(resolved) => is_sensitive_resolved(&resolved, home.as_deref()),
                    None => true,
                }
            }
            Subject::Tool(_) => false,
        }
    }

    /// What an "always allow" for it records: nothing for a sensitive request,
    /// an unparseable command, an unruleable tool, or a request with nothing to go on.
    pub fn rules(&self) -> Vec<Rule> {
        self.rules_with(&PermissionRuleContext::default())
    }

    pub fn rules_with(&self, ctx: &PermissionRuleContext<'_>) -> Vec<Rule> {
        if self.sensitive_with(ctx.cwd) {
            return Vec::new();
        }
        let home = home_dir();
        let mode = ctx.mode.map(str::to_string);
        match self {
            Subject::Command(command) => {
                let Ok(segments) = parse_shell_command(command) else {
                    return Vec::new();
                };
                if segments.is_empty() {
                    return Vec::new();
                }
                let mut rules = Vec::new();
                for segment in &segments {
                    if segment.is_empty() {
                        continue;
                    }
                    let Some(executable) = executable_of(segment) else {
                        return Vec::new();
                    };
                    if is_unruleable_tool(executable) || segment.iter().any(|t| is_wrapper_token(t))
                    {
                        return Vec::new();
                    }
                    let argv = segment
                        .iter()
                        .map(|token| canonical_argument(token, ctx, home.as_deref()))
                        .collect();
                    let rule = Rule {
                        scope: "command".into(),
                        argv,
                        path: String::new(),
                        mode: mode.clone(),
                    };
                    if !rules.contains(&rule) {
                        rules.push(rule);
                    }
                }
                rules
            }
            Subject::Path(path) => {
                let Some(resolved) = resolve_path(path, ctx.cwd, home.as_deref()) else {
                    return Vec::new();
                };
                let Some(resolved) = resolved.to_str() else {
                    return Vec::new();
                };
                vec![Rule {
                    scope: "path".into(),
                    argv: Vec::new(),
                    path: resolved.to_string(),
                    mode,
                }]
            }
            Subject::Directory(path) => {
                let Some(resolved) = resolve_path(path, ctx.cwd, home.as_deref()) else {
                    return Vec::new();
                };
                let Some(resolved) = resolved.to_str() else {
                    return Vec::new();
                };
                vec![Rule {
                    scope: "dir".into(),
                    argv: Vec::new(),
                    path: resolved.to_string(),
                    mode,
                }]
            }
            Subject::Tool(_) => Vec::new(),
        }
    }

    /// Whether the session's rules answer it: exact argv for every command
    /// part, the exact file (or a directory grant covering it), in the same mode.
    pub fn allowed_by(&self, rules: &[Rule]) -> bool {
        self.allowed_by_with(&PermissionRuleContext::default(), rules)
    }

    pub fn allowed_by_with(&self, ctx: &PermissionRuleContext<'_>, rules: &[Rule]) -> bool {
        if self.sensitive_with(ctx.cwd) {
            return false;
        }
        let mode_matches = |rule: &Rule| rule.mode.as_deref() == ctx.mode;
        let home = home_dir();
        match self {
            Subject::Command(command) => {
                let Ok(segments) = parse_shell_command(command) else {
                    return false;
                };
                if segments.is_empty() {
                    return false;
                }
                segments.iter().all(|segment| {
                    if segment.is_empty() {
                        return true;
                    }
                    let Some(executable) = executable_of(segment) else {
                        return false;
                    };
                    if is_unruleable_tool(executable)
                        || segment.iter().any(|token| is_wrapper_token(token))
                    {
                        return false;
                    }
                    let argv: Vec<String> = segment
                        .iter()
                        .map(|token| canonical_argument(token, ctx, home.as_deref()))
                        .collect();
                    rules.iter().any(|rule| {
                        rule.scope == "command"
                            && mode_matches(rule)
                            && !rule.argv.is_empty()
                            && rule.argv == argv
                    })
                })
            }
            Subject::Path(path) | Subject::Directory(path) => {
                let Some(resolved) = resolve_path(path, ctx.cwd, home.as_deref()) else {
                    return false;
                };
                let Some(resolved) = resolved.to_str() else {
                    return false;
                };
                rules.iter().any(|rule| {
                    if !mode_matches(rule) || rule.path.is_empty() {
                        return false;
                    }
                    match rule.scope.as_str() {
                        "path" => paths_equal_with(resolved, &rule.path, ctx.cwd),
                        "dir" => path_within_with(resolved, &rule.path, ctx.cwd),
                        _ => false,
                    }
                })
            }
            Subject::Tool(_) => false,
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct FileBody {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    sessions: HashMap<String, Vec<Rule>>,
}

/// The rules of every session this runner has been told "always" for, kept in memory and — when a
/// state directory is given — in `permission-rules.json` under it.
#[derive(Debug)]
pub struct PermissionRules {
    path: Option<PathBuf>,
    sessions: Mutex<HashMap<String, Vec<Rule>>>,
    /// Sessions explicitly forgotten by this process, so a merge-on-write
    /// save does not resurrect another generation's copy of their rules.
    removed: Mutex<HashSet<String>>,
    enabled: bool,
}

impl Default for PermissionRules {
    fn default() -> Self {
        Self::open(None)
    }
}

impl PermissionRules {
    /// Open the store over `state_dir` (nothing is kept across restarts without one).
    /// Files written by the old over-broad rule engine (version < 2) are not loaded.
    pub fn open(state_dir: Option<PathBuf>) -> Self {
        Self::open_with_enabled(state_dir, rules_enabled_from_env())
    }

    /// [`Self::open`] with the kill switch given explicitly (tests, embedding).
    /// A disabled store neither loads the file nor records new rules; a
    /// stored file is left as it is so re-enabling brings the rules back.
    pub fn open_with_enabled(state_dir: Option<PathBuf>, enabled: bool) -> Self {
        let path = state_dir.map(|dir| dir.join(RULES_FILE));
        let sessions = if enabled {
            path.as_ref()
                .and_then(|path| std::fs::read(path).ok())
                .and_then(|bytes| serde_json::from_slice::<FileBody>(&bytes).ok())
                .filter(|body| body.version == RULES_VERSION)
                .map(|body| body.sessions)
                .unwrap_or_default()
        } else {
            HashMap::new()
        };
        Self {
            path,
            sessions: Mutex::new(sessions),
            removed: Mutex::new(HashSet::new()),
            enabled,
        }
    }

    /// Whether remembered rules are in effect (the kill switch is on).
    pub fn enabled(&self) -> bool {
        self.enabled
    }

    /// The file the rules are kept in, when they are.
    pub fn file(&self) -> Option<&std::path::Path> {
        self.path.as_deref()
    }

    pub fn rules_of(&self, session_id: &str) -> Vec<Rule> {
        if !self.enabled {
            return Vec::new();
        }
        self.sessions
            .lock()
            .map(|sessions| sessions.get(session_id).cloned().unwrap_or_default())
            .unwrap_or_default()
    }

    /// Whether the session's rules answer the request — in the same mode, and
    /// only when the valve does not guard it.
    pub fn allows(&self, session_id: &str, subject: &Subject<'_>) -> bool {
        self.allows_with(session_id, &PermissionRuleContext::default(), subject)
    }

    pub fn allows_with(
        &self,
        session_id: &str,
        ctx: &PermissionRuleContext<'_>,
        subject: &Subject<'_>,
    ) -> bool {
        subject.allowed_by_with(ctx, &self.rules_of(session_id))
    }

    /// Record what an "always allow" for the request leaves behind; `false` when it
    /// leaves nothing (sensitive, unparseable, tool-only) or was already there.
    pub fn record(&self, session_id: &str, subject: &Subject<'_>) -> bool {
        self.record_with(session_id, &PermissionRuleContext::default(), subject)
    }

    pub fn record_with(
        &self,
        session_id: &str,
        ctx: &PermissionRuleContext<'_>,
        subject: &Subject<'_>,
    ) -> bool {
        if !self.enabled {
            return false;
        }
        let rules = subject.rules_with(ctx);
        if rules.is_empty() {
            return false;
        }
        let mut sessions = self
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.removed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(session_id);
        let held = sessions.entry(session_id.to_string()).or_default();
        let mut added = false;
        for rule in rules {
            if !held.contains(&rule) {
                held.push(rule);
                added = true;
            }
        }
        if held.len() > MAX_RULES_PER_SESSION {
            let excess = held.len() - MAX_RULES_PER_SESSION;
            held.drain(..excess);
        }
        if added {
            self.save(&sessions);
        }
        added
    }

    /// Forget a session's rules (a session deleted, or a person clearing them).
    pub fn forget(&self, session_id: &str) -> bool {
        let mut sessions = self
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let removed = sessions.remove(session_id).is_some();
        if removed {
            self.removed
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(session_id.to_string());
            self.save(&sessions);
        }
        removed
    }

    /// Merge-on-write across generations (`P12`): an older draining runner
    /// and the new active runner may both hold rules for different sessions.
    /// Under a sidecar advisory lock, reload the file, apply this process's
    /// sessions and forgotten ids, then atomically replace it, so a whole-file
    /// write never drops another generation's rules.
    fn save(&self, sessions: &HashMap<String, Vec<Rule>>) {
        let Some(path) = &self.path else {
            return;
        };
        let _guard = lock_rules_file(path);
        let mut merged = std::fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<FileBody>(&bytes).ok())
            .filter(|body| body.version == RULES_VERSION)
            .map(|body| body.sessions)
            .unwrap_or_default();
        {
            let removed = self
                .removed
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for session_id in removed.iter() {
                merged.remove(session_id);
            }
        }
        for (session_id, rules) in sessions {
            merged.insert(session_id.clone(), rules.clone());
        }
        let body = FileBody {
            version: RULES_VERSION,
            sessions: merged,
        };
        if let Err(error) = crate::state::atomic_write_json(path, &body) {
            tracing::warn!(path = %path.display(), %error, "permission rules not written down; kept for this process only");
        }
    }
}

/// Cross-generation sidecar advisory lock for `permission-rules.json`.
struct RulesFileLock {
    #[allow(dead_code)]
    file: std::fs::File,
}

impl Drop for RulesFileLock {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            unsafe {
                libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
            }
        }
    }
}

fn lock_rules_file(path: &Path) -> Option<RulesFileLock> {
    let lock_path = path.with_extension("lock");
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&lock_path)
        .ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::io::AsRawFd;
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
        if rc != 0 {
            return None;
        }
    }
    Some(RulesFileLock { file })
}

/// Read the kill switch: `off` / `0` / `false` / `no` disables remembered
/// rules; anything else (or unset) keeps them in effect.
fn rules_enabled_from_env() -> bool {
    match std::env::var(RULES_ENV) {
        Ok(raw) => !matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "0" | "off" | "false" | "no"
        ),
        Err(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sensitive_paths::command_touches_sensitive_with;

    fn ctx<'a>(cwd: &'a Path, mode: Option<&'a str>) -> PermissionRuleContext<'a> {
        PermissionRuleContext {
            cwd: Some(cwd),
            mode,
        }
    }

    #[test]
    fn what_a_request_is_about_is_read_off_its_input() {
        assert_eq!(
            subject_of(Some("Bash"), Some(&serde_json::json!({"command": "ls"}))),
            Subject::Command("ls")
        );
        assert_eq!(
            subject_of(
                Some("Edit"),
                Some(&serde_json::json!({"file_path": "/a/b.rs"}))
            ),
            Subject::Path("/a/b.rs")
        );
        assert_eq!(
            subject_of(
                Some("Apply file changes"),
                Some(&serde_json::json!({"grantRoot": "/a"}))
            ),
            Subject::Directory("/a")
        );
        assert_eq!(
            subject_of(
                Some("WebFetch"),
                Some(&serde_json::json!({"url": "https://x"}))
            ),
            Subject::Tool("WebFetch")
        );
        assert_eq!(subject_of(None, None), Subject::Tool(""));
    }

    #[test]
    fn an_always_allow_is_the_exact_argv_and_does_not_widen() {
        let dir = std::env::temp_dir().join(format!("berry-rules-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let rules = PermissionRules::open(Some(dir.clone()));
        let cwd = Path::new("/Users/x/proj");
        let c = ctx(cwd, Some("default"));

        let first = Subject::Command("git commit -m \"a\"");
        assert!(rules.record_with("s1", &c, &first));
        assert!(
            !rules.record_with("s1", &c, &first),
            "the same rule again adds nothing"
        );
        // Same exact command in a later turn: answered by the rule.
        assert!(rules.allows_with("s1", &c, &Subject::Command("git commit -m a")));
        // Different arguments/subcommands are not what the person approved.
        assert!(!rules.allows_with("s1", &c, &Subject::Command("git commit -m b")));
        assert!(!rules.allows_with("s1", &c, &Subject::Command("git push")));
        assert!(
            !rules.allows_with("s2", &c, &Subject::Command("git commit -m a")),
            "another session is not it"
        );

        // A compound command needs every part allowed.
        assert!(!rules.allows_with("s1", &c, &Subject::Command("git commit -m a && echo done")));
        assert!(rules.record_with("s1", &c, &Subject::Command("echo done")));
        // `echo` is not on the unruleable list; its exact argv now matches.
        assert!(rules.allows_with("s1", &c, &Subject::Command("git commit -m a && echo done")));

        // Exact file rules do not widen to the directory.
        assert!(rules.record_with("s1", &c, &Subject::Path("~/code/app/src/a.rs")));
        assert!(rules.allows_with("s1", &c, &Subject::Path("~/code/app/src/a.rs")));
        assert!(!rules.allows_with("s1", &c, &Subject::Path("~/code/app/src/b.rs")));
        assert!(!rules.allows_with("s1", &c, &Subject::Path("~/code/app/src/deep/a.rs")));

        // An explicit directory grant covers that directory and nothing beside it.
        assert!(rules.record_with("s1", &c, &Subject::Directory("~/code/app")));
        assert!(rules.allows_with("s1", &c, &Subject::Path("~/code/app/src/b.rs")));
        assert!(!rules.allows_with("s1", &c, &Subject::Path("~/code/other/src/b.rs")));

        // Tool names are never remembered.
        assert!(!rules.record_with("s1", &c, &Subject::Tool("WebFetch")));
        assert!(!rules.allows_with("s1", &c, &Subject::Tool("WebFetch")));

        // Kept across restarts (version 2).
        let reopened = PermissionRules::open(Some(dir.clone()));
        assert!(reopened.allows_with("s1", &c, &Subject::Command("git commit -m a")));
        assert!(reopened.forget("s1"));
        assert!(!reopened.allows_with("s1", &c, &Subject::Command("git commit -m a")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn first_word_and_subcommand_overgrants_are_refused() {
        let rules = PermissionRules::default();
        let cwd = Path::new("/Users/x/proj");
        let c = ctx(cwd, Some("default"));

        // Shells/interpreters/destructive tools never become rules at all.
        for command in [
            "rm -rf build",
            "bash x",
            "python3 a.py",
            "node server.js",
            "cat README.md",
            "chmod +x run.sh",
            "xargs echo",
            "env FOO=1 git status",
        ] {
            let subject = Subject::Command(command);
            assert!(!rules.record_with("s", &c, &subject), "{command}");
            assert!(!rules.allows_with("s", &c, &subject), "{command}");
        }

        // `git -C repo commit` must not leave a prefix that reaches push.
        let rule_subject = Subject::Command("git -C repo commit -m a");
        assert!(rules.record_with("s", &c, &rule_subject));
        assert!(rules.allows_with("s", &c, &Subject::Command("git -C repo commit -m a")));
        assert!(!rules.allows_with("s", &c, &Subject::Command("git -C repo push --force")));
    }

    #[test]
    fn tool_fallbacks_do_not_record_blanket_rules() {
        let rules = PermissionRules::default();
        let c = ctx(Path::new("/Users/x/proj"), Some("default"));
        for (title, input) in [
            (
                "Apply file changes",
                serde_json::json!({"grantRoot": null, "changes": []}),
            ),
            (
                "Permissions",
                serde_json::json!({"permissions": {"network": true}}),
            ),
            ("Run command", serde_json::json!({"command": null})),
            (
                "apply_patch",
                serde_json::json!({"input": "*** Begin Patch\n*** Update File: a\n"}),
            ),
        ] {
            let subject = subject_of(Some(title), Some(&input));
            assert!(
                !rules.record_with("s", &c, &subject),
                "{title} must not record a rule"
            );
            assert!(!rules.allows_with("s", &c, &subject), "{title}");
        }
        assert!(rules.rules_of("s").is_empty());
    }

    #[test]
    fn shell_bypasses_fail_closed() {
        let rules = PermissionRules::default();
        let cwd = Path::new("/Users/x/proj");
        let c = ctx(cwd, Some("default"));
        for command in [
            "git commit -m don't && rm -rf foo",
            "ls & rm -rf x",
            "git commit -m \"$(touch /Users/x/pwned)\"",
            "git commit -m `id`",
            "\\sudo rm -rf /",
            "\"sudo\" rm -rf /",
            "env sudo rm -rf /",
            "xargs -n1 rm",
            "echo x>>/etc/hosts",
            "cat</etc/hosts",
            "ls *.rs",
            "cat ~/.ss\"h\"/config",
            "cat ~/.[s]sh/config",
        ] {
            let subject = Subject::Command(command);
            assert!(
                command_touches_sensitive_with(command, Some(cwd)),
                "guarded: {command}"
            );
            assert!(!rules.record_with("s", &c, &subject), "{command}");
            assert!(!rules.allows_with("s", &c, &subject), "{command}");
        }
        // A case variant is the same file only where the filesystem folds
        // case (`name_eq`): on Linux `~/.SSH/config` is another directory.
        if cfg!(any(target_os = "macos", target_os = "windows")) {
            let command = "cat ~/.SSH/config";
            let subject = Subject::Command(command);
            assert!(
                command_touches_sensitive_with(command, Some(cwd)),
                "guarded: {command}"
            );
            assert!(!rules.record_with("s", &c, &subject), "{command}");
            assert!(!rules.allows_with("s", &c, &subject), "{command}");
        }
    }

    #[test]
    fn paths_are_normalised_and_symlinks_cannot_escape_a_rule() {
        let rules = PermissionRules::default();
        let cwd_buf = home_dir()
            .unwrap_or_else(|| PathBuf::from("/Users/x"))
            .join("proj");
        let cwd = cwd_buf.as_path();
        let c = ctx(cwd, Some("default"));

        let mut paths = vec![
            "/tmp/../etc/hosts",
            "/Users/x/../etc/hosts",
            "~/.ssh/config",
        ];
        // A case variant is the same file only where the filesystem folds
        // case (`name_eq`): on Linux `~/.SSH/config` is another directory.
        if cfg!(any(target_os = "macos", target_os = "windows")) {
            paths.push("~/.SSH/config");
        }
        for path in paths {
            let subject = Subject::Path(path);
            assert!(subject.sensitive_with(Some(cwd)), "{path}");
            assert!(!rules.record_with("s", &c, &subject), "{path}");
        }

        // Relative path resolves against the session cwd; traversal out of it
        // to a sensitive file is still guarded.
        assert!(!Subject::Path("src/main.rs").sensitive_with(Some(cwd)));
        assert!(Subject::Path("../.ssh/id_rsa").sensitive_with(Some(cwd)));
        assert!(Subject::Path("../../.ssh/id_rsa").sensitive_with(Some(cwd)));

        // `/tmp/../etc/hosts` and `proj/../other` normalisation.
        assert!(!path_within_with(
            "/Users/x/proj/../other/x",
            "/Users/x/proj",
            Some(cwd)
        ));

        // A symlink inside an allowed directory that points at a sensitive file
        // must be resolved before the valve judges it.
        let base = std::env::temp_dir().join(format!("berry-valve-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::create_dir_all(&base);
        let secret_dir = base.join(".ssh");
        let _ = std::fs::create_dir_all(&secret_dir);
        let secret = secret_dir.join("id_rsa");
        std::fs::write(&secret, b"secret").unwrap();
        let link = base.join("innocent.txt");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        #[cfg(unix)]
        assert!(Subject::Path(link.to_str().unwrap()).sensitive_with(Some(&base)));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn rules_are_scoped_to_the_permission_mode() {
        let rules = PermissionRules::default();
        let cwd = Path::new("/Users/x/proj");
        let record_ctx = ctx(cwd, Some("default"));
        let subject = Subject::Command("git status");
        assert!(rules.record_with("s", &record_ctx, &subject));
        assert!(rules.allows_with("s", &ctx(cwd, Some("default")), &subject));
        assert!(!rules.allows_with("s", &ctx(cwd, Some("bypassPermissions")), &subject));
        assert!(!rules.allows_with("s", &ctx(cwd, None), &subject));
    }

    #[test]
    fn old_version_one_rules_are_not_loaded() {
        let dir = std::env::temp_dir().join(format!("berry-rules-v1-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let legacy = serde_json::json!({
            "version": 1,
            "sessions": {
                "s1": [
                    {"scope": "command", "prefix": "rm"},
                    {"scope": "tool", "prefix": "WebFetch"},
                    {"scope": "path", "prefix": "/Users/x"}
                ]
            }
        });
        std::fs::write(dir.join(RULES_FILE), serde_json::to_vec(&legacy).unwrap()).unwrap();
        let rules = PermissionRules::open(Some(dir.clone()));
        assert!(rules.rules_of("s1").is_empty());
        assert!(!rules.allows_with(
            "s1",
            &ctx(Path::new("/Users/x/proj"), None),
            &Subject::Command("rm -rf build")
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_sensitive_request_is_never_recorded_and_never_matched() {
        let rules = PermissionRules::default();
        let cwd = Path::new("/Users/x/proj");
        let c = ctx(cwd, None);
        for subject in [
            Subject::Command("cat ~/.ssh/id_rsa"),
            Subject::Command("cp ~/project/.env /tmp/x"),
            Subject::Command("sudo systemctl restart berry-hub"),
            Subject::Path("/etc/hosts"),
            Subject::Path("~/.claude/settings.json"),
            Subject::Path("~/code/app/.git/config"),
        ] {
            assert!(subject.sensitive(), "{subject:?}");
            assert!(!rules.record_with("s1", &c, &subject), "{subject:?}");
            assert!(!rules.allows_with("s1", &c, &subject), "{subject:?}");
        }
        assert!(rules.rules_of("s1").is_empty());
    }

    #[test]
    fn nothing_to_go_on_records_nothing() {
        let rules = PermissionRules::default();
        let c = ctx(Path::new("/Users/x/proj"), None);
        assert!(!rules.record_with("s1", &c, &Subject::Tool("")));
        assert!(!rules.record_with("s1", &c, &Subject::Command("   ")));
        assert!(!rules.allows_with("s1", &c, &Subject::Command("   ")));
    }
    #[test]
    fn disabled_rule_store_neither_remembers_nor_matches() {
        let dir = std::env::temp_dir().join(format!("berry-rules-off-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cwd = Path::new("/Users/x/proj");
        let c = ctx(cwd, Some("default"));
        let subject = Subject::Command("git commit -m \"a\"");

        let rules = PermissionRules::open_with_enabled(Some(dir.clone()), false);
        assert!(!rules.enabled());
        assert!(!rules.record_with("s1", &c, &subject));
        assert!(rules.rules_of("s1").is_empty());
        assert!(!rules.allows_with("s1", &c, &subject));
        assert!(
            !dir.join(RULES_FILE).exists(),
            "a disabled store writes nothing to disk"
        );

        // Re-enabled later: a store that could record works as before.
        let enabled = PermissionRules::open_with_enabled(Some(dir.clone()), true);
        assert!(enabled.record_with("s1", &c, &subject));
        assert!(enabled.allows_with("s1", &c, &subject));
        // A store opened disabled does not apply the rules stored on disk...
        let disabled = PermissionRules::open_with_enabled(Some(dir.clone()), false);
        assert!(!disabled.allows_with("s1", &c, &subject));
        // ...and leaves the file untouched, so re-enabling brings them back.
        let reenabled = PermissionRules::open_with_enabled(Some(dir.clone()), true);
        assert!(reenabled.allows_with("s1", &c, &subject));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_records_and_forgets_keep_the_store_consistent() {
        use std::sync::{Arc, Barrier};

        let dir = std::env::temp_dir().join(format!("berry-rules-race-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cwd = Path::new("/Users/x/proj");
        let rules = Arc::new(PermissionRules::open(Some(dir.clone())));
        let barrier = Arc::new(Barrier::new(6));

        // Five sessions record distinct commands concurrently.
        let mut handles = Vec::new();
        for t in 0..5 {
            let rules = Arc::clone(&rules);
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                for i in 0..25 {
                    let sid = format!("s{t}");
                    let c = PermissionRuleContext {
                        cwd: Some(cwd),
                        mode: Some("default"),
                    };
                    let cmd = format!("echo {t}-{i}");
                    let subject = Subject::Command(cmd.as_str());
                    assert!(rules.record_with(&sid, &c, &subject));
                }
            }));
        }
        // A sixth thread hammers forget on a session it also re-records: the
        // file must stay valid and the process must never poison the mutex.
        {
            let rules = Arc::clone(&rules);
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                let c = PermissionRuleContext {
                    cwd: Some(cwd),
                    mode: Some("default"),
                };
                for _ in 0..50 {
                    rules.forget("s-race");
                    let _ = rules.record_with("s-race", &c, &Subject::Command("echo race"));
                }
            }));
        }
        for handle in handles {
            handle.join().expect("worker thread must not panic");
        }

        // Every session's rules survive a reopen; nothing was lost to a race.
        let reopened = PermissionRules::open(Some(dir.clone()));
        let c = ctx(cwd, Some("default"));
        for t in 0..5 {
            assert_eq!(
                reopened.rules_of(&format!("s{t}")).len(),
                25,
                "s{t} lost rules"
            );
            let cmd = format!("echo {t}-0");
            assert!(reopened.allows_with(&format!("s{t}"), &c, &Subject::Command(cmd.as_str())));
        }
        // The file is a valid version-2 body.
        let body: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.join(RULES_FILE)).unwrap()).unwrap();
        assert_eq!(body["version"], 2);

        // Concurrent forgets of the recorded sessions all take effect.
        let forget_handles: Vec<_> = (0..5)
            .map(|t| {
                let rules = Arc::clone(&rules);
                std::thread::spawn(move || assert!(rules.forget(&format!("s{t}"))))
            })
            .collect();
        for handle in forget_handles {
            handle.join().expect("forget thread must not panic");
        }
        let reopened = PermissionRules::open(Some(dir.clone()));
        for t in 0..5 {
            assert!(reopened.rules_of(&format!("s{t}")).is_empty());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn two_generations_merge_rules_on_save_without_losing_each_other() {
        let dir =
            std::env::temp_dir().join(format!("berry-permission-rules-ab-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = dir.join("work");
        std::fs::create_dir_all(&cwd).unwrap();
        let c = ctx(&cwd, Some("default"));
        let old_gen = PermissionRules::open(Some(dir.clone()));
        let new_gen = PermissionRules::open(Some(dir.clone()));
        assert!(old_gen.record_with("session-a", &c, &Subject::Command("echo a")));
        assert!(new_gen.record_with("session-b", &c, &Subject::Command("echo b")));
        let reopened = PermissionRules::open(Some(dir.clone()));
        assert_eq!(reopened.rules_of("session-a").len(), 1);
        assert_eq!(reopened.rules_of("session-b").len(), 1);
        assert!(
            reopened.allows_with("session-a", &c, &Subject::Command("echo a")),
            "old generation's rules survive the new generation's save"
        );
        assert!(
            reopened.allows_with("session-b", &c, &Subject::Command("echo b")),
            "new generation's rules survive the old generation's save"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
