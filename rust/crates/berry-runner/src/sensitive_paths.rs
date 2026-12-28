//! The sensitive-path valve (敏感路径阀).
//!
//! An "always allow" a person gave a session covers the ordinary work of that
//! session, never the files and places that hold who they are: credentials,
//! keys, the agent's and the runner's own settings, the system's directories,
//! and anything outside the person's home. A permission request that touches
//! one of these is put to the person every time, whatever was allowed before
//! and whatever the permission mode auto-answers elsewhere — it is never
//! recorded as a rule ([`crate::permission_rules`]) and never matched by one.
//!
//! What counts is the old CLI's list (hermes' `_is_sensitive_auto_approve_path`
//! through `AcpPermissionHandler`) and the owner's own words for this port
//! (2026-12-29): "outside the home directory, system directories". Temp
//! directories (`/tmp`, `$TMPDIR`, `/var/folders`) are not system directories
//! in that sense: agents work in them all day.

use std::path::Path;

/// Directory segments (case-sensitive where the system is) that hold secrets or the agents' own configuration.
const SENSITIVE_SEGMENTS: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".docker",
    ".berry-bot",
    ".berry-runner",
    ".config/gcloud",
    ".config/gh",
    "Library/Keychains",
    "Library/LaunchAgents",
    "Library/LaunchDaemons",
];

/// Basenames (after the last `/`) that are credentials or keys, by prefix.
const SENSITIVE_BASENAME_PREFIXES: &[&str] = &[
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "id_sk",
    ".env",
    ".netrc",
    ".git-credentials",
];

/// Basenames that are credentials, keys or the agents' own configuration, by exact name.
const SENSITIVE_BASENAMES: &[&str] = &[
    "credentials",
    "credentials.json",
    "credentials.yaml",
    "credentials.yml",
    ".gitconfig",
    ".npmrc",
    ".pypirc",
    ".zshrc",
    ".bashrc",
    ".bash_profile",
    ".profile",
    ".zprofile",
    ".claude.json",
    "hub.env",
    "alert.env",
    "authorized_keys",
    "known_hosts",
];

/// Suffixes of key and certificate files.
const SENSITIVE_SUFFIXES: &[&str] = &[".pem", ".key", ".p12", ".pfx", ".keystore"];

/// Where a `.git` directory's own configuration lives: the rest of `.git` is
/// what every git command touches.
const GIT_CONFIG_FILES: &[&str] = &["config", "HEAD", "description", "index"];

/// System directories when no home is known (with a home, everything outside it counts).
const SYSTEM_DIRS: &[&str] = &[
    "/etc",
    "/System",
    "/usr",
    "/var",
    "/Library",
    "/bin",
    "/sbin",
    "/boot",
    "/proc",
    "/sys",
    "/dev",
    "/root",
    "/opt",
    "/private/etc",
    "/private/var",
    "/Applications",
];

/// Temp roots: outside the home, and where agents work.
const TEMP_DIRS: &[&str] = &["/tmp", "/private/tmp", "/var/folders", "/dev/shm"];

/// The person's home, read once per judgement (the caller's), so one request is judged under one roof.
fn home_dir() -> Option<String> {
    std::env::var("HOME")
        .ok()
        .filter(|home| !home.trim().is_empty() && home.starts_with('/'))
        .map(|home| home.trim_end_matches('/').to_string())
}

/// Expand a leading `~` (and `$HOME`) to the home directory, drop a trailing slash.
fn expand(path: &str, home: Option<&str>) -> String {
    let path = path.trim();
    let Some(home) = home else {
        return path.trim_end_matches('/').to_string();
    };
    let expanded = if path == "~" {
        home.to_string()
    } else if let Some(rest) = path.strip_prefix("~/") {
        format!("{home}/{rest}")
    } else if let Some(rest) = path.strip_prefix("$HOME/") {
        format!("{home}/{rest}")
    } else {
        return path.trim_end_matches('/').to_string();
    };
    expanded.trim_end_matches('/').to_string()
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn is_temp_dir(path: &str) -> bool {
    let under = |root: &str| {
        let root = root.trim_end_matches('/');
        path == root || path.starts_with(&format!("{root}/"))
    };
    TEMP_DIRS.iter().any(|root| under(root))
        || std::env::var("TMPDIR")
            .map(|dir| under(&dir))
            .unwrap_or(false)
}

/// Whether a file path is one the valve guards: a secret, a key, the agents'
/// own configuration, a `.git` directory's configuration, a system directory,
/// or — knowing the home — anything outside the home but the temp roots.
pub fn is_sensitive_path(raw: &str) -> bool {
    is_sensitive_path_under(raw, home_dir().as_deref())
}

/// [`is_sensitive_path`] under a given home: what a command's every token shares.
pub fn is_sensitive_path_under(raw: &str, home: Option<&str>) -> bool {
    let path = expand(raw, home);
    if path.is_empty() {
        return false;
    }
    let base = basename(&path);
    if SENSITIVE_BASENAME_PREFIXES
        .iter()
        .any(|prefix| base.starts_with(prefix))
        || SENSITIVE_BASENAMES.contains(&base)
        || SENSITIVE_SUFFIXES
            .iter()
            .any(|suffix| base.ends_with(suffix))
    {
        return true;
    }
    // `settings.json` / `config.json` only where they are somebody's configuration: the agents' directories.
    if (base == "settings.json" || base == "config.json")
        && [
            "/.claude/",
            "/.berry",
            "/.dsh/",
            "/.codex/",
            "/.cursor/",
            "/.config/",
        ]
        .iter()
        .any(|needle| path.contains(needle))
    {
        return true;
    }
    let segments: Vec<&str> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    if let Some(at) = segments.iter().position(|segment| *segment == ".git") {
        // `.git` itself as a directory argument (rm -rf .git), or its configuration and hooks.
        let rest = &segments[at + 1..];
        if rest.is_empty() || GIT_CONFIG_FILES.contains(&rest[0]) || rest[0] == "hooks" {
            return true;
        }
    }
    let joined = segments.join("/");
    if SENSITIVE_SEGMENTS
        .iter()
        .any(|needle| joined.contains(needle))
    {
        return true;
    }
    if !path.starts_with('/') {
        return false;
    }
    if is_temp_dir(&path) {
        return false;
    }
    match home {
        Some(home) => !(path == home || path.starts_with(&format!("{home}/"))),
        None => SYSTEM_DIRS
            .iter()
            .any(|dir| path == *dir || path.starts_with(&format!("{dir}/"))),
    }
}

/// Whether a shell command text touches a sensitive path: every token that
/// looks like a path, and every token's basename, is checked — `cat
/// ~/.ssh/id_rsa`, `cp .env /tmp/x`, `echo x >> /etc/hosts`.
pub fn command_touches_sensitive(command: &str) -> bool {
    let home = home_dir();
    command.split_whitespace().any(|token| {
        let token = token
            .trim_matches(|c: char| {
                matches!(
                    c,
                    '"' | '\''
                        | '`'
                        | '('
                        | ')'
                        | '{'
                        | '}'
                        | '['
                        | ']'
                        | '<'
                        | '>'
                        | ','
                        | ':'
                        | ';'
                )
            })
            .trim_end_matches(|c: char| {
                matches!(c, '"' | '\'' | '`' | ')' | '}' | ']' | ',' | ':' | ';')
            });
        if token.is_empty() {
            return false;
        }
        // Strip `VAR=` assignments and redirects that stayed attached.
        let token = token.split_once('=').map(|(_, rest)| rest).unwrap_or(token);
        if token.is_empty() {
            return false;
        }
        is_sensitive_path_under(token, home.as_deref())
    })
}

/// Whether a path lies under a directory (or is it): a rule's prefix match.
pub fn path_within(path: &str, dir: &str) -> bool {
    let home = home_dir();
    let path = expand(path, home.as_deref());
    let dir = expand(dir, home.as_deref());
    if dir.is_empty() {
        return false;
    }
    path == dir || path.starts_with(&format!("{dir}/"))
}

/// The directory a path's rule is recorded under: its parent (the home for a bare `~`).
pub fn parent_dir(path: &str) -> String {
    let path = expand(path, home_dir().as_deref());
    match path.rfind('/') {
        Some(0) => "/".to_string(),
        Some(at) => path[..at].to_string(),
        None => Path::new(&path)
            .parent()
            .and_then(|parent| parent.to_str())
            .unwrap_or("")
            .to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_keys_and_the_agents_own_configuration_are_sensitive() {
        for path in [
            "~/.ssh/id_rsa",
            "~/.ssh/config",
            "/Users/x/.aws/credentials",
            "~/project/.env",
            "~/project/.env.production",
            "~/certs/server.pem",
            "~/keys/deploy.key",
            "~/.netrc",
            "~/.gitconfig",
            "~/.zshrc",
            "~/.claude.json",
            "~/.claude/settings.json",
            "~/.berry-runner/permission-rules.json",
            "~/.config/gcloud/credentials.db",
            "~/Library/Keychains/login.keychain-db",
            "id_ed25519",
            ".env.local",
        ] {
            assert!(is_sensitive_path(path), "{path}");
        }
    }

    #[test]
    fn a_git_directory_is_guarded_only_where_it_is_configured() {
        assert!(is_sensitive_path("~/code/app/.git/config"));
        assert!(is_sensitive_path("~/code/app/.git/hooks/pre-commit"));
        assert!(is_sensitive_path("~/code/app/.git"));
        assert!(!is_sensitive_path("~/code/app/.git/objects/ab/cdef"));
        assert!(!is_sensitive_path("~/code/app/src/main.rs"));
    }

    #[test]
    fn outside_the_home_is_sensitive_except_the_temp_roots() {
        let under = |home: &str, path: &str| is_sensitive_path_under(path, Some(home));
        assert!(under("/Users/x", "/etc/hosts"));
        assert!(under("/Users/x", "/System/Library/x"));
        assert!(under("/Users/x", "/usr/local/bin/tool"));
        assert!(under("/Users/x", "/Users/other/secret.txt"));
        assert!(
            under("/Users/x", "/Users/xy/secret.txt"),
            "a sibling of the home is not the home"
        );
        assert!(under("/Users/x", "/opt/berry/x"));
        assert!(!under("/Users/x", "/tmp/berry-wt/web/src/a.ts"));
        assert!(!under("/Users/x", "/private/tmp/x"));
        assert!(!under("/Users/x", "/var/folders/xy/T/x"));
        assert!(!under("/Users/x", "/Users/x/code/test/a.md"));
        assert!(!under("/Users/x", "~/code/test/a.md"));
        assert!(!under("/Users/x", "relative/path/a.md"));
        // No home known: the system directories alone.
        assert!(is_sensitive_path_under("/etc/hosts", None));
        assert!(is_sensitive_path_under("/opt/berry/x", None));
        assert!(!is_sensitive_path_under("/Users/x/a.md", None));
        assert!(!is_sensitive_path_under("~/code/a.md", None));
    }

    #[test]
    fn a_command_is_judged_by_the_paths_in_it() {
        assert!(command_touches_sensitive("cat ~/.ssh/id_rsa"));
        assert!(command_touches_sensitive("cp .env .env.backup"));
        assert!(command_touches_sensitive("echo x >> /etc/hosts"));
        assert!(command_touches_sensitive(
            "git --git-dir=.git config user.email"
        ));
        assert!(command_touches_sensitive(
            "curl -s https://x/y | tee ~/.aws/credentials"
        ));
        assert!(!command_touches_sensitive("npm run test -- src/a.ts"));
        assert!(!command_touches_sensitive("git commit -m 'feat: x'"));
        assert!(!command_touches_sensitive(
            "ls /tmp/berry-wt && cat README.md"
        ));
        assert!(!command_touches_sensitive(
            "NODE_ENV=production node server.js"
        ));
    }

    #[test]
    fn a_rule_for_a_directory_covers_what_is_in_it_and_nothing_beside_it() {
        assert!(path_within("~/code/test/a.md", "~/code/test"));
        assert!(path_within(
            "/Users/x/code/test/deep/b.md",
            "/Users/x/code/test"
        ));
        assert!(!path_within(
            "/Users/x/code/test-other/b.md",
            "/Users/x/code/test"
        ));
        assert_eq!(parent_dir("/Users/x/code/test/a.md"), "/Users/x/code/test");
        assert_eq!(parent_dir("src/a.rs"), "src");
        assert_eq!(parent_dir("/a"), "/");
    }
}
