//! `hub.local`: what the hub may ask this machine to do for a session, and
//! answer at once — the skills and slash commands its working directory
//! offers, a directory listed, a file read, the working tree's Git state, and
//! dropping what the runner cached for a session. Almost everything here
//! reads what the runner's own user can read; the exceptions are the two
//! explicit Git worktree writes (`gitWorktreeCreate` / `gitWorktreeRemove`,
//! `RC-M7`) and `prepareBotHome`, and no program runs but `git` (and
//! `CLAUDE_CONFIG_DIR`-isolated shell setup for the bot home).
//!
//! Where the skills and the commands of an agent are kept follows the agent's
//! own conventions, as the old runner read them: the user's directories of
//! that agent and `~/.agents`, the project's from the working directory up to
//! the one holding the repository, and — for Claude — the plugins it installed.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;

use berry_protocol::{
    LocalGit, LocalGitFile, LocalRequest, LocalResponse, LocalSkill, LocalSlashCommand, RpcError,
};

const MAX_FILE_BYTES: usize = 1024 * 1024;
const LIST_LIMIT_MAX: usize = 500;
/// A skill file past this size is not read as a skill.
const MAX_SKILL_FILE_BYTES: usize = 128 * 1024;
/// `searchFiles` answers at most this many paths, however much is asked.
const MAX_SEARCH_RESULTS: usize = 1000;
/// `searchFiles` answers this many when nothing is asked.
const DEFAULT_SEARCH_RESULTS: usize = 200;
/// `searchFiles` looks at no more entries than this, whatever it has found.
const MAX_SEARCH_ENTRIES: usize = 400_000;
/// Directories `searchFiles` does not enter: version control's own,
/// installed dependencies and build output, which dwarf a project's files.
const SKIPPED_DIR_NAMES: &[&str] = &[
    ".git",
    ".jj",
    ".hg",
    ".svn",
    "node_modules",
    "bower_components",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    ".turbo",
    ".gradle",
    "Pods",
    "__pycache__",
    ".venv",
    "venv",
    ".mypy_cache",
    ".pytest_cache",
];
/// How long a walk or a `git` call may take before it is given up.
const BUDGET: Duration = Duration::from_secs(8);
/// The most of a `git` answer that is read.
const MAX_GIT_OUTPUT_BYTES: u64 = 8 * 1024 * 1024;

fn invalid(message: impl Into<String>) -> RpcError {
    RpcError::new("invalid_params", message)
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// A path as a client may write it: `~` stands for the user's home.
fn expand_home(path: &Path) -> PathBuf {
    let text = path_text(path);
    if text == "~" {
        return home().unwrap_or_else(|| path.to_path_buf());
    }
    if let Some(rest) = text.strip_prefix("~/")
        && let Some(home) = home()
    {
        return home.join(rest);
    }
    path.to_path_buf()
}

/// Absolute, without resolving links (so the path a client gave is the one it
/// reads back, only whole).
fn absolute(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

fn required_field<'a>(value: &'a Option<String>, name: &str) -> Result<&'a str, RpcError> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(format!("{name} is required")))
}

/// The directory an op works from: the one stated, which the hub takes from
/// the session.
fn working_dir(request: &LocalRequest) -> Result<PathBuf, RpcError> {
    Ok(absolute(&expand_home(Path::new(required_field(
        &request.cwd,
        "cwd",
    )?))))
}

/// Run the op of a `hub.local` request. `drop_session` is what the runner
/// does to forget a session (`session.drop`).
pub fn handle(
    request: LocalRequest,
    drop_session: &dyn Fn(&str),
) -> Result<LocalResponse, RpcError> {
    let mut response = LocalResponse {
        dropped: None,
        entries: None,
        skills: None,
        commands: None,
        exists: None,
        file: None,
        paths: None,
        git: None,
        restarted: None,
        agent_sessions: None,
        agent_messages: None,
        path: None,
        seeded: None,
        cursor_store: None,
        worktree: None,
    };
    let agent = request
        .agent
        .as_deref()
        .map(str::trim)
        .filter(|agent| !agent.is_empty())
        .unwrap_or("claude");
    match request.op.as_str() {
        "session.drop" => {
            drop_session(required_field(&request.session_id, "sessionId")?);
            response.dropped = Some(true);
        }
        // The connection's reader answers first (see `ws.rs`), then the
        // process ends; what runs the runner starts it again.
        "runner.restart" | "runtime.restart" => response.restarted = Some(true),
        "skills" => response.skills = Some(skills(&working_dir(&request)?, agent)),
        "slashCommands" => {
            response.commands = Some(slash_commands(&working_dir(&request)?, agent));
        }
        "listDirectory" => {
            let path = absolute(&expand_home(Path::new(required_field(
                &request.path,
                "path",
            )?)));
            let limit = request
                .limit
                .map(|limit| limit as usize)
                .unwrap_or(LIST_LIMIT_MAX)
                .clamp(1, LIST_LIMIT_MAX);
            response.entries = Some(crate::local_fs::list_directory(&path, limit)?);
        }
        "pathExists" => {
            response.exists =
                Some(expand_home(Path::new(required_field(&request.path, "path")?)).exists());
        }
        "readFile" => {
            let path = expand_home(Path::new(required_field(&request.path, "path")?));
            response.file = Some(crate::local_fs::read_file(
                &path,
                &working_dir(&request)?,
                agent,
            )?);
        }
        "searchFiles" => {
            let query = request.query.as_deref().map(str::trim).unwrap_or("");
            let limit = request
                .limit
                .map(|limit| limit as usize)
                .unwrap_or(DEFAULT_SEARCH_RESULTS)
                .clamp(1, MAX_SEARCH_RESULTS);
            response.paths = Some(search_files(&working_dir(&request)?, query, limit));
        }
        "gitStatus" => {
            response.git = Some(git_state(&working_dir(&request)?, Want::Status)?);
        }
        "gitDiffNumstat" => {
            response.git = Some(git_state(
                &working_dir(&request)?,
                Want::Numstat {
                    staged: request.staged.unwrap_or(false),
                },
            )?);
        }
        "gitDiffFile" => {
            let path = required_field(&request.path, "path")?;
            response.git = Some(git_state(
                &working_dir(&request)?,
                Want::Diff {
                    path: path.to_string(),
                    staged: request.staged,
                },
            )?);
        }
        "gitWorktreeCreate" => {
            let created = crate::worktree::create_worktree(
                &working_dir(&request)?,
                request.query.as_deref(),
            )?;
            response.worktree = Some(berry_protocol::WorktreeInfo {
                worktree_path: created.worktree_path.clone(),
                branch: created.branch.clone(),
                base_path: created.base_path.clone(),
                name: created.name.clone(),
                created_at: created.created_at,
            });
            // Kept for hubs older than the typed `worktree` field.
            response.path = Some(created.worktree_path);
            response.git = Some(LocalGit {
                branch: Some(created.branch),
                files: Vec::new(),
                output: Some(created.base_path),
                diff: None,
            });
        }
        "gitWorktreeRemove" => {
            let base = working_dir(&request)?;
            let path = required_field(&request.path, "path")?;
            crate::worktree::remove_worktree(&base, Path::new(path))?;
            response.path = Some(path.to_string());
        }
        // Cursor's own chat store under the runner user's home: read-only,
        // mirroring the legacy `cursorChatStoreStatus.ts` probe order.
        "cursorChatStore" => {
            let home = home().ok_or_else(|| {
                RpcError::new("internal_error", "no home directory on this machine")
            })?;
            let workspace = working_dir(&request)?;
            let cursor_session_id = required_field(&request.native_session_id, "nativeSessionId")?;
            response.cursor_store = Some(crate::cursor_store::inspect(
                &path_text(&workspace),
                cursor_session_id,
                &home,
            ));
        }
        // The sessions the agent keeps on this machine, for a page that
        // offers to take one into a session of its own (`agent_sessions.rs`).
        "agentSessions" => {
            response.agent_sessions = Some(crate::agent_sessions::list(
                agent,
                request.cwd.as_deref(),
                agent_config_dir(agent).as_deref(),
            )?);
        }
        "agentSessionTranscript" => {
            let (session, messages) = crate::agent_sessions::read_session(
                agent,
                required_field(&request.native_session_id, "nativeSessionId")?,
                agent_config_dir(agent).as_deref(),
            )?;
            response.agent_sessions = session.map(|one| vec![one]);
            response.agent_messages = Some(messages);
        }
        // A bot's home folder on this machine (G-05), made and seeded.
        "prepareBotHome" => {
            let (path, seeded) = prepare_bot_home(
                required_field(&request.path, "path")?,
                required_field(&request.name, "name")?,
            )?;
            response.path = Some(path);
            response.seeded = Some(seeded);
        }
        other => {
            return Err(RpcError::new(
                "method_not_found",
                format!("unknown local op {other}"),
            ));
        }
    }
    Ok(response)
}

/// A bot's home on this machine: made when absent, refused when it is
/// somebody else's. The runner never seeds files into a folder that is not a
/// bot's home:
///
/// 1. the folder must not be the user's home directory or anything above it
///    (`~` would put `CLAUDE.md` where every session on the machine reads it);
/// 2. after `mkdir -p`, a non-empty folder that does not look like a bot home
///    (no `SOUL.md`, `MEMORY.md` or `AGENTS.md`) is refused — a project folder
///    always is;
/// 3. a folder with an `AGENTS.md` that is not this bot's rules belongs to
///    another bot and is refused; the same rules mean the same bot (a rebuild
///    keeps its `SOUL.md` / `MEMORY.md` on purpose);
/// 4. a folder with the bot's notes but no rules yet is seeded.
///
/// Only `AGENTS.md` (build-owned) and `CLAUDE.md` (a pointer to it) are ever
/// written, and only when absent.
fn prepare_bot_home(raw_path: &str, name: &str) -> Result<(String, bool), RpcError> {
    let refusal = |code: &str, message: String| RpcError::new(code, message);
    let raw_folder = absolute(&expand_home(Path::new(raw_path.trim())));
    let folder = crate::local_fs::resolve_for_create(&raw_folder).map_err(|err| {
        refusal(
            &err.code,
            format!("Could not resolve the bot home directory: {}", err.message),
        )
    })?;
    // Not the user's home, not anything above it — on either spelling of the
    // path and of the home (`/tmp` vs `/private/tmp` on macOS), so a symlink
    // to the home cannot slip through.
    if let Some(home) = home() {
        let real_home = std::fs::canonicalize(&home).unwrap_or_else(|_| home.clone());
        let real_folder = std::fs::canonicalize(&folder).unwrap_or_else(|_| folder.clone());
        for candidate in [&folder, &real_folder] {
            for anchor in [&home, &real_home] {
                if is_same_or_ancestor(candidate, anchor) {
                    return Err(refusal(
                        "invalid_path",
                        "Path is the user home directory or a folder above it; a bot lives in a folder of its own".to_string(),
                    ));
                }
            }
        }
    }
    std::fs::create_dir_all(&folder).map_err(|err| {
        refusal(
            "mkdir_failed",
            format!("Could not create the bot home directory: {err}"),
        )
    })?;
    let mut names: HashSet<String> = HashSet::new();
    for entry in std::fs::read_dir(&folder).map_err(|err| {
        refusal(
            "home_not_empty",
            format!("Could not read the bot home directory: {err}"),
        )
    })? {
        let entry = entry.map_err(|err| {
            refusal(
                "home_not_empty",
                format!("Could not read the bot home directory: {err}"),
            )
        })?;
        names.insert(entry.file_name().to_string_lossy().into_owned());
    }
    let rules = folder.join(berry_protocol::bots::BOT_HOME_RULES_FILE);
    let claude_md = folder.join("CLAUDE.md");
    let expected = berry_protocol::bots::bot_home_rules(name);
    let has_rules = names.contains(berry_protocol::bots::BOT_HOME_RULES_FILE);
    let looks_like_bot_home = has_rules || names.contains("SOUL.md") || names.contains("MEMORY.md");
    if !names.is_empty() && !looks_like_bot_home {
        return Err(refusal(
            "home_not_empty",
            "This folder already has files in it and is not a bot home (no SOUL.md, MEMORY.md or AGENTS.md); choose an empty or a new folder".to_string(),
        ));
    }
    // Written only when absent: `create_new` makes the check-and-write atomic.
    let write_absent = |path: &Path, content: &str| -> std::io::Result<bool> {
        use std::io::Write as _;
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
        {
            Ok(mut file) => {
                file.write_all(content.as_bytes())?;
                Ok(true)
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(err) => Err(err),
        }
    };
    let seed_failed =
        |err: std::io::Error| refusal("seed_failed", format!("Could not seed the bot home: {err}"));
    let mut seeded = false;
    if has_rules {
        let existing = std::fs::read_to_string(&rules).map_err(seed_failed)?;
        if existing != expected {
            return Err(refusal(
                "home_taken",
                "This folder is another bot's home (its AGENTS.md is not this bot's rules); choose a different folder".to_string(),
            ));
        }
    } else {
        seeded = write_absent(&rules, &expected).map_err(seed_failed)?;
    }
    write_absent(&claude_md, berry_protocol::bots::BOT_HOME_CLAUDE_MD).map_err(seed_failed)?;
    Ok((folder.to_string_lossy().into_owned(), seeded))
}

/// Whether `candidate` is `anchor` itself or one of its ancestors.
fn is_same_or_ancestor(candidate: &Path, anchor: &Path) -> bool {
    candidate == anchor || anchor.starts_with(candidate)
}

// ---------------------------------------------------------------------------
// Where an agent keeps things
// ---------------------------------------------------------------------------

/// The directory an agent keeps its own settings in, by its conventions and
/// its own environment variables; `~/.<agent>` for one nobody has heard of.
fn agent_config_dir(agent: &str) -> Option<PathBuf> {
    let home = home()?;
    let from_env = |variable: &str, default: PathBuf| {
        std::env::var_os(variable)
            .map(PathBuf::from)
            .unwrap_or(default)
    };
    Some(match agent {
        "claude" => from_env("CLAUDE_CONFIG_DIR", home.join(".claude")),
        "codex" => from_env("CODEX_HOME", home.join(".codex")),
        "grok" => from_env("GROK_HOME", home.join(".grok")),
        "dsh" => from_env("DSH_HOME", home.join(".dsh")),
        "hermes" => from_env("HERMES_HOME", home.join(".hermes")),
        "pi" => from_env("PI_CODING_AGENT_DIR", home.join(".pi").join("agent")),
        "berry" => from_env("BERRY_AGENT_DATA_DIR", home.join(".berry-agent")),
        "opencode" => from_env(
            "OPENCODE_HOME",
            home.join(".local").join("share").join("opencode"),
        ),
        "cursor" => from_env("CURSOR_CONFIG_DIR", home.join(".cursor")),
        "copilot" => home.join(".copilot"),
        "agy" => home.join(".gemini").join("config"),
        other => home.join(format!(".{other}")),
    })
}

/// The working directory and its ancestors up to the one that holds the
/// repository (it has a `.git`), nearest first. With no repository above it,
/// the working directory alone.
fn project_dirs(cwd: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut current = cwd.to_path_buf();
    loop {
        dirs.push(current.clone());
        if current.join(".git").exists() {
            return dirs;
        }
        match current.parent() {
            Some(parent) => current = parent.to_path_buf(),
            None => break,
        }
    }
    vec![cwd.to_path_buf()]
}

/// A root of skills under `dir`, with the ones every agent reads (`.agents`)
/// first, in the order the old runner looked.
fn project_skills_roots(dir: &Path, agent: &str) -> Vec<PathBuf> {
    let mut roots = vec![dir.join(".agents").join("skills")];
    match agent {
        "claude" => roots.push(dir.join(".claude").join("skills")),
        "codex" => roots.push(dir.join(".codex").join("skills")),
        "grok" => roots.push(dir.join(".grok").join("skills")),
        "copilot" => {
            roots.push(dir.join(".copilot").join("skills"));
            roots.push(dir.join(".github").join("skills"));
        }
        "dsh" => roots.push(dir.join(".dsh").join("skills")),
        "hermes" => roots.push(dir.join(".hermes").join("skills")),
        "agy" => {
            roots.push(dir.join(".agent").join("skills"));
            roots.push(dir.join("_agents").join("skills"));
            roots.push(dir.join("_agent").join("skills"));
        }
        _ => {}
    }
    roots
}

/// The user's roots of skills: `~/.agents/skills` and the agent's own.
fn user_skills_roots(agent: &str) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(home) = home() {
        roots.push(home.join(".agents").join("skills"));
    }
    if let Some(config) = agent_config_dir(agent) {
        match agent {
            "claude" | "codex" | "grok" | "copilot" | "dsh" | "hermes" | "berry" => {
                roots.push(config.join("skills"));
            }
            "agy" => {
                roots.push(config.join("skills"));
                if let Some(home) = home() {
                    roots.push(home.join(".gemini").join("antigravity-cli").join("skills"));
                }
            }
            _ => {}
        }
    }
    roots
}

/// The user's directory of slash commands, for the agents that have one.
fn user_commands_dir(agent: &str) -> Option<PathBuf> {
    let home = home()?;
    match agent {
        "claude" | "codex" => agent_config_dir(agent).map(|config| {
            config.join(if agent == "claude" {
                "commands"
            } else {
                "prompts"
            })
        }),
        "opencode" => Some(
            std::env::var_os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".config"))
                .join("opencode")
                .join("command"),
        ),
        "grok" => Some(home.join(".agents").join("commands")),
        _ => None,
    }
}

fn project_commands_dir(dir: &Path, agent: &str) -> Option<PathBuf> {
    match agent {
        "claude" => Some(dir.join(".claude").join("commands")),
        "codex" => Some(dir.join(".codex").join("prompts")),
        "opencode" => Some(dir.join(".opencode").join("command")),
        "grok" => Some(dir.join(".grok").join("commands")),
        _ => None,
    }
}

/// The plugins an agent installed: each with the path of its newest
/// installation (`<config>/plugins/installed_plugins.json`, as Claude writes
/// it) and its name — the key before the last `@`.
fn installed_plugins(agent: &str) -> Vec<(String, PathBuf)> {
    let Some(installed) =
        agent_config_dir(agent).map(|config| config.join("plugins").join("installed_plugins.json"))
    else {
        return Vec::new();
    };
    let Ok(text) = fs::read_to_string(&installed) else {
        return Vec::new();
    };
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(&text) else {
        return Vec::new();
    };
    let Some(Value::Object(plugins)) = root.get("plugins") else {
        return Vec::new();
    };
    let mut found: Vec<(String, PathBuf)> = Vec::new();
    for (key, installations) in plugins {
        let Value::Array(installations) = installations else {
            continue;
        };
        let name = match key.rfind('@') {
            Some(at) if at > 0 => key[..at].to_string(),
            _ => key.clone(),
        };
        // The stamps are ISO-8601 in one zone, so the newest is the last word.
        let newest = installations
            .iter()
            .filter_map(|installation| {
                let path = installation.get("installPath")?.as_str()?;
                let stamp = ["lastUpdated", "installedAt"]
                    .iter()
                    .find_map(|field| installation.get(field).and_then(Value::as_str))
                    .unwrap_or_default();
                Some((stamp.to_string(), expand_home(Path::new(path))))
            })
            .max_by(|a, b| a.0.cmp(&b.0));
        if let Some((_, path)) = newest {
            found.push((name, path));
        }
    }
    found.sort_by(|a, b| a.0.cmp(&b.0));
    found
}

/// Where every skill the session can be offered lives, in the order a name is
/// taken: project, user, plugin, admin.
fn skill_roots(cwd: &Path, agent: &str) -> Vec<(String, PathBuf)> {
    let mut roots = Vec::new();
    for dir in project_dirs(cwd) {
        for root in project_skills_roots(&dir, agent) {
            roots.push(("project".to_string(), root));
        }
    }
    for root in user_skills_roots(agent) {
        roots.push(("user".to_string(), root));
    }
    for (plugin, install) in installed_plugins(agent) {
        roots.push((format!("plugin:{plugin}"), install.join("skills")));
    }
    if agent == "codex" {
        roots.push(("admin".to_string(), PathBuf::from("/etc/codex/skills")));
    }
    roots
}

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

/// What a markdown file says under `---` before its body: the top-level
/// fields, each as one line of text. Enough for `name` and `description`,
/// however they are quoted or folded.
fn split_frontmatter(text: &str) -> (HashMap<String, String>, String) {
    let mut fields = HashMap::new();
    let mut lines = text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line));
    if lines.next() != Some("---") {
        return (fields, text.trim().to_string());
    }
    let mut yaml: Vec<&str> = Vec::new();
    let mut closed = false;
    for line in lines.by_ref() {
        if line == "---" {
            closed = true;
            break;
        }
        yaml.push(line);
    }
    if !closed {
        return (fields, text.trim().to_string());
    }
    let body = lines.collect::<Vec<_>>().join("\n").trim().to_string();
    parse_yaml_fields(&yaml, &mut fields);
    (fields, body)
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

fn unquote(value: &str) -> String {
    let value = value.trim();
    for quote in ['"', '\''] {
        if let Some(inner) = value
            .strip_prefix(quote)
            .and_then(|rest| rest.strip_suffix(quote))
            && !inner.is_empty()
        {
            return inner.replace("\\\"", "\"").replace("\\n", "\n");
        }
    }
    value.to_string()
}

/// The top-level `key: value` lines of a frontmatter: a value on its line, or
/// the indented lines under one that is empty (a plain one folded over several
/// lines, or a `|` / `>` block).
fn parse_yaml_fields(lines: &[&str], fields: &mut HashMap<String, String>) {
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        let trimmed = line.trim_start();
        if indent_of(line) != 0 || trimmed.is_empty() || trimmed.starts_with('#') {
            index += 1;
            continue;
        }
        let Some((key, value)) = line.split_once(':') else {
            index += 1;
            continue;
        };
        let key = key.trim();
        if key.is_empty() || key.contains(char::is_whitespace) {
            index += 1;
            continue;
        }
        let mut value = value.trim().to_string();
        index += 1;
        if value.is_empty() || value == "|" || value == ">" || value == "|-" || value == ">-" {
            let mut block: Vec<String> = Vec::new();
            while index < lines.len() {
                let next = lines[index];
                if !next.trim().is_empty() && indent_of(next) == 0 {
                    break;
                }
                block.push(next.trim().to_string());
                index += 1;
            }
            while block.last().is_some_and(String::is_empty) {
                block.pop();
            }
            let folded = value.starts_with('>');
            value = if folded {
                block.join(" ")
            } else {
                block.join("\n")
            };
        }
        fields.insert(key.to_string(), unquote(&value));
    }
}

// ---------------------------------------------------------------------------
// Skills and slash commands
// ---------------------------------------------------------------------------

fn read_capped(path: &Path, cap: usize) -> Option<Vec<u8>> {
    let file = fs::File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.take(cap as u64).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

/// The skills one root holds: a directory with a `SKILL.md` is a skill, named
/// as its frontmatter says or as its directory is called.
fn skills_under(
    root: &Path,
    source: &str,
    namespace: Option<&str>,
    include_system: bool,
) -> Vec<LocalSkill> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if name.starts_with('.') {
            // Codex keeps its own skills in `.system`; they are offered too.
            if include_system
                && name == ".system"
                && kind.is_dir()
                && let Ok(system) = fs::read_dir(entry.path())
            {
                for sub in system.flatten() {
                    let sub_name = sub.file_name().to_string_lossy().into_owned();
                    if !sub_name.starts_with('.') && sub.path().is_dir() {
                        dirs.push(sub.path());
                    }
                }
            }
            continue;
        }
        if kind.is_dir() {
            dirs.push(entry.path());
        }
    }
    dirs.sort();
    dirs.into_iter()
        .filter_map(|dir| {
            let bytes = read_capped(&dir.join("SKILL.md"), MAX_SKILL_FILE_BYTES + 1)?;
            if bytes.len() > MAX_SKILL_FILE_BYTES {
                return None;
            }
            let (fields, body) = split_frontmatter(&String::from_utf8_lossy(&bytes));
            let mut name = fields
                .get("name")
                .map(|name| name.trim().to_string())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| {
                    dir.file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_default()
                });
            if name.is_empty() {
                return None;
            }
            if let Some(namespace) = namespace
                && !name.starts_with(&format!("{namespace}:"))
            {
                name = format!("{namespace}:{name}");
            }
            Some(LocalSkill {
                name,
                description: fields
                    .get("description")
                    .map(|description| description.trim().to_string())
                    .filter(|description| !description.is_empty()),
                path: path_text(&dir.join("SKILL.md")),
                source: source.to_string(),
                content: Some(body),
            })
        })
        .collect()
}

/// The skills offered to a session working in `cwd` with `agent`: the first
/// one of a name wins (project, then user, then a plugin's, then the
/// administrator's), sorted by name.
pub(crate) use crate::local_fs::read_file;

pub(crate) fn skills(cwd: &Path, agent: &str) -> Vec<LocalSkill> {
    let mut seen = HashSet::new();
    let mut all: Vec<LocalSkill> = Vec::new();
    for (source, root) in skill_roots(cwd, agent) {
        let (source_name, namespace) = match source.split_once(':') {
            Some(("plugin", plugin)) => ("plugin", Some(plugin)),
            _ => (source.as_str(), None),
        };
        let include_system = source_name == "user" && agent == "codex";
        for skill in skills_under(&root, source_name, namespace, include_system) {
            if seen.insert(skill.name.clone()) {
                all.push(skill);
            }
        }
    }
    all.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then(a.name.cmp(&b.name))
    });
    all
}

/// One skill by exact name for an agent working in `cwd` (the MCP
/// `skill_lookup` tool): the same discovery the session's skill list uses.
pub fn lookup_skill(cwd: &Path, agent: &str, name: &str) -> Option<LocalSkill> {
    let wanted = name.trim();
    if wanted.is_empty() {
        return None;
    }
    skills(cwd, agent)
        .into_iter()
        .find(|skill| skill.name == wanted)
}

/// The commands under a directory of them: every `.md` file, named by its path
/// under the directory with `:` between the parts, as the agent names them.
fn commands_under(dir: &Path, source: &str, plugin: Option<&str>) -> Vec<LocalSlashCommand> {
    let mut commands = Vec::new();
    let mut queue: VecDeque<(PathBuf, Vec<String>)> =
        VecDeque::from([(dir.to_path_buf(), Vec::new())]);
    while let Some((current, segments)) = queue.pop_front() {
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if name.starts_with('.') || kind.is_symlink() || name.contains(':') {
                continue;
            }
            if kind.is_dir() {
                let mut segments = segments.clone();
                segments.push(name);
                queue.push_back((entry.path(), segments));
                continue;
            }
            if !kind.is_file() {
                continue;
            }
            let Some(base) = name.strip_suffix(".md") else {
                continue;
            };
            if base.is_empty() || base.contains(':') {
                continue;
            }
            let mut parts = segments.clone();
            parts.push(base.to_string());
            let local = parts.join(":");
            let command_name = match plugin {
                Some(plugin) => format!("{plugin}:{local}"),
                None => local,
            };
            let fallback = match plugin {
                Some(plugin) => format!("{plugin} command"),
                None => "Custom command".to_string(),
            };
            let (description, content) = match read_capped(&entry.path(), MAX_SKILL_FILE_BYTES + 1)
            {
                Some(bytes) if bytes.len() <= MAX_SKILL_FILE_BYTES => {
                    let (fields, body) = split_frontmatter(&String::from_utf8_lossy(&bytes));
                    (
                        fields
                            .get("description")
                            .map(|description| description.trim().to_string())
                            .filter(|description| !description.is_empty())
                            .unwrap_or_else(|| fallback.clone()),
                        Some(body),
                    )
                }
                _ => (fallback.clone(), None),
            };
            commands.push(LocalSlashCommand {
                name: command_name,
                description: Some(description),
                path: path_text(&entry.path()),
                source: source.to_string(),
                plugin_name: plugin.map(str::to_string),
                content,
            });
        }
    }
    commands
}

/// The slash commands defined for a session working in `cwd` with `agent` —
/// not the ones the agent has built in. Of one name the project's wins over a
/// plugin's, and a plugin's over the user's; sorted by name.
fn slash_commands(cwd: &Path, agent: &str) -> Vec<LocalSlashCommand> {
    let mut by_name: HashMap<String, LocalSlashCommand> = HashMap::new();
    fn add(command: LocalSlashCommand, by_name: &mut HashMap<String, LocalSlashCommand>) {
        by_name.insert(command.name.clone(), command);
    }
    if let Some(dir) = user_commands_dir(agent) {
        for command in commands_under(&dir, "user", None) {
            add(command, &mut by_name);
        }
    }
    if agent == "claude" {
        for (plugin, install) in installed_plugins(agent) {
            for command in commands_under(&install.join("commands"), "plugin", Some(&plugin)) {
                add(command, &mut by_name);
            }
        }
    }
    for dir in project_dirs(cwd) {
        if let Some(commands_dir) = project_commands_dir(&dir, agent) {
            for command in commands_under(&commands_dir, "project", None) {
                add(command, &mut by_name);
            }
        }
    }
    let mut all: Vec<LocalSlashCommand> = by_name.into_values().collect();
    all.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then(a.name.cmp(&b.name))
    });
    all
}

// ---------------------------------------------------------------------------
// Directory, file, search
// ---------------------------------------------------------------------------

/// Where a searched path matched: its own name counts before the directories
/// above it.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Match {
    Name,
    Path,
}

pub(crate) fn search_files(cwd: &Path, query: &str, limit: usize) -> Vec<String> {
    let needle = query.to_lowercase();
    let start = Instant::now();
    let mut queue = VecDeque::from([cwd.to_path_buf()]);
    let mut seen = 0usize;
    let mut hits: Vec<(Match, usize, String)> = Vec::new();
    while let Some(dir) = queue.pop_front() {
        if start.elapsed() > BUDGET {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            seen += 1;
            if seen > MAX_SEARCH_ENTRIES {
                return finish_search(hits, limit);
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') || SKIPPED_DIR_NAMES.contains(&name.as_str()) {
                    continue;
                }
                queue.push_back(path);
                continue;
            }
            if !(kind.is_file() || (kind.is_symlink() && path.is_file())) {
                continue;
            }
            // W0-09: never hand out the path of a credential file (`.env`,
            // keys, agent settings …) through a workspace file search.
            if crate::local_fs::credential_sensitive(&path) {
                continue;
            }
            let relative = path
                .strip_prefix(cwd)
                .map(path_text)
                .unwrap_or_else(|_| path_text(&path))
                .to_lowercase();
            let name = path
                .file_name()
                .map(|name| name.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            let found = if needle.is_empty() {
                Match::Path
            } else if name.contains(&needle) {
                Match::Name
            } else if relative.contains(&needle) {
                Match::Path
            } else {
                continue;
            };
            hits.push((found, relative.len(), path_text(&absolute(&path))));
        }
    }
    finish_search(hits, limit)
}

fn finish_search(mut hits: Vec<(Match, usize, String)>, limit: usize) -> Vec<String> {
    hits.sort();
    hits.into_iter()
        .take(limit)
        .map(|(_, _, path)| path)
        .collect()
}

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

/// Whether a path a Git op names (relative to the work tree) is a credential
/// the blacklist forbids reading. Unresolvable paths fail closed.
fn git_path_credential_sensitive(cwd: &Path, path: &str) -> bool {
    match crate::sensitive_paths::resolve_path(path, Some(cwd), home().as_deref()) {
        Some(resolved) => crate::local_fs::credential_sensitive(&resolved),
        None => true,
    }
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<String, RpcError> {
    let mut child = Command::new("git")
        .env("SUDO_ASKPASS", "/bin/false")
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| RpcError::new("local_unsupported", "git is not installed"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| RpcError::new("local_failed", "git gave nothing to read"))?;
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.take(MAX_GIT_OUTPUT_BYTES).read_to_end(&mut out);
        out
    });
    let deadline = Instant::now() + BUDGET;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() > deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(RpcError::new(
                        "local_timeout",
                        "git did not answer in time".to_string(),
                    ));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(err) => return Err(RpcError::new("local_failed", err.to_string())),
        }
    };
    let out = reader.join().unwrap_or_default();
    if !status.success() {
        return Err(RpcError::new(
            "local_failed",
            format!(
                "git {} ended with {}",
                args.join(" "),
                status
                    .code()
                    .map(|code| code.to_string())
                    .unwrap_or_else(|| "a signal".to_string())
            ),
        ));
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// Whether `cwd` is in a Git repository: it, or a directory above it, holds
/// a `.git`.
fn in_repository(cwd: &Path) -> bool {
    cwd.ancestors().any(|dir| dir.join(".git").exists())
}

/// A path as Git writes it when it has to be quoted (a name with characters
/// it escapes), as the name is on disk.
fn unquote_git_path(raw: &str) -> String {
    let raw = raw.trim_end();
    let Some(inner) = raw
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
    else {
        return raw.to_string();
    };
    let mut out: Vec<u8> = Vec::new();
    let mut chars = inner.bytes();
    while let Some(byte) = chars.next() {
        if byte != b'\\' {
            out.push(byte);
            continue;
        }
        match chars.next() {
            Some(b'n') => out.push(b'\n'),
            Some(b't') => out.push(b'\t'),
            Some(b'r') => out.push(b'\r'),
            Some(b'"') => out.push(b'"'),
            Some(b'\\') => out.push(b'\\'),
            Some(digit @ b'0'..=b'7') => {
                // An octal escape is three digits: one byte of the name.
                let mut value = u16::from(digit - b'0');
                for _ in 0..2 {
                    match chars.next() {
                        Some(next @ b'0'..=b'7') => value = value * 8 + u16::from(next - b'0'),
                        Some(other) => {
                            out.push(value as u8);
                            out.push(other);
                            value = 0;
                            break;
                        }
                        None => break,
                    }
                }
                if value != 0 {
                    out.push(value as u8);
                }
            }
            Some(other) => {
                out.push(b'\\');
                out.push(other);
            }
            None => out.push(b'\\'),
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// What the op asks of the working tree.
enum Want {
    /// The branch and the changed files, with lines added and removed.
    Status,
    /// `git diff --numstat`, of what is staged or of the working tree alone.
    Numstat { staged: bool },
    /// The diff of one file.
    Diff { path: String, staged: Option<bool> },
}

/// `git status --porcelain=v2 --branch`: the branch, every changed file with
/// its two-letter state (`??` for one Git does not track), and the text as
/// Git printed it.
#[allow(clippy::type_complexity)]
fn git_status(cwd: &Path) -> Result<(Option<String>, Vec<(String, String)>, String), RpcError> {
    let text = run_git(cwd, &["status", "--porcelain=v2", "--branch"])?;
    let mut branch = None;
    let mut files = Vec::new();
    let mut kept: Vec<&str> = Vec::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        match line.as_bytes().first() {
            Some(b'#') => {
                if let Some(head) = line.strip_prefix("# branch.head ")
                    && head != "(detached)"
                {
                    branch = Some(head.trim().to_string());
                }
                kept.push(line);
            }
            // `1 <XY> …  <path>`, `2 <XY> … <score> <path><TAB><origPath>` and
            // `u <XY> … <path>`: the state is two characters after the kind.
            Some(kind @ (b'1' | b'2' | b'u')) if line.len() >= 5 => {
                let state = line[2..4].to_string();
                let mut fields = line[5..].split(' ');
                let path_field = match kind {
                    b'1' => fields.nth(6),
                    b'2' => fields.nth(7),
                    _ => fields.nth(8),
                };
                let Some(path_field) = path_field else {
                    continue;
                };
                // A rename is named by what the file is now; what it was
                // follows a tab.
                let path = path_field.split('\t').next().unwrap_or(path_field);
                let path = unquote_git_path(path);
                if git_path_credential_sensitive(cwd, &path) {
                    continue;
                }
                files.push((state, path));
                kept.push(line);
            }
            Some(b'?') if line.len() >= 3 => {
                let path = unquote_git_path(&line[2..]);
                if git_path_credential_sensitive(cwd, &path) {
                    continue;
                }
                files.push(("??".to_string(), path));
                kept.push(line);
            }
            // `!` is an ignored file: nothing changed.
            _ => {}
        }
    }
    let mut output = kept.join("\n");
    if !output.is_empty() && text.ends_with('\n') {
        output.push('\n');
    }
    Ok((branch, files, output))
}

fn parse_count(raw: &str) -> Option<i64> {
    raw.trim().parse().ok()
}

/// `git diff --numstat`: the text Git printed, and by path the lines added
/// and removed (`None` where Git writes `-`: a binary file).
#[allow(clippy::type_complexity)]
fn git_numstat(
    cwd: &Path,
    staged: bool,
) -> Result<(String, HashMap<String, (Option<i64>, Option<i64>)>), RpcError> {
    let text = if staged {
        run_git(cwd, &["diff", "--numstat", "--cached"])?
    } else {
        run_git(cwd, &["diff", "--numstat"])?
    };
    Ok(parse_numstat(cwd, &text))
}

/// The `--numstat` lines Git printed, with credential paths left out — both
/// from the text a client reads and from the per-path map.
#[allow(clippy::type_complexity)]
fn parse_numstat(cwd: &Path, text: &str) -> (String, HashMap<String, (Option<i64>, Option<i64>)>) {
    let mut lines = HashMap::new();
    let mut kept: Vec<&str> = Vec::new();
    for line in text.lines() {
        let mut parts = line.split('\t');
        let (Some(added), Some(removed), Some(path)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let path = unquote_git_path(path);
        if git_path_credential_sensitive(cwd, &path) {
            continue;
        }
        lines.insert(path, (parse_count(added), parse_count(removed)));
        kept.push(line);
    }
    let mut output = kept.join("\n");
    if !output.is_empty() && text.ends_with('\n') {
        output.push('\n');
    }
    (output, lines)
}

/// `git diff --no-index` of an untracked file against nothing: its whole text
/// as a diff. Ended with 1 is success here.
fn run_git_no_index(cwd: &Path, path: &str) -> Result<String, RpcError> {
    let output = Command::new("git")
        .env("SUDO_ASKPASS", "/bin/false")
        .args(["diff", "--no-index", "--", "/dev/null", path])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|err| RpcError::new("local_failed", err.to_string()))?;
    match output.status.code() {
        Some(0) | Some(1) => Ok(String::from_utf8_lossy(&output.stdout).into_owned()),
        _ => Err(RpcError::new(
            "local_failed",
            "git diff --no-index ended with a signal".to_string(),
        )),
    }
}

/// Lines added and removed per path against the last commit — or, in a
/// repository that has none, against the index.
#[allow(clippy::type_complexity)]
fn git_numstat_head(cwd: &Path) -> Result<HashMap<String, (Option<i64>, Option<i64>)>, RpcError> {
    run_git(cwd, &["diff", "--numstat", "HEAD"])
        .or_else(|_| run_git(cwd, &["diff", "--numstat"]))
        .map(|text| parse_numstat(cwd, &text).1)
}

/// The working tree at `cwd` as the op asks for it. Not a repository is
/// `local_not_a_repository`.
fn git_state(cwd: &Path, want: Want) -> Result<LocalGit, RpcError> {
    // A credential path is refused before Git is asked anything (and even
    // outside a repository, so the answer cannot be used as a probe).
    if let Want::Diff { path, .. } = &want {
        let path = path.trim();
        if git_path_credential_sensitive(cwd, path) {
            return Err(RpcError::new(
                "permission_denied",
                format!("{path} is in a protected credential/sensitive location"),
            ));
        }
    }
    if !in_repository(cwd) {
        return Err(RpcError::new(
            "local_not_a_repository",
            format!("{} is not in a Git repository", path_text(cwd)),
        ));
    }
    match want {
        Want::Status => {
            let (branch, files, output) = git_status(cwd)?;
            let lines = git_numstat_head(cwd)?;
            let files = files
                .into_iter()
                .map(|(status, path)| {
                    let (additions, deletions) = if status == "??" {
                        (None, None)
                    } else {
                        lines.get(&path).cloned().unwrap_or((None, None))
                    };
                    LocalGitFile {
                        path,
                        status,
                        additions,
                        deletions,
                    }
                })
                .collect();
            Ok(LocalGit {
                branch,
                files,
                diff: None,
                output: Some(output),
            })
        }
        Want::Numstat { staged } => {
            let (output, _) = git_numstat(cwd, staged)?;
            Ok(LocalGit {
                branch: None,
                files: Vec::new(),
                diff: None,
                output: Some(output),
            })
        }
        Want::Diff { path, staged } => {
            let path = path.trim();
            let (_, files, _) = git_status(cwd)?;
            let untracked = files
                .iter()
                .any(|(state, changed)| changed == path && state == "??");
            let diff = if untracked {
                run_git_no_index(cwd, path)?
            } else {
                // Against the last commit unless a side was asked for.
                let args: Vec<&str> = match staged {
                    Some(true) => vec!["diff", "--cached", "--", path],
                    Some(false) => vec!["diff", "--", path],
                    None => vec!["diff", "HEAD", "--", path],
                };
                run_git(cwd, &args)
                    .or_else(|_| run_git(cwd, &["diff", "--", path]))?
                    .chars()
                    .take(MAX_FILE_BYTES)
                    .collect()
            };
            Ok(LocalGit {
                branch: None,
                files: Vec::new(),
                diff: Some(diff),
                output: None,
            })
        }
    }
}

#[cfg(test)]
mod hardening_tests {
    use super::*;
    use crate::local_fs::list_directory;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir =
            std::env::temp_dir().join(format!("berry-local-{tag}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn read_file_allows_arbitrary_directory_but_blocks_credentials() {
        let dir = scratch("read");
        let arbitrary = dir.join("report.txt");
        fs::write(&arbitrary, "hello").unwrap();
        let cwd = dir.join("workspace");
        fs::create_dir_all(&cwd).unwrap();
        let file = read_file(&arbitrary, &cwd, "claude").unwrap();
        assert_eq!(file.content, "hello");

        let secret_dir = dir.join(".ssh");
        fs::create_dir_all(&secret_dir).unwrap();
        let secret = secret_dir.join("id_ed25519");
        fs::write(&secret, "SECRET").unwrap();
        let err = read_file(&secret, &cwd, "claude").unwrap_err();
        assert_eq!(err.code, "permission_denied");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_directory_honours_limit_and_budget() {
        let dir = scratch("list");
        for index in 0..12 {
            fs::write(dir.join(format!("f{index:02}.txt")), "x").unwrap();
        }
        let entries = list_directory(&dir, 5).unwrap();
        assert_eq!(entries.len(), 5);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_reads_keep_credentials_out_of_listings_search_and_git_diff() {
        let dir = scratch("credentials");
        fs::write(dir.join("notes.txt"), "ok").unwrap();
        fs::write(dir.join(".env"), "SECRET=1").unwrap();
        fs::create_dir_all(dir.join(".ssh")).unwrap();
        fs::write(dir.join(".ssh/id_ed25519"), "PRIVATE").unwrap();

        // A directory listing shows ordinary files and omits credentials.
        let entries = list_directory(&dir, 500).unwrap();
        let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert!(names.contains(&"notes.txt"), "{names:?}");
        assert!(!names.contains(&".env"), "{names:?}");
        assert!(!names.contains(&".ssh"), "{names:?}");

        // The credential directory itself is refused.
        let err = list_directory(&dir.join(".ssh"), 500).unwrap_err();
        assert_eq!(err.code, "permission_denied");

        // A workspace file search never names a credential file.
        assert!(search_files(&dir, "env", 20).is_empty());
        assert_eq!(search_files(&dir, "notes", 20).len(), 1);

        // `gitDiffFile` refuses a credential path before running git.
        let cwd = Some(dir.to_string_lossy().into_owned());
        let refused = handle(
            LocalRequest {
                op: "gitDiffFile".to_string(),
                path: Some(".env".to_string()),
                cwd: cwd.clone(),
                ..Default::default()
            },
            &|_| {},
        )
        .unwrap_err();
        assert_eq!(refused.code, "permission_denied");
        // An ordinary path is not refused by the blacklist (this scratch
        // directory is no Git repository).
        let allowed = handle(
            LocalRequest {
                op: "gitDiffFile".to_string(),
                path: Some("notes.txt".to_string()),
                cwd,
                ..Default::default()
            },
            &|_| {},
        )
        .unwrap_err();
        assert_eq!(allowed.code, "local_not_a_repository");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn read_file_reports_symlink_loop_and_prepare_home_resolves_parent_symlink() {
        let dir = scratch("links");
        let real_parent = dir.join("real-parent");
        fs::create_dir_all(&real_parent).unwrap();
        let link_parent = dir.join("link-parent");
        std::os::unix::fs::symlink(&real_parent, &link_parent).unwrap();
        let (resolved, seeded) =
            prepare_bot_home(link_parent.join("bot-home").to_str().unwrap(), "Test Bot").unwrap();
        assert!(seeded);
        let canonical_parent = fs::canonicalize(&real_parent).unwrap();
        assert!(Path::new(&resolved).starts_with(&canonical_parent));

        let a = dir.join("loop-a");
        let b = dir.join("loop-b");
        std::os::unix::fs::symlink(&b, &a).unwrap();
        std::os::unix::fs::symlink(&a, &b).unwrap();
        let err = read_file(&a, &dir, "claude").unwrap_err();
        assert_eq!(err.code, "symlink_loop");
        let _ = fs::remove_dir_all(&dir);
    }
}
