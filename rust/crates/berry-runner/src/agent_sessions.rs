//! The sessions an agent keeps on this machine, as the agent recorded them —
//! for a page that offers to take one into a session of its own. First they
//! are listed: what was last said in each, where it worked, when it changed.
//! Then one is read as the turns that were said in it. Only what the agent
//! wrote is read; nothing of its is changed.
//!
//! Claude, dsh, Codex and Pi keep session logs a reader can follow. An agent
//! whose store is not read here says so (`local_unsupported`), and the page
//! says it for that agent.

use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use berry_protocol::{LocalAgentMessage, LocalAgentSession, RpcError};
use serde_json::Value;

/// The most sessions listed — the newest of them.
const MAX_SESSIONS: usize = 400;
/// How much of a log is read to know a session (where it worked, its title,
/// what was said first), and from its end (what was said last).
const HEAD_BYTES: u64 = 128 * 1024;
const TAIL_BYTES: u64 = 256 * 1024;
/// A log no bigger than this is read whole to count its messages, up to this
/// much of it once a compressed one is undone.
const COUNT_UNDER_BYTES: u64 = 8 * 1024 * 1024;
const COUNT_WHOLE_UNDONE_BYTES: u64 = 64 * 1024 * 1024;
/// A transcript: the most of a log that is read, the most messages answered,
/// and a line past this size is not looked into.
const TRANSCRIPT_MAX_BYTES: u64 = 192 * 1024 * 1024;
const TRANSCRIPT_MAX_MESSAGES: usize = 2_000;
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
/// The most files looked at to find an agent's sessions.
const MAX_FILES: usize = 4_000;
/// The start of what was first said that stands in for a missing title, and
/// how much of what was said last the page is given.
const TITLE_CHARS: usize = 80;
const LAST_MESSAGE_CHARS: usize = 500;

fn unsupported(agent: &str) -> RpcError {
    RpcError::new(
        "local_unsupported",
        format!("the sessions {agent} keeps on this machine are not read"),
    )
}

/// The sessions `agent` keeps here, the newest first; with `cwd`, only those
/// that worked in that directory.
pub fn list(
    agent: &str,
    cwd: Option<&str>,
    config_dir: Option<&Path>,
) -> Result<Vec<LocalAgentSession>, RpcError> {
    let Some(config) = config_dir else {
        return Ok(Vec::new());
    };
    let mut logs = match agent {
        "claude" => claude_logs(config),
        "dsh" => dsh_logs(config),
        "codex" => codex_logs(config),
        "pi" => pi_logs(config),
        "opencode" => return Ok(crate::agent_sessions_extra::list_opencode(config, cwd)),
        "cursor" => return Ok(crate::agent_sessions_extra::list_cursor(config, cwd)),
        other => return Err(unsupported(other)),
    };
    logs.sort_by_key(|log| std::cmp::Reverse(log.modified_at));
    logs.truncate(MAX_SESSIONS);
    let wanted = cwd.map(str::trim).filter(|cwd| !cwd.is_empty());
    let mut out = Vec::new();
    for log in &logs {
        let Some(session) = describe(log) else {
            continue;
        };
        // A session whose directory the agent did not say is kept: the page
        // can still show where its file is.
        if let (Some(wanted), Some(had)) = (wanted, session.cwd.as_deref())
            && !same_directory(wanted, had)
        {
            continue;
        }
        out.push(session);
    }
    Ok(out)
}

/// One of `agent`'s sessions here read as a whole: what it is (as `list`
/// would name it) and what was said in it, in the order it was said.
pub fn read_session(
    agent: &str,
    native_session_id: &str,
    config_dir: Option<&Path>,
) -> Result<(Option<LocalAgentSession>, Vec<LocalAgentMessage>), RpcError> {
    let Some(config) = config_dir else {
        return Ok((None, Vec::new()));
    };
    let id = check_id(native_session_id)?;
    let log = match agent {
        "claude" => find_claude(config, id),
        "dsh" => find_dsh(config, id),
        "codex" => find_by_header(codex_logs(config), id),
        "pi" => find_by_header(pi_logs(config), id),
        "opencode" => return crate::agent_sessions_extra::read_opencode(config, id),
        "cursor" => return crate::agent_sessions_extra::read_cursor(config, id),
        other => return Err(unsupported(other)),
    }
    .ok_or_else(|| {
        RpcError::new(
            "local_not_found",
            format!("{agent} has no session {id} on this machine"),
        )
    })?;
    // Keep the most recent messages when a log is huge: the end of the
    // conversation is what the page offers to import, not its oldest part.
    let mut messages: std::collections::VecDeque<LocalAgentMessage> =
        std::collections::VecDeque::with_capacity(TRANSCRIPT_MAX_MESSAGES);
    read(&log, TRANSCRIPT_MAX_BYTES, &mut |line| {
        if let Line::Said(message) = line {
            if messages.len() == TRANSCRIPT_MAX_MESSAGES {
                messages.pop_front();
            }
            messages.push_back(message);
        }
    })
    .map_err(|err| {
        RpcError::new(
            "local_failed",
            format!("the session's log could not be read: {err}"),
        )
    })?;
    Ok((describe(&log), messages.into_iter().collect()))
}

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

/// One of an agent's session logs.
struct Log {
    /// The session's id where the file's place names it; Codex's and Pi's
    /// files say it in their first line instead.
    native_session_id: Option<String>,
    file: PathBuf,
    modified_at: i64,
    /// The file's size as it lies on disk.
    size: u64,
    /// dsh keeps its log compressed.
    compressed: bool,
}

/// What one line of a log says that matters here.
enum Line {
    Session {
        id: Option<String>,
        cwd: Option<String>,
    },
    Title(String),
    Said(LocalAgentMessage),
}

/// dsh's log inside a session's directory.
const DSH_LOG: &str = "session.v4.jsonl.zstd";

fn modified_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|at| at.duration_since(UNIX_EPOCH).ok())
        .map(|since| since.as_millis() as i64)
        .unwrap_or(0)
}

fn plain_log(native_session_id: Option<String>, file: PathBuf) -> Log {
    Log {
        native_session_id,
        size: fs::metadata(&file).map(|meta| meta.len()).unwrap_or(0),
        modified_at: modified_ms(&file),
        file,
        compressed: false,
    }
}

/// The entries of a directory, sorted by name, that pass `keep`.
fn entries(dir: &Path, keep: impl Fn(&fs::DirEntry) -> bool) -> Vec<PathBuf> {
    let Ok(read) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<PathBuf> = read
        .flatten()
        .filter(|entry| keep(entry))
        .map(|entry| entry.path())
        .collect();
    out.sort();
    out.truncate(MAX_FILES);
    out
}

fn is_dir(entry: &fs::DirEntry) -> bool {
    entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false)
}

fn is_jsonl(entry: &fs::DirEntry) -> bool {
    entry.path().extension().is_some_and(|ext| ext == "jsonl")
}

/// Claude: `projects/<directory it worked in>/<session id>.jsonl`.
fn claude_logs(config: &Path) -> Vec<Log> {
    let mut out = Vec::new();
    for project in entries(&config.join("projects"), is_dir) {
        for file in entries(&project, is_jsonl) {
            let id = file
                .file_stem()
                .map(|stem| stem.to_string_lossy().into_owned())
                .unwrap_or_default();
            if !id.is_empty() {
                out.push(plain_log(Some(id), file));
            }
        }
    }
    out
}

fn find_claude(config: &Path, id: &str) -> Option<Log> {
    entries(&config.join("projects"), is_dir)
        .into_iter()
        .map(|project| project.join(format!("{id}.jsonl")))
        .find(|file| file.is_file())
        .map(|file| plain_log(Some(id.to_string()), file))
}

/// dsh: `sessions/<directory it worked in>/<session id>/session.v4.jsonl.zstd`.
fn dsh_logs(config: &Path) -> Vec<Log> {
    let mut out = Vec::new();
    for project in entries(&config.join("sessions"), is_dir) {
        for dir in entries(&project, is_dir) {
            let file = dir.join(DSH_LOG);
            if !file.is_file() {
                continue;
            }
            let mut log = plain_log(
                Some(
                    dir.file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                ),
                file,
            );
            log.compressed = true;
            out.push(log);
        }
    }
    out
}

fn find_dsh(config: &Path, id: &str) -> Option<Log> {
    entries(&config.join("sessions"), is_dir)
        .into_iter()
        .map(|project| project.join(id).join(DSH_LOG))
        .find(|file| file.is_file())
        .map(|file| Log {
            compressed: true,
            ..plain_log(Some(id.to_string()), file)
        })
}

/// Codex: `sessions/<year>/<month>/<day>/rollout-<time>-<session id>.jsonl`.
fn codex_logs(config: &Path) -> Vec<Log> {
    let mut out = Vec::new();
    for year in entries(&config.join("sessions"), is_dir) {
        for month in entries(&year, is_dir) {
            for day in entries(&month, is_dir) {
                for file in entries(&day, |entry| {
                    entry.file_name().to_string_lossy().starts_with("rollout-")
                }) {
                    out.push(plain_log(None, file));
                }
            }
        }
    }
    out
}

/// Pi: `sessions/<directory it worked in>/<time>_<session id>.jsonl`.
fn pi_logs(config: &Path) -> Vec<Log> {
    let mut out = Vec::new();
    for project in entries(&config.join("sessions"), is_dir) {
        for file in entries(&project, is_jsonl) {
            out.push(plain_log(None, file));
        }
    }
    out
}

/// The log whose first line names session `id` (Codex's and Pi's files are
/// found by what they say, not by where they are).
fn find_by_header(mut logs: Vec<Log>, id: &str) -> Option<Log> {
    logs.sort_by_key(|log| std::cmp::Reverse(log.modified_at));
    logs.into_iter().find(|log| {
        let mut found = false;
        let _ = read(log, HEAD_BYTES, &mut |line| {
            if let Line::Session { id: Some(said), .. } = line
                && said == id
            {
                found = true;
            }
        });
        found
    })
}

// ---------------------------------------------------------------------------
// Reading a log
// ---------------------------------------------------------------------------

/// Open a log for reading, its compression undone.
fn opened(log: &Log) -> std::io::Result<Box<dyn BufRead>> {
    let file = fs::File::open(&log.file)?;
    if log.compressed {
        let decoder = zstd::stream::Decoder::new(file)?;
        Ok(Box::new(BufReader::with_capacity(64 * 1024, decoder)))
    } else {
        Ok(Box::new(BufReader::with_capacity(64 * 1024, file)))
    }
}

/// Read a log from its start, up to `max_bytes` of it, saying each line that
/// matters to `note`; whether the end of the log was reached.
fn read(log: &Log, max_bytes: u64, note: &mut dyn FnMut(Line)) -> std::io::Result<bool> {
    let agent = match (
        log.compressed,
        log.file
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default(),
    ) {
        (true, _) => "dsh",
        (false, name) if name.starts_with("rollout-") => "codex",
        // Claude's and Pi's files are named alike; Pi's first line says
        // `session`, and `scan` tells them apart there.
        (false, _) => "claude",
    };
    scan(opened(log)?, max_bytes, agent, note)
}

/// Read the end of a plain log — its last `max_bytes`, from the next whole
/// line — saying each line that matters to `note`. A compressed log is
/// decoded from a zstd frame boundary near its end, falling back to a read
/// from the start when no frame can be found there.
fn read_tail(log: &Log, max_bytes: u64, note: &mut dyn FnMut(Line)) -> std::io::Result<()> {
    if log.compressed {
        if read_compressed_tail(log, max_bytes, note).is_ok() {
            return Ok(());
        }
        return read(log, max_bytes, note).map(|_| ());
    }
    if log.size <= max_bytes {
        return read(log, max_bytes, note).map(|_| ());
    }
    let mut file = fs::File::open(&log.file)?;
    file.seek(SeekFrom::Start(log.size - max_bytes))?;
    let mut reader = BufReader::new(file);
    // The first line is cut by the seek; it is not a line.
    let mut partial = String::new();
    let _ = reader.read_line(&mut partial)?;
    let agent = if log
        .file
        .file_name()
        .is_some_and(|name| name.to_string_lossy().starts_with("rollout-"))
    {
        "codex"
    } else {
        "claude"
    };
    scan(reader, max_bytes, agent, note).map(|_| ())
}

/// Decode the last zstd frames of a compressed log. dsh appends each record
/// (or small group) as its own frame; seeking to the earliest frame magic in
/// the last chunk and decoding from there yields the end of the log without
/// undoing the whole file.
fn read_compressed_tail(
    log: &Log,
    max_bytes: u64,
    note: &mut dyn FnMut(Line),
) -> std::io::Result<()> {
    const MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];
    let mut file = fs::File::open(&log.file)?;
    let window = log.size.min(max_bytes.saturating_mul(4).max(256 * 1024));
    let start = log.size.saturating_sub(window);
    file.seek(SeekFrom::Start(start))?;
    let mut buf = vec![0u8; window as usize];
    file.read_exact(&mut buf)?;
    let Some(offset) = buf.windows(4).position(|slice| slice == MAGIC) else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "no zstd frame in tail",
        ));
    };
    file.seek(SeekFrom::Start(start + offset as u64))?;
    let decoder = zstd::stream::Decoder::new(file)?;
    let mut reader = BufReader::new(decoder);
    // The decompressed tail can be much larger than the compressed window;
    // bound the work while still covering the last record.
    let limit = max_bytes.saturating_mul(128).max(4 * 1024 * 1024);
    let mut left = limit;
    let mut line = String::new();
    while left > 0 {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            break;
        }
        left = left.saturating_sub(read as u64);
        if read > MAX_LINE_BYTES {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(parsed) = parse("dsh", &value) {
            note(parsed);
        }
    }
    Ok(())
}

/// Read lines up to `max_bytes`, parsing each; whether the end was reached.
fn scan<R: BufRead>(
    mut reader: R,
    max_bytes: u64,
    agent: &str,
    note: &mut dyn FnMut(Line),
) -> std::io::Result<bool> {
    let mut left = max_bytes;
    let mut buf = String::new();
    let mut agent = agent;
    let mut first = true;
    while left > 0 {
        buf.clear();
        let read = reader.read_line(&mut buf)?;
        if read == 0 {
            return Ok(true);
        }
        left = left.saturating_sub(read as u64);
        if read > MAX_LINE_BYTES {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(&buf) else {
            continue;
        };
        if first {
            first = false;
            if agent == "claude" && value.get("type").and_then(Value::as_str) == Some("session") {
                agent = "pi";
            }
        }
        // Claude says on every message line where the session worked.
        if agent == "claude"
            && let Some(cwd) = value.get("cwd").and_then(Value::as_str)
        {
            note(Line::Session {
                id: None,
                cwd: Some(cwd.to_string()),
            });
        }
        if let Some(line) = parse(agent, &value) {
            note(line);
        }
    }
    Ok(false)
}

/// What one line of an agent's log says.
fn parse(agent: &str, value: &Value) -> Option<Line> {
    let text = |pointer: &str| -> Option<String> {
        value
            .pointer(pointer)
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    let at = |pointer: &str| text(pointer).and_then(|at| iso_ms(&at)).unwrap_or(0);
    let said = |role: &str, text: String, at: i64| {
        Some(Line::Said(LocalAgentMessage {
            role: role.to_string(),
            text,
            at,
        }))
    };
    match agent {
        "claude" => {
            let kind = text("/type")?;
            let flag = |key: &str| value.get(key).and_then(Value::as_bool) == Some(true);
            match kind.as_str() {
                "custom-title" => text("/customTitle").map(Line::Title),
                "ai-title" => text("/aiTitle").map(Line::Title),
                "summary" => text("/summary").map(Line::Title),
                "user" if !flag("isSidechain") && !flag("isMeta") => {
                    let spoken = claude_text(&value["message"])?;
                    // A slash command's run or a task's notification, as Claude
                    // logs them under the user's name, is not a word of the user's.
                    if claude_injected(&spoken) {
                        return None;
                    }
                    said("user", spoken, at("/timestamp"))
                }
                "assistant" if !flag("isSidechain") => claude_text(&value["message"])
                    .filter(|spoken| !spoken.trim().is_empty())
                    .and_then(|spoken| said("assistant", spoken, at("/timestamp"))),
                _ => None,
            }
        }
        "dsh" => {
            let kind = text("/type")?;
            let at = || value.get("time").and_then(Value::as_i64).unwrap_or(0);
            match kind.as_str() {
                "session" => Some(Line::Session {
                    id: text("/id"),
                    cwd: text("/cwd"),
                }),
                "session/title" => text("/data/title").map(Line::Title),
                // What the runtime spliced in is not the user's word.
                "user/message" if text("/data/source/kind").is_none_or(|kind| kind == "user") => {
                    blocks_text(value.pointer("/data/content"), &["text"])
                        .and_then(|spoken| said("user", spoken, at()))
                }
                "assistant/message" => {
                    blocks_text(value.pointer("/data/message/content"), &["text"])
                        .and_then(|spoken| said("assistant", spoken, at()))
                }
                _ => None,
            }
        }
        "codex" => match text("/type")?.as_str() {
            "session_meta" => Some(Line::Session {
                id: text("/payload/id"),
                cwd: text("/payload/cwd"),
            }),
            "event_msg" => match text("/payload/type")?.as_str() {
                "user_message" => text("/payload/message")
                    .and_then(|spoken| said("user", spoken, at("/timestamp"))),
                "agent_message" => text("/payload/message")
                    .and_then(|spoken| said("assistant", spoken, at("/timestamp"))),
                _ => None,
            },
            _ => None,
        },
        "pi" => match text("/type")?.as_str() {
            "session" => Some(Line::Session {
                id: text("/id"),
                cwd: text("/cwd"),
            }),
            "message" => match text("/message/role")?.as_str() {
                "user" => blocks_text(value.pointer("/message/content"), &["text"])
                    .and_then(|spoken| said("user", spoken, at("/timestamp"))),
                "assistant" => blocks_text(value.pointer("/message/content"), &["text"])
                    .and_then(|spoken| said("assistant", spoken, at("/timestamp"))),
                _ => None,
            },
            _ => None,
        },
        _ => None,
    }
}

/// The text blocks of a list of content blocks, joined by blank lines;
/// `None` when it holds none of them.
fn blocks_text(blocks: Option<&Value>, kinds: &[&str]) -> Option<String> {
    let parts: Vec<&str> = blocks?
        .as_array()?
        .iter()
        .filter(|block| {
            block
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|kind| kinds.contains(&kind))
        })
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .filter(|text| !text.trim().is_empty())
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n\n"))
}

/// Whether a user line of Claude's is something Claude itself put there: a
/// slash command's run, what it printed, or a task's notification.
fn claude_injected(text: &str) -> bool {
    let start = text.trim_start();
    [
        "<command-name>",
        "<command-message>",
        "<command-args>",
        "<local-command-stdout>",
        "<local-command-stderr>",
        "<task-notification>",
    ]
    .iter()
    .any(|marker| start.starts_with(marker))
}

/// What a Claude message says: its text, or the text blocks of its content.
fn claude_text(message: &Value) -> Option<String> {
    match message.pointer("/content")? {
        Value::String(text) => Some(text.clone()),
        Value::Array(_) => blocks_text(message.get("content"), &["text"]),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Describing a session
// ---------------------------------------------------------------------------

/// One log as the page lists it; `None` when the log says nothing of a session
/// (it is empty, or not one of this agent's).
fn describe(log: &Log) -> Option<LocalAgentSession> {
    let mut id = log.native_session_id.clone();
    let mut cwd: Option<String> = None;
    let mut title: Option<String> = None;
    let mut first_said: Option<String> = None;
    let mut last_said: Option<String> = None;
    let mut count: i64 = 0;
    let mut users = 0i64;
    let mut note = |line: Line| match line {
        Line::Session {
            id: found,
            cwd: found_cwd,
        } => {
            if id.is_none() {
                id = found;
            }
            if cwd.is_none() {
                cwd = found_cwd;
            }
        }
        Line::Title(found) => {
            if title.is_none() {
                title = Some(found);
            }
        }
        Line::Said(message) => {
            count += 1;
            if message.role == "user" {
                users += 1;
                if first_said.is_none() {
                    first_said = Some(message.text.clone());
                }
                last_said = Some(message.text);
            }
        }
    };
    // A small log is read whole — undone up to a bound, for a compressed one;
    // a big one only in its first part.
    let whole = log.size <= COUNT_UNDER_BYTES;
    let reached_end = read(
        log,
        if whole {
            COUNT_WHOLE_UNDONE_BYTES
        } else {
            HEAD_BYTES
        },
        &mut note,
    )
    .unwrap_or(false);
    // What was said last lies at the end; a log read whole has said it.
    if !(whole && reached_end) {
        let _ = read_tail(log, TAIL_BYTES, &mut |line| {
            if let Line::Said(message) = line
                && message.role == "user"
            {
                last_said = Some(message.text);
            }
        });
    }
    let id = id.filter(|id| !id.is_empty())?;
    // A session in which the user said nothing, as far as the whole log
    // tells, has nothing to take into a session.
    if whole && reached_end && users == 0 {
        return None;
    }
    Some(LocalAgentSession {
        native_session_id: id,
        title: title
            .or(first_said)
            .map(|text| cut(&text, TITLE_CHARS))
            .unwrap_or_else(|| "(untitled)".to_string()),
        last_user_message: last_said.map(|text| cut(&text, LAST_MESSAGE_CHARS)),
        cwd,
        file: log.file.to_string_lossy().into_owned(),
        modified_at: log.modified_at,
        // Counted only when the whole log was read: a number of its first
        // part would be a wrong one.
        message_count: (whole && reached_end).then_some(count),
    })
}

/// The first line of a text, cut to `max` characters.
fn cut(text: &str, max: usize) -> String {
    let line = text
        .trim()
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim();
    if line.chars().count() <= max {
        line.to_string()
    } else {
        line.chars().take(max).chain(['…']).collect()
    }
}

/// Whether two paths name the same directory: equal but for a trailing slash,
/// and letter case on a machine that has none of it.
fn same_directory(a: &str, b: &str) -> bool {
    let (a, b) = (trim_slash(a), trim_slash(b));
    a == b || (cfg!(any(target_os = "macos", target_os = "windows")) && a.eq_ignore_ascii_case(b))
}

fn trim_slash(path: &str) -> &str {
    path.trim().trim_end_matches('/')
}

/// An id as a path may hold it: letters, digits, `-`, `_` and `.`, and not a
/// dot to start.
fn check_id(id: &str) -> Result<&str, RpcError> {
    let id = id.trim();
    if id.is_empty()
        || id.len() > 200
        || id.starts_with('.')
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(RpcError::new(
            "invalid_params",
            "nativeSessionId must be the agent's own id of the session",
        ));
    }
    Ok(id)
}

/// A timestamp as the agents write it (ISO 8601, `2026-12-27T13:09:16.536Z`
/// or with an offset) in milliseconds since the epoch; `None` when it is not
/// one.
fn iso_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() < 19
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' '
    {
        return None;
    }
    let number = |from: usize, to: usize| -> Option<i64> { text.get(from..to)?.parse().ok() };
    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
    let rest = &text[19..];
    let mut offset = 0i64;
    let mut millis = 0i64;
    let zone_at = rest.find(['Z', 'z', '+', '-']).unwrap_or(rest.len());
    if let Some(fraction) = rest[..zone_at].strip_prefix('.') {
        let digits: String = fraction
            .chars()
            .filter(char::is_ascii_digit)
            .take(3)
            .collect();
        let scale = 10i64.pow(3 - digits.len() as u32);
        millis = digits.parse::<i64>().ok()? * scale;
    }
    if let Some(zone) = rest[zone_at..].strip_prefix(['+', '-']) {
        let negative = rest[zone_at..].starts_with('-');
        let (hours, minutes) = match zone.split_once(':') {
            Some((hours, minutes)) => (
                hours.parse::<i64>().ok()?,
                minutes.trim_end_matches('Z').parse::<i64>().ok()?,
            ),
            None if zone.len() >= 2 => (zone[..2].parse().ok()?, 0),
            None => (0, 0),
        };
        offset = (hours * 60 + minutes) * 60 * if negative { -1 } else { 1 };
    }
    let days = days_from_civil(year, month, day);
    Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + millis - offset * 1000)
}

/// Days from 1970-01-01 to a civil date (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let yoe = year - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(text: &str) -> Value {
        serde_json::from_str(text).unwrap()
    }

    #[test]
    fn iso_timestamps_are_milliseconds() {
        assert_eq!(iso_ms("2026-12-27T13:09:16.536Z"), Some(1_798_376_956_536));
        assert_eq!(
            iso_ms("2026-12-27T21:09:16.536+08:00"),
            Some(1_798_376_956_536)
        );
        assert_eq!(
            iso_ms("2026-12-27T08:09:16.5-05:00"),
            Some(1_798_376_956_500)
        );
        assert_eq!(iso_ms("2026-12-27T13:09:16"), Some(1_798_376_956_000));
        assert_eq!(iso_ms("yesterday"), None);
    }

    #[test]
    fn claude_lines() {
        let Line::Said(message) = parse(
            "claude",
            &line(r#"{"type":"user","timestamp":"2026-12-27T13:09:16.536Z","message":{"role":"user","content":"hi there"}}"#),
        ).unwrap() else {
            panic!("not a message")
        };
        assert_eq!(
            (message.role.as_str(), message.text.as_str()),
            ("user", "hi there")
        );
        assert_eq!(message.at, 1_798_376_956_536);
        // A tool result is not something the user said, and a sidechain is not shown.
        assert!(parse("claude", &line(r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"ok"}]}}"#)).is_none());
        assert!(parse("claude", &line(r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"hidden"}]}}"#)).is_none());
        assert!(parse("claude", &line(r#"{"type":"user","message":{"role":"user","content":"<command-name>/clear</command-name>"}}"#)).is_none());
        assert!(parse("claude", &line(r#"{"type":"user","message":{"role":"user","content":"<task-notification><task-id>t1</task-id></task-notification>"}}"#)).is_none());
        let Line::Title(title) = parse(
            "claude",
            &line(r#"{"type":"ai-title","aiTitle":"Fix login"}"#),
        )
        .unwrap() else {
            panic!("not a title")
        };
        assert_eq!(title, "Fix login");
    }

    #[test]
    fn dsh_lines() {
        let Line::Said(message) = parse(
            "dsh",
            &line(r#"{"type":"user/message","time":1798371793198,"data":{"role":"user","source":{"kind":"user"},"content":[{"type":"text","text":"帮我修一下"}]}}"#),
        ).unwrap() else {
            panic!("not a message")
        };
        assert_eq!(
            (message.role.as_str(), message.text.as_str(), message.at),
            ("user", "帮我修一下", 1_798_371_793_198)
        );
        // What the runtime spliced in is not the user's word.
        assert!(parse("dsh", &line(r#"{"type":"user/message","time":1,"data":{"role":"user","source":{"kind":"runtime-context"},"content":[{"type":"text","text":"ctx"}]}}"#)).is_none());
        let Line::Said(message) = parse(
            "dsh",
            &line(r#"{"type":"assistant/message","time":1798371797674,"data":{"message":{"role":"assistant","content":[{"type":"reasoning","text":"thinking"},{"type":"text","text":"done"}]}}}"#),
        ).unwrap() else {
            panic!("not a message")
        };
        assert_eq!(
            (message.role.as_str(), message.text.as_str()),
            ("assistant", "done")
        );
    }

    #[test]
    fn codex_and_pi_lines() {
        let Line::Said(message) = parse("codex", &line(r#"{"type":"event_msg","timestamp":"2026-12-27T13:09:16.000Z","payload":{"type":"user_message","message":"run tests"}}"#)).unwrap() else {
            panic!("not a message")
        };
        assert_eq!(
            (message.role.as_str(), message.text.as_str()),
            ("user", "run tests")
        );
        let Line::Session { id, cwd } = parse(
            "codex",
            &line(r#"{"type":"session_meta","payload":{"id":"019cb8bb-74a5","cwd":"/work"}}"#),
        )
        .unwrap() else {
            panic!("not a session")
        };
        assert_eq!(
            (id.as_deref(), cwd.as_deref()),
            (Some("019cb8bb-74a5"), Some("/work"))
        );
        let Line::Said(message) = parse("pi", &line(r#"{"type":"message","timestamp":"2026-12-27T13:09:16.000Z","message":{"role":"assistant","content":[{"type":"thinking","text":"…"},{"type":"text","text":"ok"}]}}"#)).unwrap() else {
            panic!("not a message")
        };
        assert_eq!(
            (message.role.as_str(), message.text.as_str()),
            ("assistant", "ok")
        );
    }

    #[test]
    fn claude_says_where_the_session_worked_on_its_message_lines() {
        let mut seen = Vec::new();
        let text = "{\"type\":\"user\",\"cwd\":\"/work\",\"timestamp\":\"2026-12-27T13:09:16.000Z\",\"message\":{\"role\":\"user\",\"content\":\"hi there\"}}\n";
        assert!(
            scan(text.as_bytes(), u64::MAX, "claude", &mut |line| seen
                .push(line))
            .unwrap()
        );
        let Line::Session {
            cwd: Some(cwd),
            id: None,
        } = &seen[0]
        else {
            panic!("first the session's directory")
        };
        assert_eq!(cwd, "/work");
        assert!(matches!(&seen[1], Line::Said(message) if message.text == "hi there"));
    }

    #[test]
    fn a_logs_first_line_tells_pi_from_claude() {
        let mut seen = Vec::new();
        let text = "{\"type\":\"session\",\"id\":\"s1\",\"cwd\":\"/w\"}\n{\"type\":\"message\",\"timestamp\":\"2026-12-27T13:09:16.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"hi\"}]}}\n";
        assert!(
            scan(text.as_bytes(), u64::MAX, "claude", &mut |line| seen
                .push(line))
            .unwrap()
        );
        assert_eq!(seen.len(), 2);
        let Line::Session { id: Some(id), .. } = &seen[0] else {
            panic!("first line is the session")
        };
        assert_eq!(id, "s1");
    }

    #[test]
    fn an_id_cannot_leave_its_directory() {
        assert!(check_id("../../etc/passwd").is_err());
        assert!(check_id(".hidden").is_err());
        assert!(check_id("a/b").is_err());
        assert_eq!(
            check_id(" 277bee78-f952-4847-8b30-eac0f2d9a9b8 ").unwrap(),
            "277bee78-f952-4847-8b30-eac0f2d9a9b8"
        );
    }
}
