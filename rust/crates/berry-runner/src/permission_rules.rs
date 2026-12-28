//! What an "always allow" leaves behind for a session.
//!
//! A person who answers a permission request with *allow always* (or *allow
//! for this session*) means: not again for this, in this session, in later
//! turns too. The agents do not keep that across turns — Berry runs Claude
//! and Codex one process per turn, and an ACP agent's session-scoped grant
//! dies with it — so the runner keeps it: a rule per thing allowed, by
//! session, in `permission-rules.json` under the runner's state dir, and
//! answers the agent itself when a later request matches one.
//!
//! A rule is a scope and a prefix:
//!
//! - `command` — a shell command's first word, plus its subcommand for tools
//!   that have them (`git commit`, `npm run`, `cargo test`); a compound
//!   command matches only when every part of it does (as Claude Code's own
//!   `Bash(git commit:*)` rules work);
//! - `path` — the directory of a file an edit or write touched;
//! - `tool` — a tool by name, for everything else.
//!
//! The sensitive-path valve ([`crate::sensitive_paths`]) sits in front of
//! both: a request that touches a credential, a key, an agent's own
//! configuration, a system directory or anything outside the home is never
//! recorded and never matched — it is put to the person every time.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::sensitive_paths::{
    command_touches_sensitive, is_sensitive_path, parent_dir, path_within,
};

/// Rules kept for one session at most; the oldest go first.
pub const MAX_RULES_PER_SESSION: usize = 300;

const RULES_FILE: &str = "permission-rules.json";

/// Input keys that name a file, and that name a shell command, across the agents.
const PATH_KEYS: &[&str] = &[
    "path",
    "file_path",
    "filePath",
    "notebook_path",
    "filename",
    "file",
    "uri",
    "grantRoot",
    "grant_root",
];
const COMMAND_KEYS: &[&str] = &["command", "cmd"];

/// Tools whose subcommand says what the command is.
const SUBCOMMAND_TOOLS: &[&str] = &[
    "git",
    "npm",
    "pnpm",
    "yarn",
    "bun",
    "cargo",
    "docker",
    "kubectl",
    "go",
    "brew",
    "gh",
    "pip",
    "pip3",
    "uv",
    "apt",
    "systemctl",
    "adb",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rule {
    /// `command`, `path` or `tool`.
    pub scope: String,
    pub prefix: String,
}

/// What a permission request is about, read off the unified record's title and input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Subject<'a> {
    /// A shell command (`input.command` / `input.cmd`).
    Command(&'a str),
    /// A file (`input.path` and its kin).
    Path(&'a str),
    /// A tool by name, for everything else.
    Tool(&'a str),
}

fn str_at<'a>(input: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| input.get(key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// Read what a request is about: a command if its input carries one, else a file, else the tool by title.
pub fn subject_of<'a>(title: Option<&'a str>, input: Option<&'a Value>) -> Subject<'a> {
    let object = input.filter(|value| value.is_object());
    if let Some(command) = object.and_then(|input| str_at(input, COMMAND_KEYS)) {
        return Subject::Command(command);
    }
    if let Some(path) = object.and_then(|input| str_at(input, PATH_KEYS)) {
        return Subject::Path(path);
    }
    Subject::Tool(
        title
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(""),
    )
}

/// The parts of a command line, split where one command ends and the next
/// begins (`&&`, `||`, `|`, `;`, a newline), with quoted text left whole.
fn command_segments(command: &str) -> Vec<&str> {
    let bytes = command.as_bytes();
    let mut segments = Vec::new();
    let mut quote: Option<u8> = None;
    let mut start = 0;
    let mut at = 0;
    while at < bytes.len() {
        let c = bytes[at];
        match quote {
            Some(q) => {
                if c == q {
                    quote = None;
                }
            }
            None if c == b'"' || c == b'\'' => quote = Some(c),
            None if (c == b'&' || c == b'|') && bytes.get(at + 1) == Some(&c) => {
                segments.push(command[start..at].trim());
                at += 1;
                start = at + 1;
            }
            None if c == b'|' || c == b';' || c == b'\n' => {
                segments.push(command[start..at].trim());
                start = at + 1;
            }
            None => {}
        }
        at += 1;
    }
    segments.push(command[start..].trim());
    segments
        .into_iter()
        .filter(|segment| !segment.is_empty())
        .collect()
}

/// A command part's prefix: its first word, with the subcommand for tools that have one.
/// `None` when the part runs through `sudo` (never recorded: a person decides each time).
fn command_prefix(segment: &str) -> Option<String> {
    let words: Vec<&str> = segment
        .split_whitespace()
        .skip_while(|word| !word.starts_with('/') && !word.starts_with("./") && word.contains('='))
        .collect();
    let first = words.first()?;
    if *first == "sudo" {
        return None;
    }
    let subcommand = words.get(1).copied();
    match subcommand {
        Some(second) if SUBCOMMAND_TOOLS.contains(first) => Some(format!("{first} {second}")),
        _ => Some((*first).to_string()),
    }
}

impl Subject<'_> {
    /// Whether the sensitive-path valve guards it: it is asked of the person every time.
    pub fn sensitive(&self) -> bool {
        match self {
            Subject::Command(command) => {
                command.split_whitespace().any(|word| word == "sudo")
                    || command_touches_sensitive(command)
            }
            Subject::Path(path) => is_sensitive_path(path),
            Subject::Tool(_) => false,
        }
    }

    /// What an "always allow" for it records: nothing for a sensitive request, or one with nothing to go on.
    pub fn rules(&self) -> Vec<Rule> {
        if self.sensitive() {
            return Vec::new();
        }
        match self {
            Subject::Command(command) => {
                let segments = command_segments(command);
                let mut rules = Vec::new();
                for segment in &segments {
                    match command_prefix(segment) {
                        Some(prefix) => {
                            let rule = Rule {
                                scope: "command".into(),
                                prefix,
                            };
                            if !rules.contains(&rule) {
                                rules.push(rule);
                            }
                        }
                        None => return Vec::new(),
                    }
                }
                if segments.is_empty() {
                    Vec::new()
                } else {
                    rules
                }
            }
            Subject::Path(path) => {
                let dir = parent_dir(path);
                if dir.is_empty() {
                    Vec::new()
                } else {
                    vec![Rule {
                        scope: "path".into(),
                        prefix: dir,
                    }]
                }
            }
            Subject::Tool("") => Vec::new(),
            Subject::Tool(name) => vec![Rule {
                scope: "tool".into(),
                prefix: (*name).to_string(),
            }],
        }
    }

    /// Whether the session's rules answer it: every part of a command, the file's directory, or the tool.
    pub fn allowed_by(&self, rules: &[Rule]) -> bool {
        if self.sensitive() {
            return false;
        }
        let has = |scope: &str, prefix: &str| {
            rules
                .iter()
                .any(|rule| rule.scope == scope && rule.prefix == prefix)
        };
        match self {
            Subject::Command(command) => {
                let segments = command_segments(command);
                !segments.is_empty()
                    && segments.iter().all(|segment| {
                        command_prefix(segment).is_some_and(|prefix| has("command", &prefix))
                    })
            }
            Subject::Path(path) => rules
                .iter()
                .filter(|rule| rule.scope == "path")
                .any(|rule| path_within(path, &rule.prefix)),
            Subject::Tool(name) => !name.is_empty() && has("tool", name),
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
}

impl Default for PermissionRules {
    fn default() -> Self {
        Self::open(None)
    }
}

impl PermissionRules {
    /// Open the store over `state_dir` (nothing is kept across restarts without one).
    pub fn open(state_dir: Option<PathBuf>) -> Self {
        let path = state_dir.map(|dir| dir.join(RULES_FILE));
        let sessions = path
            .as_ref()
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|bytes| serde_json::from_slice::<FileBody>(&bytes).ok())
            .map(|body| body.sessions)
            .unwrap_or_default();
        Self {
            path,
            sessions: Mutex::new(sessions),
        }
    }

    /// The file the rules are kept in, when they are.
    pub fn file(&self) -> Option<&std::path::Path> {
        self.path.as_deref()
    }

    pub fn rules_of(&self, session_id: &str) -> Vec<Rule> {
        self.sessions
            .lock()
            .map(|sessions| sessions.get(session_id).cloned().unwrap_or_default())
            .unwrap_or_default()
    }

    /// Whether the session's rules answer the request — and the valve does not guard it.
    pub fn allows(&self, session_id: &str, subject: &Subject<'_>) -> bool {
        subject.allowed_by(&self.rules_of(session_id))
    }

    /// Record what an "always allow" for the request leaves behind; `false` when it leaves nothing
    /// (a sensitive request, or nothing to go on) or when it was already there.
    pub fn record(&self, session_id: &str, subject: &Subject<'_>) -> bool {
        let rules = subject.rules();
        if rules.is_empty() {
            return false;
        }
        let mut sessions = self
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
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
            self.save(&sessions);
        }
        removed
    }

    fn save(&self, sessions: &HashMap<String, Vec<Rule>>) {
        let Some(path) = &self.path else {
            return;
        };
        let body = FileBody {
            version: 1,
            sessions: sessions.clone(),
        };
        if let Err(error) = crate::state::atomic_write_json(path, &body) {
            tracing::warn!(path = %path.display(), %error, "permission rules not written down; kept for this process only");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_is_its_first_word_and_its_subcommand_where_there_is_one() {
        assert_eq!(
            command_prefix("git commit -m 'feat: x'").as_deref(),
            Some("git commit")
        );
        assert_eq!(
            command_prefix("npm run test -- src/a.ts").as_deref(),
            Some("npm run")
        );
        assert_eq!(
            command_prefix("cargo test -p berry-hub").as_deref(),
            Some("cargo test")
        );
        assert_eq!(command_prefix("ls -la /tmp").as_deref(), Some("ls"));
        assert_eq!(
            command_prefix("NODE_ENV=production node server.js").as_deref(),
            Some("node")
        );
        assert_eq!(command_prefix("sudo rm -rf /opt/x"), None);
        let segments =
            command_segments("git add -A && git commit -m 'a && b' || echo failed; ls | wc -l");
        assert_eq!(
            segments,
            vec![
                "git add -A",
                "git commit -m 'a && b'",
                "echo failed",
                "ls",
                "wc -l"
            ]
        );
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
            Subject::Path("/a")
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
    fn an_always_allow_is_a_rule_and_matches_later_requests_of_the_same_kind() {
        let dir = std::env::temp_dir().join(format!("berry-rules-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let rules = PermissionRules::open(Some(dir.clone()));

        let first = Subject::Command("git commit -m \"a\"");
        assert!(rules.record("s1", &first));
        assert!(
            !rules.record("s1", &first),
            "the same rule again adds nothing"
        );
        assert!(rules.allows("s1", &Subject::Command("git commit -m 'later turn'")));
        assert!(
            !rules.allows("s1", &Subject::Command("git push")),
            "another subcommand is not it"
        );
        assert!(
            !rules.allows("s2", &Subject::Command("git commit -m x")),
            "another session is not it"
        );

        // A compound command needs every part allowed.
        assert!(!rules.allows("s1", &Subject::Command("git commit -m a && rm -rf build")));
        assert!(rules.record("s1", &Subject::Command("rm -rf build")));
        assert!(rules.allows("s1", &Subject::Command("git commit -m a && rm -rf build")));

        // Files by their directory, tools by name.
        assert!(rules.record("s1", &Subject::Path("~/code/app/src/a.rs")));
        assert!(rules.allows("s1", &Subject::Path("~/code/app/src/deep/b.rs")));
        assert!(!rules.allows("s1", &Subject::Path("~/code/other/src/b.rs")));
        assert!(rules.record("s1", &Subject::Tool("WebFetch")));
        assert!(rules.allows("s1", &Subject::Tool("WebFetch")));

        // Kept across restarts.
        let reopened = PermissionRules::open(Some(dir.clone()));
        assert_eq!(reopened.rules_of("s1").len(), 4);
        assert!(reopened.allows("s1", &Subject::Command("git commit -m x")));
        assert!(reopened.forget("s1"));
        assert!(!reopened.allows("s1", &Subject::Command("git commit -m x")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_sensitive_request_is_never_recorded_and_never_matched() {
        let rules = PermissionRules::default();
        for subject in [
            Subject::Command("cat ~/.ssh/id_rsa"),
            Subject::Command("cp ~/project/.env /tmp/x"),
            Subject::Command("sudo systemctl restart berry-hub"),
            Subject::Path("/etc/hosts"),
            Subject::Path("~/.claude/settings.json"),
            Subject::Path("~/code/app/.git/config"),
        ] {
            assert!(subject.sensitive(), "{subject:?}");
            assert!(!rules.record("s1", &subject), "{subject:?}");
            assert!(
                !subject.allowed_by(&[Rule {
                    scope: "command".into(),
                    prefix: "cat".into()
                }]),
                "{subject:?}"
            );
            assert!(
                !subject.allowed_by(&[Rule {
                    scope: "path".into(),
                    prefix: "/etc".into()
                }]),
                "{subject:?}"
            );
        }
        assert!(rules.rules_of("s1").is_empty());
    }

    #[test]
    fn nothing_to_go_on_records_nothing() {
        let rules = PermissionRules::default();
        assert!(!rules.record("s1", &Subject::Tool("")));
        assert!(!rules.record("s1", &Subject::Command("   ")));
        assert!(!rules.allows("s1", &Subject::Command("   ")));
    }
}
