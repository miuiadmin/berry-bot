//! The sensitive-path valve (敏感路径阀) and the shell parser it shares with
//! [`crate::permission_rules`].
//!
//! An "always allow" a person gave a session covers the ordinary work of that
//! session, never the files and places that hold who they are: credentials,
//! keys, the agent's and the runner's own settings, the system's directories,
//! and anything outside the person's home. A permission request that touches
//! one of these is put to the person every time, whatever was allowed before
//! and whatever the permission mode auto-answers elsewhere — it is never
//! recorded as a rule ([`crate::permission_rules`]) and never matched by one.
//!
//! Paths are resolved before they are judged: a leading `~`/`$HOME` is
//! expanded, relative paths are joined to the session's cwd (falling back to
//! the runner's cwd), `.`/`..` are normalised, and symlinks are resolved at
//! least as far as the nearest existing ancestor. If a path cannot be
//! resolved safely (unknown `~user`, an unexpanded variable, a path with no
//! cwd), the valve fails closed: the request is treated as sensitive.
//!
//! Shell commands are parsed properly: quotes and backslash escapes are
//! unquoted, compound commands are split on `;`, `&&`, `||`, `|` and newlines,
//! and unhandled shell syntax (a single `&`, redirections, globs, command
//! substitution, subshells, unexpanded `$VAR`) fails closed. That syntax is
//! also never recorded as a rule or matched by one.

use std::path::{Component, Path, PathBuf};

/// Directory segments (contiguous, exact path components) that hold secrets
/// or the agents' own configuration.
const SENSITIVE_SEGMENT_PATTERNS: &[&[&str]] = &[
    &[".ssh"],
    &[".aws"],
    &[".gnupg"],
    &[".kube"],
    &[".docker"],
    &[".berry-bot"],
    &[".berry-runner"],
    &[".berry-rust"],
    &[".berry"],
    &[".config", "gcloud"],
    &[".config", "gh"],
    &["Library", "Keychains"],
    &["Library", "LaunchAgents"],
    &["Library", "LaunchDaemons"],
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
const SENSITIVE_SUFFIXES: &[&str] = &[
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".keystore",
    ".credentials.env",
];

/// Directories whose `settings.json` / `config.json` belong to an agent.
const AGENT_CONFIG_DIRS: &[&str] = &[".claude", ".berry", ".dsh", ".codex", ".cursor", ".config"];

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

/// Wrappers that can run another command (often outside what the visible
/// argv suggests). Any command carrying one of these is guarded and never
/// remembered as a rule.
const WRAPPER_TOOLS: &[&str] = &[
    "sudo", "doas", "su", "env", "command", "builtin", "eval", "source", "exec", "xargs", "nohup",
    "nice", "ionice", "time", "timeout", "stdbuf", "watch", "chroot", "setpriv", "runuser",
    "nsenter", "unshare",
];

/// Environment assignments that can load code or redirect where binaries and
/// libraries come from. A command carrying one is treated as sensitive.
const DANGEROUS_ENV_ASSIGNMENTS: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "DYLD_FRAMEWORK_PATH",
    "DYLD_FALLBACK_LIBRARY_PATH",
    "PATH",
    "PYTHONPATH",
    "PYTHONHOME",
    "NODE_OPTIONS",
    "NODE_PATH",
    "BASH_ENV",
    "ENV",
    "PERL5LIB",
    "PERL5OPT",
    "RUBYLIB",
    "RUBYOPT",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_EXEC_PATH",
    "GIT_EXTERNAL_DIFF",
    "PAGER",
    "EDITOR",
    "VISUAL",
    "SHELL",
];

fn fold_case(value: &str) -> String {
    if cfg!(any(target_os = "macos", target_os = "windows")) {
        value.to_lowercase()
    } else {
        value.to_string()
    }
}

fn name_eq(a: &str, b: &str) -> bool {
    if cfg!(any(target_os = "macos", target_os = "windows")) {
        a.to_lowercase() == b.to_lowercase()
    } else {
        a == b
    }
}

pub fn home_dir() -> Option<PathBuf> {
    std::env::var("HOME")
        .ok()
        .filter(|home| !home.trim().is_empty() && home.starts_with('/'))
        .map(|home| PathBuf::from(home.trim_end_matches('/')))
}

fn runner_cwd() -> Option<PathBuf> {
    std::env::current_dir().ok().filter(|dir| dir.is_absolute())
}

/// Lexically normalise a path: drop `.`, resolve `..` against preceding
/// components (never above the root), keep the root.
pub fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    // `..` at the root stays at the root.
                }
            }
            Component::Normal(part) => out.push(part),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        out
    }
}

/// Resolve symlinks as far as the path exists; append the not-yet-existing
/// tail lexically. Nonexistent fake paths (common in tests) keep their path.
fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canonical) = std::fs::canonicalize(path) {
        return canonical;
    }
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = path;
    loop {
        if let Ok(canonical) = std::fs::canonicalize(cursor) {
            let mut out = canonical;
            for part in tail.iter().rev() {
                out.push(part);
            }
            return normalize_lexical(&out);
        }
        let Some(name) = cursor.file_name() else {
            break;
        };
        tail.push(name.to_os_string());
        match cursor.parent() {
            Some(parent) if parent != cursor => cursor = parent,
            _ => break,
        }
    }
    normalize_lexical(path)
}

/// Expand a leading `~`, `$HOME` or `${HOME}`; returns `None` when the value
/// needs an unknown home or contains an unexpanded variable/command
/// substitution (fail closed).
fn expand_raw(raw: &str, home: Option<&Path>) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() || raw.contains('\0') || raw.contains('`') {
        return None;
    }
    let home_str = home.and_then(|h| h.to_str()).filter(|h| h.starts_with('/'));
    let expanded = if raw == "~" || raw == "$HOME" || raw == "${HOME}" {
        home_str?.to_string()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        format!("{}/{}", home_str?, rest)
    } else if let Some(rest) = raw
        .strip_prefix("$HOME/")
        .or_else(|| raw.strip_prefix("${HOME}/"))
    {
        format!("{}/{}", home_str?, rest)
    } else if raw.starts_with('~') {
        // `~user/...` needs the password database; refuse rather than guess.
        return None;
    } else {
        raw.to_string()
    };
    if expanded.contains('$') || expanded.contains('`') || expanded.contains('\0') {
        return None;
    }
    Some(expanded)
}

/// Resolve a path string to an absolute, lexically normalised, best-effort
/// canonical path. `cwd` is the session cwd (falls back to the runner's cwd
/// for relative paths).
pub fn resolve_path(raw: &str, cwd: Option<&Path>, home: Option<&Path>) -> Option<PathBuf> {
    let expanded = expand_raw(raw, home)?;
    let candidate = Path::new(&expanded);
    let absolute = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        let base = cwd
            .filter(|dir| dir.is_absolute())
            .map(Path::to_path_buf)
            .or_else(|| {
                // The session cwd is preferred; without one use the runner's
                // working directory (which is what a child process inherits).
                runner_cwd()
            })?;
        base.join(candidate)
    };
    let normalized = normalize_lexical(&absolute);
    Some(canonicalize_best_effort(&normalized))
}

fn components(path: &Path) -> Option<Vec<String>> {
    let mut out = Vec::new();
    for component in path.components() {
        match component {
            Component::RootDir | Component::Prefix(_) => {}
            Component::CurDir => {}
            Component::ParentDir => return None,
            Component::Normal(part) => out.push(part.to_str()?.to_string()),
        }
    }
    Some(out)
}

fn basename_is_sensitive(base: &str) -> bool {
    let folded = fold_case(base);
    SENSITIVE_BASENAME_PREFIXES
        .iter()
        .any(|prefix| folded.starts_with(&fold_case(prefix)))
        || SENSITIVE_BASENAMES
            .iter()
            .any(|name| folded == fold_case(name))
        || SENSITIVE_SUFFIXES
            .iter()
            .any(|suffix| folded.ends_with(&fold_case(suffix)))
}

/// Policy A — credential / secret exfiltration blacklist. Applies machine-wide
/// and independent of `$HOME`: credential files must never be sent, uploaded,
/// read by `read_file`, or written by `file_put`, wherever they live. This is
/// the only path policy outbound file transfer uses (arbitrary other paths
/// remain allowed, `2.2-W0-09`).
pub fn is_credential_sensitive_resolved(path: &Path) -> bool {
    if !path.is_absolute() {
        return true;
    }
    let Some(parts) = components(path) else {
        return true;
    };
    let base = parts.last().map(String::as_str).unwrap_or("");
    if basename_is_sensitive(base) {
        return true;
    }
    // `settings.json` / `config.json` only where they belong to an agent.
    if (name_eq(base, "settings.json") || name_eq(base, "config.json"))
        && parts
            .iter()
            .any(|part| AGENT_CONFIG_DIRS.iter().any(|dir| name_eq(part, dir)))
    {
        return true;
    }
    if let Some(at) = parts.iter().position(|part| name_eq(part, ".git")) {
        let rest = &parts[at + 1..];
        if rest.is_empty()
            || rest
                .first()
                .is_some_and(|first| GIT_CONFIG_FILES.iter().any(|name| name_eq(first, name)))
            || rest.first().is_some_and(|first| name_eq(first, "hooks"))
        {
            return true;
        }
    }
    for pattern in SENSITIVE_SEGMENT_PATTERNS {
        if parts.windows(pattern.len()).any(|window| {
            window
                .iter()
                .zip(pattern.iter())
                .all(|(part, needle)| name_eq(part, needle))
        }) {
            return true;
        }
    }
    false
}

/// Policy B — auto-allow / permission valve: credential blacklist plus the
/// `$HOME` directory constraint and system-directory guard. Only used to
/// decide when a path must still be put to the person; never to block
/// arbitrary outbound file transfer.
pub fn is_sensitive_resolved(path: &Path, home: Option<&Path>) -> bool {
    if !path.is_absolute() {
        return true;
    }
    if is_credential_sensitive_resolved(path) {
        return true;
    }
    if temp_dir_roots()
        .iter()
        .any(|root| path_is_within_components(path, root))
    {
        return false;
    }
    match home {
        Some(home) => !path_is_within_components(path, home),
        None => SYSTEM_DIRS
            .iter()
            .any(|dir| path_is_within_components(path, Path::new(dir))),
    }
}

fn temp_dir_roots() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = TEMP_DIRS.iter().map(PathBuf::from).collect();
    if let Ok(dir) = std::env::var("TMPDIR")
        && !dir.trim().is_empty()
        && dir.starts_with('/')
    {
        roots.push(PathBuf::from(dir.trim_end_matches('/')));
    }
    // Resolve symlinked temp roots (macOS `/tmp` → `/private/tmp`).
    roots
        .into_iter()
        .map(|root| canonicalize_best_effort(&root))
        .collect()
}

fn path_is_within_components(path: &Path, root: &Path) -> bool {
    let (Some(path_parts), Some(root_parts)) = (components(path), components(root)) else {
        return false;
    };
    if path_parts.len() < root_parts.len() {
        return false;
    }
    path_parts
        .iter()
        .zip(root_parts.iter())
        .all(|(a, b)| name_eq(a, b))
}

/// Whether a path string is guarded by the valve, resolving relative paths
/// against `cwd` (or the runner's cwd).
pub fn is_sensitive_path_with(raw: &str, cwd: Option<&Path>, home: Option<&Path>) -> bool {
    if raw.trim().is_empty() {
        return false;
    }
    match resolve_path(raw, cwd, home) {
        Some(path) => is_sensitive_resolved(&path, home),
        None => true,
    }
}

/// Whether a file path is one the valve guards: a secret, a key, the agents'
/// own configuration, a `.git` directory's configuration, a system directory,
/// or — knowing the home — anything outside the home but the temp roots.
pub fn is_sensitive_path(raw: &str) -> bool {
    is_sensitive_path_with(raw, runner_cwd().as_deref(), home_dir().as_deref())
}

/// [`is_sensitive_path`] under a given home (with the runner's cwd).
pub fn is_sensitive_path_under(raw: &str, home: Option<&str>) -> bool {
    let home = home.map(Path::new);
    is_sensitive_path_with(raw, runner_cwd().as_deref(), home)
}

pub(crate) fn token_basename(token: &str) -> &str {
    token.rsplit('/').next().unwrap_or(token)
}

pub(crate) fn is_wrapper_token(token: &str) -> bool {
    let base = token_basename(token);
    WRAPPER_TOOLS.iter().any(|wrapper| name_eq(base, wrapper))
}

fn is_dangerous_assignment(token: &str) -> bool {
    let Some((key, _)) = token.split_once('=') else {
        return false;
    };
    if key.is_empty()
        || !key
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return false;
    }
    DANGEROUS_ENV_ASSIGNMENTS
        .iter()
        .any(|name| name_eq(key, name))
}

fn looks_like_path(token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    if token.contains("://") {
        return false;
    }
    token.starts_with('/')
        || token.starts_with('~')
        || token.starts_with('$')
        || token.starts_with('.')
        || token.contains('/')
}

fn token_touches_sensitive(token: &str, cwd: Option<&Path>, home: Option<&Path>) -> bool {
    if token.is_empty() {
        return false;
    }
    if is_wrapper_token(token) || is_dangerous_assignment(token) {
        return true;
    }
    // `VAR=value` / `--flag=value`: judge the value.
    let value = token
        .split_once('=')
        .map(|(_, rest)| rest)
        .filter(|rest| !rest.is_empty())
        .unwrap_or(token);
    if value != token {
        if is_wrapper_token(value) || is_dangerous_assignment(value) {
            return true;
        }
        if looks_like_path(value) {
            return match resolve_path(value, cwd, home) {
                Some(path) => is_sensitive_resolved(&path, home),
                None => true,
            };
        }
        if basename_is_sensitive(token_basename(value)) {
            return true;
        }
        return false;
    }
    if looks_like_path(token) {
        return match resolve_path(token, cwd, home) {
            Some(path) => is_sensitive_resolved(&path, home),
            None => true,
        };
    }
    basename_is_sensitive(token_basename(token))
}

/// Whether a shell command's tokens touch a sensitive path, or use shell
/// syntax the valve cannot judge safely (fail closed).
pub fn command_touches_sensitive_with(command: &str, cwd: Option<&Path>) -> bool {
    let Ok(segments) = parse_shell_command(command) else {
        return true;
    };
    let home = home_dir();
    for segment in segments {
        for token in segment {
            if token_touches_sensitive(&token, cwd, home.as_deref()) {
                return true;
            }
        }
    }
    false
}

/// [`command_touches_sensitive_with`] using the runner's cwd for relative paths.
pub fn command_touches_sensitive(command: &str) -> bool {
    command_touches_sensitive_with(command, runner_cwd().as_deref())
}

/// Whether a path lies under a directory (or is it), after expansion and
/// normalisation.
pub fn path_within(path: &str, dir: &str) -> bool {
    path_within_with(path, dir, runner_cwd().as_deref())
}

pub fn path_within_with(path: &str, dir: &str, cwd: Option<&Path>) -> bool {
    let home = home_dir();
    let (Some(path), Some(dir)) = (
        resolve_path(path, cwd, home.as_deref()),
        resolve_path(dir, cwd, home.as_deref()),
    ) else {
        return false;
    };
    path_is_within_components(&path, &dir)
}

pub fn paths_equal_with(a: &str, b: &str, cwd: Option<&Path>) -> bool {
    let home = home_dir();
    let (Some(a), Some(b)) = (
        resolve_path(a, cwd, home.as_deref()),
        resolve_path(b, cwd, home.as_deref()),
    ) else {
        return false;
    };
    let (Some(a_parts), Some(b_parts)) = (components(&a), components(&b)) else {
        return false;
    };
    a_parts.len() == b_parts.len()
        && a_parts
            .iter()
            .zip(b_parts.iter())
            .all(|(x, y)| name_eq(x, y))
}

/// The directory a path's rule is recorded under: its parent (the home for a bare `~`).
/// Kept for callers that display directories; rule matching no longer widens
/// a file rule to its parent.
pub fn parent_dir(path: &str) -> String {
    let expanded = match home_dir().and_then(|home| home.to_str().map(str::to_string)) {
        Some(home) => {
            if path == "~" {
                home
            } else if let Some(rest) = path.strip_prefix("~/") {
                format!("{home}/{rest}")
            } else if let Some(rest) = path.strip_prefix("$HOME/") {
                format!("{home}/{rest}")
            } else if let Some(rest) = path.strip_prefix("${HOME}/") {
                format!("{home}/{rest}")
            } else {
                path.to_string()
            }
        }
        None => path.to_string(),
    };
    match expanded.rfind('/') {
        Some(0) => "/".to_string(),
        Some(at) => expanded[..at].to_string(),
        None => Path::new(&expanded)
            .parent()
            .and_then(|parent| parent.to_str())
            .unwrap_or("")
            .to_string(),
    }
}

// ---------------------------------------------------------------------------
// Shell command parsing (shared with permission_rules)
// ---------------------------------------------------------------------------

/// Split a shell command into simple commands, each a list of unquoted words.
/// Returns `Err(())` for syntax the valve cannot judge safely: unmatched
/// quotes/escapes, redirections (`<`, `>`), globs (`*`, `?`, `[`, `]`), brace
/// expansion (`{`, `}`), subshells (`(`, `)`), backticks, or a `$` that is not
/// `$HOME` / `${HOME}`.
pub(crate) fn parse_shell_command(command: &str) -> Result<Vec<Vec<String>>, ()> {
    let chars: Vec<char> = command.chars().collect();
    let mut segments: Vec<Vec<String>> = Vec::new();
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut in_word = false;
    let mut quote: Option<char> = None;
    let mut index = 0;

    let flush_word = |word: &mut String, in_word: &mut bool, words: &mut Vec<String>| {
        if *in_word {
            words.push(std::mem::take(word));
            *in_word = false;
        }
    };
    let flush_segment = |words: &mut Vec<String>, segments: &mut Vec<Vec<String>>| {
        if !words.is_empty() {
            segments.push(std::mem::take(words));
        }
    };

    while index < chars.len() {
        let c = chars[index];
        index += 1;
        match quote {
            Some('\'') => {
                if c == '\'' {
                    quote = None;
                } else {
                    word.push(c);
                }
                in_word = true;
            }
            Some('"') => {
                if c == '"' {
                    quote = None;
                } else if c == '\\' {
                    let Some(next) = chars.get(index).copied() else {
                        return Err(());
                    };
                    index += 1;
                    if matches!(next, '"' | '\\' | '$' | '`' | '\n') {
                        word.push(next);
                    } else {
                        word.push('\\');
                        word.push(next);
                    }
                } else if c == '$' {
                    let (new_index, literal) = consume_home_var(&chars, index)?;
                    index = new_index;
                    word.push_str(literal);
                } else if c == '`' {
                    return Err(());
                } else {
                    word.push(c);
                }
                in_word = true;
            }
            Some(_) => unreachable!(),
            None => match c {
                ' ' | '\t' => {
                    flush_word(&mut word, &mut in_word, &mut words);
                }
                '\n' | ';' => {
                    flush_word(&mut word, &mut in_word, &mut words);
                    flush_segment(&mut words, &mut segments);
                }
                '&' => {
                    if chars.get(index) == Some(&'&') {
                        index += 1;
                        flush_word(&mut word, &mut in_word, &mut words);
                        flush_segment(&mut words, &mut segments);
                    } else {
                        // A background `&` is not parsed into a rule: fail closed.
                        return Err(());
                    }
                }
                '|' => {
                    if chars.get(index) == Some(&'|') {
                        index += 1;
                    }
                    flush_word(&mut word, &mut in_word, &mut words);
                    flush_segment(&mut words, &mut segments);
                }
                '\'' | '"' => {
                    quote = Some(c);
                    in_word = true;
                }
                '\\' => {
                    let Some(next) = chars.get(index).copied() else {
                        return Err(());
                    };
                    index += 1;
                    word.push(next);
                    in_word = true;
                }
                '$' => {
                    let (new_index, literal) = consume_home_var(&chars, index)?;
                    index = new_index;
                    word.push_str(literal);
                    in_word = true;
                }
                '`' | '(' | ')' | '{' | '}' | '<' | '>' | '*' | '?' | '[' | ']' => {
                    return Err(());
                }
                '#' if !in_word => {
                    while index < chars.len() && chars[index] != '\n' {
                        index += 1;
                    }
                }
                other => {
                    word.push(other);
                    in_word = true;
                }
            },
        }
    }
    if quote.is_some() {
        return Err(());
    }
    flush_word(&mut word, &mut in_word, &mut words);
    flush_segment(&mut words, &mut segments);
    Ok(segments)
}

/// Consume `$HOME` or `${HOME}` starting after the `$` at `index`; returns the
/// next index and the literal token to append. Any other `$…` is unsupported.
fn consume_home_var(chars: &[char], index: usize) -> Result<(usize, &'static str), ()> {
    if chars.get(index) == Some(&'{') {
        let expected = ['{', 'H', 'O', 'M', 'E', '}'];
        if index + expected.len() <= chars.len()
            && chars[index..index + expected.len()]
                .iter()
                .zip(expected.iter())
                .all(|(a, b)| a == b)
        {
            return Ok((index + expected.len(), "${HOME}"));
        }
        return Err(());
    }
    let expected = ['H', 'O', 'M', 'E'];
    if index + expected.len() <= chars.len()
        && chars[index..index + expected.len()]
            .iter()
            .zip(expected.iter())
            .all(|(a, b)| a == b)
    {
        let after = chars.get(index + expected.len()).copied();
        if after.is_some_and(|next| next.is_ascii_alphanumeric() || next == '_') {
            return Err(());
        }
        return Ok((index + expected.len(), "$HOME"));
    }
    Err(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn under(home: &str, path: &str) -> bool {
        is_sensitive_path_under(path, Some(home))
    }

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
    fn path_segments_match_whole_components_not_substrings() {
        assert!(!under("/Users/x", "/Users/x/code/.dockerignore"));
        assert!(!under("/Users/x", "/Users/x/code/.sshd_config"));
        assert!(!under("/Users/x", "/Users/x/code/docker/notes.txt"));
        assert!(under("/Users/x", "/Users/x/code/.docker/config.json"));
        assert!(under("/Users/x", "/Users/x/.ssh/config"));
    }

    #[test]
    fn outside_the_home_is_sensitive_except_the_temp_roots() {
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
        // Relative paths are resolved against the caller's cwd: outside both
        // the fake home and temp roots they are sensitive; inside a temp
        // worktree root they are allowed.
        assert!(is_sensitive_path_with(
            "relative/path/a.md",
            Some(Path::new("/Users/other/repo")),
            Some(Path::new("/Users/x")),
        ));
        assert!(!is_sensitive_path_with(
            "relative/path/a.md",
            Some(Path::new("/tmp/berry-wt")),
            Some(Path::new("/Users/x")),
        ));
        // No home known: the system directories alone.
        assert!(is_sensitive_path_under("/etc/hosts", None));
        assert!(is_sensitive_path_under("/opt/berry/x", None));
        assert!(!is_sensitive_path_under("/Users/x/a.md", None));
        // Without a home `~` cannot be resolved, so the valve fails closed.
        assert!(is_sensitive_path_under("~/code/a.md", None));
    }

    #[test]
    fn traversal_and_relative_paths_are_resolved_before_judging() {
        let home = Path::new("/Users/x");
        let cwd = Path::new("/Users/x/proj");
        assert!(is_sensitive_path_with(
            "/tmp/../etc/hosts",
            Some(cwd),
            Some(home)
        ));
        assert!(is_sensitive_path_with(
            "/Users/x/../etc/hosts",
            Some(cwd),
            Some(home)
        ));
        assert!(is_sensitive_path_with("/etc/hosts", Some(cwd), Some(home)));
        assert!(!is_sensitive_path_with(
            "src/main.rs",
            Some(cwd),
            Some(home)
        ));
        assert!(is_sensitive_path_with(
            "../.ssh/id_rsa",
            Some(cwd),
            Some(home)
        ));
    }

    #[test]
    fn a_command_is_judged_by_the_paths_in_it() {
        let cwd = std::env::temp_dir().join("berry-proj");
        let cwd = cwd.as_path();
        assert!(command_touches_sensitive_with(
            "cat ~/.ssh/id_rsa",
            Some(cwd)
        ));
        assert!(command_touches_sensitive_with(
            "cp .env .env.backup",
            Some(cwd)
        ));
        assert!(command_touches_sensitive_with(
            "echo x >> /etc/hosts",
            Some(cwd)
        ));
        assert!(command_touches_sensitive_with(
            "echo x>>/etc/hosts",
            Some(cwd)
        ));
        assert!(command_touches_sensitive_with("cat</etc/hosts", Some(cwd)));
        assert!(command_touches_sensitive_with(
            "git --git-dir=.git config user.email",
            Some(cwd)
        ));
        assert!(command_touches_sensitive_with(
            "curl -s https://x/y | tee ~/.aws/credentials",
            Some(cwd)
        ));
        assert!(command_touches_sensitive_with(
            "cat ~/.ss\"h\"/config",
            Some(cwd)
        ));
        assert!(command_touches_sensitive_with(
            "cat ~/.[s]sh/config",
            Some(cwd)
        ));
        assert!(command_touches_sensitive_with(
            "cat /tmp/../etc/hosts",
            Some(cwd)
        ));
        // A case variant is the same file only where the filesystem folds
        // case (`name_eq`): on Linux `~/.SSH/config` is another directory.
        if cfg!(any(target_os = "macos", target_os = "windows")) {
            assert!(command_touches_sensitive_with(
                "cat ~/.SSH/config",
                Some(cwd)
            ));
        }
        assert!(!command_touches_sensitive_with(
            "npm run test -- src/a.ts",
            Some(cwd)
        ));
        assert!(!command_touches_sensitive_with(
            "git commit -m 'feat: x'",
            Some(cwd)
        ));
        assert!(!command_touches_sensitive_with(
            "ls /tmp/berry-wt && cat README.md",
            Some(cwd)
        ));
        assert!(!command_touches_sensitive_with(
            "NODE_ENV=production node server.js",
            Some(cwd)
        ));
    }

    #[test]
    fn unhandled_shell_syntax_fails_closed() {
        for command in [
            "git commit -m \"$(touch /tmp/x)\"",
            "ls & rm -rf build",
            "git commit -m `id`",
            "(cd /tmp && ls)",
            "ls *",
            "echo hi > /tmp/a",
            "git commit -m don't && rm -rf foo",
            "cat $SECRET",
        ] {
            assert!(
                command_touches_sensitive_with(command, Some(Path::new("/Users/x/proj"))),
                "{command}"
            );
        }
    }

    #[test]
    fn wrappers_are_guarded_everywhere() {
        let cwd = Path::new("/Users/x/proj");
        for command in [
            "sudo systemctl restart berry-hub",
            "\"sudo\" systemctl restart berry-hub",
            "\\sudo rm -rf build",
            "env sudo rm -rf build",
            "xargs -n1 sudo id",
            "command rm -rf build",
            "eval 'rm -rf build'",
            "source ./script.sh",
        ] {
            assert!(
                command_touches_sensitive_with(command, Some(cwd)),
                "{command}"
            );
        }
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
        assert!(!path_within("/Users/x/proj/../other/x", "/Users/x/proj"));
        assert_eq!(parent_dir("/Users/x/code/test/a.md"), "/Users/x/code/test");
        assert_eq!(parent_dir("src/a.rs"), "src");
        assert_eq!(parent_dir("/a"), "/");
    }

    #[test]
    fn shell_parser_splits_commands_and_unquotes_words() {
        let segments =
            parse_shell_command("git add -A && git commit -m 'a && b' || echo failed; ls | wc -l")
                .unwrap();
        assert_eq!(
            segments,
            vec![
                vec!["git", "add", "-A"],
                vec!["git", "commit", "-m", "a && b"],
                vec!["echo", "failed"],
                vec!["ls"],
                vec!["wc", "-l"],
            ]
        );
        assert_eq!(
            parse_shell_command("cat ~/.ss\"h\"/config").unwrap(),
            vec![vec!["cat", "~/.ssh/config"]]
        );
        assert!(parse_shell_command("echo 'unclosed").is_err());
        assert!(parse_shell_command("echo $(id)").is_err());
        assert!(parse_shell_command("echo hi > /tmp/a").is_err());
    }
}

#[cfg(test)]
mod credential_policy_tests {
    use super::*;

    #[test]
    fn credential_blacklist_includes_harness_dirs_and_credentials_env() {
        assert!(is_credential_sensitive_resolved(Path::new(
            "/Users/x/.berry-rust/runner.env"
        )));
        assert!(is_credential_sensitive_resolved(Path::new(
            "/opt/worker/release.credentials.env"
        )));
        assert!(is_credential_sensitive_resolved(Path::new(
            "/Users/x/.ssh/id_ed25519"
        )));
    }

    #[test]
    fn arbitrary_non_credential_paths_are_allowed_for_exfiltration() {
        assert!(!is_credential_sensitive_resolved(Path::new(
            "/var/tmp/build/report.pdf"
        )));
        assert!(!is_credential_sensitive_resolved(Path::new(
            "/Users/x/elsewhere/notes.txt"
        )));
        // Policy B still guards outside-home/system for auto-allow.
        assert!(is_sensitive_resolved(
            Path::new("/var/tmp/build/report.pdf"),
            Some(Path::new("/Users/x"))
        ));
    }
}
