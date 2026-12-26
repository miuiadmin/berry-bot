//! H-13 local usage query: aggregate token usage from local agent transcripts
//! (Claude `~/.claude/projects/**/*.jsonl`, Codex `~/.codex/sessions/**/*.jsonl`,
//! Pi `~/.pi/agent/sessions/**/*.jsonl`).
//!
//! The legacy TS `usageQuery` service executed a templated HTTP query against
//! an agent's usage endpoint with account credentials; that external API is not
//! available to the Rust runner. This module provides the local-log aggregator
//! subset: pure functions over a set of root directories, tolerant of unknown
//! lines, with deterministic JSON output (`berry-runner usage --json`).
//!
//! Token semantics per agent (as reported by each transcript):
//! - Claude: `input_tokens` + `output_tokens` + `cache_creation_input_tokens`
//!   (`cacheWrite`) + `cache_read_input_tokens` (`cacheRead`) per assistant
//!   message that carries `message.usage` (deduped by `message.id` + `requestId`).
//! - Codex: `event_msg` `token_count` cumulative `total_token_usage` deltas
//!   (or `last_token_usage` when present); `cached_input_tokens` is `cacheRead`
//!   (a subset of input, so `totalTokens = input + output` for Codex);
//!   `reasoning_output_tokens` is `reasoningTokens`; model from the latest
//!   `turn_context` (`"unknown"` if none).
//! - Pi: assistant message `usage` (`input`, `output`, `cacheRead`,
//!   `cacheWrite`, optional `totalTokens`), deduped by `message.id` when
//!   available (`totalTokens = input + output + cacheRead + cacheWrite` when
//!   not reported).
//!
//! Lines without a timestamp fall back to the file's modified time when a
//! `--since` cutoff is set; when no cutoff is set every entry counts.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

use crate::state::now_ms;

/// Accumulated token counters for one request/message or an aggregate.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    pub requests: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub reasoning_tokens: u64,
    pub total_tokens: u64,
}

impl UsageBucket {
    pub fn add(&mut self, other: &UsageBucket) {
        self.requests += other.requests;
        self.input_tokens += other.input_tokens;
        self.output_tokens += other.output_tokens;
        self.cache_read_tokens += other.cache_read_tokens;
        self.cache_write_tokens += other.cache_write_tokens;
        self.reasoning_tokens += other.reasoning_tokens;
        self.total_tokens += other.total_tokens;
    }

    pub fn is_empty(&self) -> bool {
        self.requests == 0
    }
}

/// One transcript usage record before aggregation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageEntry {
    pub agent: String,
    pub model: String,
    pub project: String,
    pub timestamp_ms: Option<i64>,
    pub bucket: UsageBucket,
}

/// One grouped line in the report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageGroup {
    pub key: String,
    #[serde(flatten)]
    pub bucket: UsageBucket,
}

/// Per-root scan status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRootStatus {
    pub agent: String,
    pub path: String,
    pub exists: bool,
    pub files: u64,
    pub entries: u64,
}

/// Aggregated usage report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    pub since_ms: Option<i64>,
    pub generated_at: i64,
    pub roots: Vec<UsageRootStatus>,
    pub totals: UsageBucket,
    pub by_model: Vec<UsageGroup>,
    pub by_agent: Vec<UsageGroup>,
    pub by_project: Vec<UsageGroup>,
}

/// Query options: `(agent, root)` pairs plus optional cutoff/agent filter.
#[derive(Debug, Clone, Default)]
pub struct UsageQueryOptions {
    pub roots: Vec<(String, PathBuf)>,
    pub since_ms: Option<i64>,
    /// Empty = all agents.
    pub agents: Vec<String>,
}

/// Default local transcript roots under `$HOME`:
/// `(claude, ~/.claude/projects)`, `(codex, ~/.codex/sessions)`,
/// `(pi, ~/.pi/agent/sessions)`.
pub fn default_roots() -> Vec<(String, PathBuf)> {
    let Some(home) = std::env::var("HOME").ok().filter(|h| !h.trim().is_empty()) else {
        return Vec::new();
    };
    let home = PathBuf::from(home);
    vec![
        ("claude".to_string(), home.join(".claude/projects")),
        ("codex".to_string(), home.join(".codex/sessions")),
        ("pi".to_string(), home.join(".pi/agent/sessions")),
    ]
}

/// Parse a `--since` argument: `<n>s|m|h|d` (relative to `now_ms`), a date
/// `YYYY-MM-DD` (midnight UTC), an ISO-8601 timestamp, or epoch milliseconds
/// (`>= 1e11`).
pub fn parse_since(raw: &str, now_ms: i64) -> Result<Option<i64>, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    let lower = raw.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let last = *bytes.last().unwrap() as char;
    if matches!(last, 's' | 'm' | 'h' | 'd')
        && bytes[..bytes.len() - 1].iter().all(|b| b.is_ascii_digit())
    {
        let n: i64 = lower[..lower.len() - 1]
            .parse()
            .map_err(|_| format!("invalid --since duration `{raw}`"))?;
        let unit_ms = match last {
            's' => 1_000,
            'm' => 60_000,
            'h' => 3_600_000,
            'd' => 86_400_000,
            _ => unreachable!(),
        };
        return Ok(Some(now_ms.saturating_sub(n.saturating_mul(unit_ms))));
    }
    if lower.chars().all(|c| c.is_ascii_digit()) {
        let value: i64 = lower
            .parse()
            .map_err(|_| format!("invalid --since epoch `{raw}`"))?;
        // Heuristic: >= 1e11 is epoch milliseconds, otherwise seconds.
        return Ok(Some(if value >= 100_000_000_000 {
            value
        } else {
            value.saturating_mul(1_000)
        }));
    }
    parse_iso8601_ms(&lower).map(Some).ok_or_else(|| {
        format!("invalid --since value `{raw}` (expected 24h/7d, YYYY-MM-DD, ISO-8601 or epoch ms)")
    })
}

/// Parse an ISO-8601 timestamp (`YYYY-MM-DD[THH:MM[:SS[.fff]]][Z|±HH:MM]`)
/// into epoch milliseconds. Date-only values are midnight UTC.
pub fn parse_iso8601_ms(raw: &str) -> Option<i64> {
    let raw = raw.trim();
    if raw.len() < 10 {
        return None;
    }
    let year: i64 = raw.get(0..4)?.parse().ok()?;
    let month: i64 = raw.get(5..7)?.parse().ok()?;
    let day: i64 = raw.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut hour = 0i64;
    let mut minute = 0i64;
    let mut second = 0i64;
    let mut millis = 0i64;
    let mut tz_offset_minutes = 0i64;
    let rest = &raw[10..];
    if let Some(time_part) = rest
        .strip_prefix('T')
        .or_else(|| rest.strip_prefix('t'))
        .or_else(|| rest.strip_prefix(' '))
    {
        let (time, zone) = split_timezone(time_part);
        let mut parts = time.split(':');
        hour = parts.next()?.parse().ok()?;
        minute = parts.next().unwrap_or("0").parse().ok()?;
        let sec_part = parts.next().unwrap_or("0");
        let (sec_str, frac_str) = match sec_part.split_once('.') {
            Some((a, b)) => (a, b),
            None => (sec_part, ""),
        };
        second = sec_str.parse().ok()?;
        if !frac_str.is_empty() {
            let digits: String = frac_str.chars().take(3).collect();
            let padded = format!("{digits:0<3}");
            millis = padded.parse().ok()?;
        }
        if !zone.is_empty() && zone != "Z" && zone != "z" {
            let sign = if zone.starts_with('+') {
                1
            } else if zone.starts_with('-') {
                -1
            } else {
                return None;
            };
            let body = &zone[1..];
            let (zh, zm) = match body.split_once(':') {
                Some((h, m)) => (h.parse::<i64>().ok()?, m.parse::<i64>().ok()?),
                None if body.len() == 4 => (
                    body[0..2].parse::<i64>().ok()?,
                    body[2..4].parse::<i64>().ok()?,
                ),
                None => (body.parse::<i64>().ok()?, 0),
            };
            tz_offset_minutes = sign * (zh * 60 + zm);
        }
    }
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3_600 + minute * 60 + second - tz_offset_minutes * 60;
    Some(secs * 1_000 + millis)
}

fn split_timezone(time_part: &str) -> (&str, &str) {
    if let Some(idx) = time_part.find(['Z', 'z']) {
        return (&time_part[..idx], &time_part[idx..]);
    }
    // Look for +HH:MM / -HH:MM after the time.
    if let Some(idx) = time_part.rfind(['+', '-']) {
        return (&time_part[..idx], &time_part[idx..]);
    }
    (time_part, "")
}

/// Howard Hinnant's `days_from_civil` (proleptic Gregorian, days since 1970-01-01).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Scan all configured roots and build the report.
pub fn collect_usage(options: &UsageQueryOptions) -> UsageReport {
    let mut roots_status = Vec::new();
    let mut totals = UsageBucket::default();
    let mut by_model: BTreeMap<String, UsageBucket> = BTreeMap::new();
    let mut by_agent: BTreeMap<String, UsageBucket> = BTreeMap::new();
    let mut by_project: BTreeMap<String, UsageBucket> = BTreeMap::new();

    for (root_agent, root) in &options.roots {
        let mut files = 0u64;
        let mut entries_count = 0u64;
        let exists = root.is_dir();
        if exists {
            let mut paths = Vec::new();
            walk_jsonl(root, 0, &mut paths);
            paths.sort();
            for path in paths {
                files += 1;
                let agent = if root_agent == "auto" || root_agent.is_empty() {
                    detect_agent(&path, root)
                } else {
                    root_agent.clone()
                };
                if !options.agents.is_empty() && !options.agents.iter().any(|a| a == &agent) {
                    continue;
                }
                let entries = parse_file(&path, root, &agent);
                for entry in entries {
                    if !passes_since(entry.timestamp_ms, options.since_ms) {
                        continue;
                    }
                    entries_count += 1;
                    totals.add(&entry.bucket);
                    by_agent
                        .entry(entry.agent.clone())
                        .or_default()
                        .add(&entry.bucket);
                    by_model
                        .entry(entry.model.clone())
                        .or_default()
                        .add(&entry.bucket);
                    by_project
                        .entry(entry.project.clone())
                        .or_default()
                        .add(&entry.bucket);
                }
            }
        }
        roots_status.push(UsageRootStatus {
            agent: root_agent.clone(),
            path: root.display().to_string(),
            exists,
            files,
            entries: entries_count,
        });
    }

    UsageReport {
        since_ms: options.since_ms,
        generated_at: now_ms(),
        roots: roots_status,
        totals,
        by_model: into_groups(by_model),
        by_agent: into_groups(by_agent),
        by_project: into_groups(by_project),
    }
}

fn into_groups(map: BTreeMap<String, UsageBucket>) -> Vec<UsageGroup> {
    map.into_iter()
        .map(|(key, bucket)| UsageGroup { key, bucket })
        .collect()
}

fn walk_jsonl(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 10 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            walk_jsonl(&path, depth + 1, out);
        } else if file_type.is_file() && path.extension().and_then(|e| e.to_str()) == Some("jsonl")
        {
            out.push(path);
        }
    }
}

/// Heuristic agent detection for `--root` directories labelled `auto`.
fn detect_agent(path: &Path, root: &Path) -> String {
    let hay = format!("{} {}", path.display(), root.display()).to_ascii_lowercase();
    if hay.contains(".claude") || hay.contains("/claude") || hay.contains("claude") {
        "claude".to_string()
    } else if hay.contains(".codex") || hay.contains("codex") {
        "codex".to_string()
    } else if hay.contains(".pi") || hay.contains("/pi") || hay.contains("pi-") {
        "pi".to_string()
    } else {
        "unknown".to_string()
    }
}

fn project_for(path: &Path, root: &Path) -> String {
    let relative = path.strip_prefix(root).unwrap_or(path);
    let comps: Vec<String> = relative
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect();
    if comps.len() >= 2 {
        comps[0].clone()
    } else if let Some(parent) = path.parent() {
        parent
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default()
    } else {
        String::new()
    }
}

fn file_mtime_ms(path: &Path) -> Option<i64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    modified
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

/// Parse one transcript file into usage entries (tolerates unknown lines).
pub fn parse_file(path: &Path, root: &Path, agent: &str) -> Vec<UsageEntry> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let project = project_for(path, root);
    let mtime = file_mtime_ms(path);
    let mut entries = Vec::new();
    match agent {
        "claude" => parse_claude_transcript(&raw, &project, mtime, &mut entries),
        "codex" => parse_codex_transcript(&raw, &project, mtime, &mut entries),
        "pi" => parse_pi_transcript(&raw, &project, mtime, &mut entries),
        _ => {}
    }
    entries
}

fn json_u64(value: Option<&serde_json::Value>) -> u64 {
    match value {
        Some(serde_json::Value::Number(n)) => n
            .as_u64()
            .or_else(|| n.as_f64().map(|f| f.max(0.0) as u64))
            .unwrap_or(0),
        Some(serde_json::Value::String(s)) => s.trim().parse::<u64>().unwrap_or(0),
        _ => 0,
    }
}

fn timestamp_from_value(value: Option<&serde_json::Value>, fallback: Option<i64>) -> Option<i64> {
    match value {
        Some(serde_json::Value::String(s)) => parse_iso8601_ms(s).or(fallback),
        Some(serde_json::Value::Number(n)) => {
            let v = n.as_i64().unwrap_or(0);
            Some(if v >= 100_000_000_000 { v } else { v * 1_000 })
        }
        _ => fallback,
    }
}

fn passes_since(ts: Option<i64>, since_ms: Option<i64>) -> bool {
    match (ts, since_ms) {
        (_, None) => true,
        (Some(ts), Some(since)) => ts >= since,
        // No timestamp available at all and no fallback mtime: cannot prove it
        // is recent, so exclude it from a bounded window.
        (None, Some(_)) => false,
    }
}

fn parse_claude_transcript(
    raw: &str,
    project: &str,
    mtime: Option<i64>,
    out: &mut Vec<UsageEntry>,
) {
    let mut seen: HashSet<String> = HashSet::new();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if value.get("type").and_then(|v| v.as_str()) != Some("assistant") {
            continue;
        }
        let Some(message) = value.get("message") else {
            continue;
        };
        let Some(usage) = message.get("usage") else {
            continue;
        };
        if !usage.is_object() {
            continue;
        }
        let model = message
            .get("model")
            .or_else(|| value.get("model"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("unknown")
            .to_string();
        let dedupe = match (
            message.get("id").and_then(|v| v.as_str()),
            value.get("requestId").and_then(|v| v.as_str()),
        ) {
            (Some(id), Some(req)) => Some(format!("{id}:{req}")),
            (Some(id), None) => Some(id.to_string()),
            (None, Some(req)) => Some(format!(":{req}")),
            (None, None) => None,
        };
        if let Some(key) = dedupe
            && !seen.insert(key)
        {
            continue;
        }
        let ts = timestamp_from_value(value.get("timestamp"), mtime);
        let input = json_u64(usage.get("input_tokens"));
        let output = json_u64(usage.get("output_tokens"));
        let cache_read = json_u64(usage.get("cache_read_input_tokens"));
        let cache_write = json_u64(usage.get("cache_creation_input_tokens"));
        let bucket = UsageBucket {
            requests: 1,
            input_tokens: input,
            output_tokens: output,
            cache_read_tokens: cache_read,
            cache_write_tokens: cache_write,
            reasoning_tokens: 0,
            total_tokens: input + output + cache_read + cache_write,
        };
        out.push(UsageEntry {
            agent: "claude".into(),
            model,
            project: project.to_string(),
            timestamp_ms: ts,
            bucket,
        });
    }
}

fn parse_codex_transcript(raw: &str, project: &str, mtime: Option<i64>, out: &mut Vec<UsageEntry>) {
    let mut model = "unknown".to_string();
    let mut last_total: Option<(u64, u64, u64, u64)> = None;
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let kind = value.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let payload = value
            .get("payload")
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        if kind == "turn_context" {
            if let Some(m) = payload.get("model").and_then(|v| v.as_str())
                && !m.trim().is_empty()
            {
                model = m.to_string();
            }
            continue;
        }
        if kind != "event_msg"
            && payload.get("type").and_then(|v| v.as_str()) != Some("token_count")
        {
            continue;
        }
        if payload.get("type").and_then(|v| v.as_str()) != Some("token_count") {
            continue;
        }
        let Some(info) = payload.get("info") else {
            continue;
        };
        let ts = timestamp_from_value(value.get("timestamp"), mtime);
        if let Some(last) = info.get("last_token_usage").filter(|v| v.is_object()) {
            let input = json_u64(last.get("input_tokens"));
            let output = json_u64(last.get("output_tokens"));
            let cache_read = json_u64(last.get("cached_input_tokens"));
            let reasoning = json_u64(last.get("reasoning_output_tokens"));
            out.push(UsageEntry {
                agent: "codex".into(),
                model: model.clone(),
                project: project.to_string(),
                timestamp_ms: ts,
                bucket: UsageBucket {
                    requests: 1,
                    input_tokens: input,
                    output_tokens: output,
                    cache_read_tokens: cache_read,
                    cache_write_tokens: 0,
                    reasoning_tokens: reasoning,
                    total_tokens: input + output,
                },
            });
            continue;
        }
        let Some(total) = info.get("total_token_usage").filter(|v| v.is_object()) else {
            continue;
        };
        let cur = (
            json_u64(total.get("input_tokens")),
            json_u64(total.get("output_tokens")),
            json_u64(total.get("cached_input_tokens")),
            json_u64(total.get("reasoning_output_tokens")),
        );
        let prev = last_total.unwrap_or((0, 0, 0, 0));
        last_total = Some(cur);
        if cur == prev {
            continue;
        }
        let input = cur.0.saturating_sub(prev.0);
        let output = cur.1.saturating_sub(prev.1);
        let cache_read = cur.2.saturating_sub(prev.2);
        let reasoning = cur.3.saturating_sub(prev.3);
        if input == 0 && output == 0 && cache_read == 0 && reasoning == 0 {
            continue;
        }
        out.push(UsageEntry {
            agent: "codex".into(),
            model: model.clone(),
            project: project.to_string(),
            timestamp_ms: ts,
            bucket: UsageBucket {
                requests: 1,
                input_tokens: input,
                output_tokens: output,
                cache_read_tokens: cache_read,
                cache_write_tokens: 0,
                reasoning_tokens: reasoning,
                total_tokens: input + output,
            },
        });
    }
}

fn parse_pi_transcript(raw: &str, project: &str, mtime: Option<i64>, out: &mut Vec<UsageEntry>) {
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut saw_message_end = false;
    let mut last_signature: Option<String> = None;
    let mut pending_turn_end: Option<UsageEntry> = None;
    let flush_turn_end = |entry: Option<UsageEntry>, out: &mut Vec<UsageEntry>| {
        if let Some(e) = entry {
            out.push(e);
        }
    };
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let kind = value.get("type").and_then(|v| v.as_str()).unwrap_or("");
        // Locate the assistant message object: either `{message:{...}}` or the
        // line itself.
        let message = value
            .get("message")
            .filter(|m| m.is_object())
            .unwrap_or(&value);
        let role = message.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let Some(usage) = message.get("usage").filter(|u| u.is_object()) else {
            continue;
        };
        if role != "assistant" && kind != "message_end" && kind != "turn_end" {
            continue;
        }
        if let Some(id) = message.get("id").and_then(|v| v.as_str()) {
            // Only dedupe when the id is stable across message_end/turn_end.
            if (kind == "message_end" || kind == "turn_end" || kind == "message")
                && !seen_ids.insert(id.to_string())
            {
                continue;
            }
        }
        let model = message
            .get("model")
            .or_else(|| value.get("model"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("unknown")
            .to_string();
        let input = json_u64(usage.get("input"));
        let output = json_u64(usage.get("output"));
        let cache_read = json_u64(usage.get("cacheRead").or_else(|| usage.get("cache_read")));
        let cache_write = json_u64(usage.get("cacheWrite").or_else(|| usage.get("cache_write")));
        let reported_total = json_u64(
            usage
                .get("totalTokens")
                .or_else(|| usage.get("total_tokens")),
        );
        let total = if reported_total > 0 {
            reported_total
        } else {
            input + output + cache_read + cache_write
        };
        let ts = timestamp_from_value(
            message.get("timestamp").or_else(|| value.get("timestamp")),
            mtime,
        );
        let entry = UsageEntry {
            agent: "pi".into(),
            model,
            project: project.to_string(),
            timestamp_ms: ts,
            bucket: UsageBucket {
                requests: 1,
                input_tokens: input,
                output_tokens: output,
                cache_read_tokens: cache_read,
                cache_write_tokens: cache_write,
                reasoning_tokens: 0,
                total_tokens: total,
            },
        };
        let signature = format!(
            "{}:{}:{}:{}:{}",
            entry.model, input, output, cache_read, cache_write
        );
        if kind == "turn_end" || kind == "message_end" {
            if kind == "message_end" || kind == "message" {
                saw_message_end = true;
                if last_signature.as_deref() == Some(&signature) {
                    continue;
                }
                last_signature = Some(signature);
                flush_turn_end(pending_turn_end.take(), out);
                out.push(entry);
            } else if !saw_message_end {
                // Pi may only emit `turn_end.message.usage`; emit it lazily so
                // a following message_end can de-dupe via the signature.
                if last_signature.as_deref() == Some(&signature) {
                    continue;
                }
                pending_turn_end = Some(entry);
            } else if last_signature.as_deref() != Some(&signature) {
                last_signature = Some(signature);
                out.push(entry);
            }
        } else {
            if last_signature.as_deref() == Some(&signature) {
                continue;
            }
            last_signature = Some(signature);
            out.push(entry);
        }
    }
    flush_turn_end(pending_turn_end, out);
}

/// Keep only entries at/after `since_ms` and aggregate (used by tests and by
/// callers that received entries from a custom parser).
pub fn filter_entries(entries: Vec<UsageEntry>, since_ms: Option<i64>) -> Vec<UsageEntry> {
    entries
        .into_iter()
        .filter(|e| passes_since(e.timestamp_ms, since_ms))
        .collect()
}

/// Render a report as a compact human-readable table.
pub fn render_table(report: &UsageReport) -> String {
    let mut out = String::new();
    let since = report
        .since_ms
        .map(|ms| ms.to_string())
        .unwrap_or_else(|| "all".to_string());
    out.push_str(&format!(
        "usage since={since} requests={} input={} output={} cacheRead={} cacheWrite={} total={}\n",
        report.totals.requests,
        report.totals.input_tokens,
        report.totals.output_tokens,
        report.totals.cache_read_tokens,
        report.totals.cache_write_tokens,
        report.totals.total_tokens,
    ));
    if !report.by_agent.is_empty() {
        out.push_str("by agent:\n");
        for g in &report.by_agent {
            out.push_str(&format!(
                "  {:<10} requests={:<5} input={:<10} output={:<10} cacheRead={:<10} cacheWrite={:<10} total={}\n",
                g.key,
                g.bucket.requests,
                g.bucket.input_tokens,
                g.bucket.output_tokens,
                g.bucket.cache_read_tokens,
                g.bucket.cache_write_tokens,
                g.bucket.total_tokens,
            ));
        }
    }
    if !report.by_model.is_empty() {
        out.push_str("by model:\n");
        for g in &report.by_model {
            out.push_str(&format!(
                "  {:<24} requests={:<5} total={}\n",
                g.key, g.bucket.requests, g.bucket.total_tokens
            ));
        }
    }
    if !report.by_project.is_empty() {
        out.push_str("by project:\n");
        for g in &report.by_project {
            out.push_str(&format!(
                "  {:<32} requests={:<5} total={}\n",
                g.key, g.bucket.requests, g.bucket.total_tokens
            ));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::SystemTime;

    static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "berry-runner-usage-{tag}-{}-{nanos:x}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_lines(path: &Path, lines: &[serde_json::Value]) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let mut body = String::new();
        body.push_str("{corrupt-line\n");
        for line in lines {
            body.push_str(&serde_json::to_string(line).unwrap());
            body.push('\n');
        }
        std::fs::write(path, body).unwrap();
    }

    #[test]
    fn parse_since_handles_durations_dates_and_iso() {
        let now = 1_700_000_000_000i64;
        assert_eq!(parse_since("", now).unwrap(), None);
        assert_eq!(parse_since("1h", now).unwrap(), Some(now - 3_600_000));
        assert_eq!(parse_since("7d", now).unwrap(), Some(now - 7 * 86_400_000));
        assert_eq!(parse_since("30m", now).unwrap(), Some(now - 1_800_000));
        assert_eq!(parse_since("45s", now).unwrap(), Some(now - 45_000));
        assert_eq!(
            parse_since("2023-11-14T22:13:20Z", now).unwrap(),
            Some(1_700_000_000_000)
        );
        assert_eq!(
            parse_since("2023-11-14", now).unwrap(),
            Some(1_699_920_000_000)
        );
        assert_eq!(
            parse_since("1700000000", now).unwrap(),
            Some(1_700_000_000_000)
        );
        assert_eq!(
            parse_since("1700000000000", now).unwrap(),
            Some(1_700_000_000_000)
        );
        assert!(parse_since("bogus", now).is_err());
        assert!(parse_since("5x", now).is_err());
        // Timezone offsets.
        assert_eq!(
            parse_iso8601_ms("2023-11-15T06:13:20+08:00"),
            Some(1_700_000_000_000)
        );
        assert_eq!(
            parse_iso8601_ms("2023-11-14T22:13:20.250Z"),
            Some(1_700_000_000_250)
        );
    }

    #[test]
    fn aggregates_claude_codex_and_pi_fixtures() {
        let dir = temp_dir("fixtures");
        let claude = dir.join("claude");
        let codex = dir.join("codex");
        let pi = dir.join("pi");

        // Claude: two assistant messages, one duplicate (same id/requestId),
        // plus a non-assistant line and corrupt line.
        write_lines(
            &claude.join("proj-a/session-1.jsonl"),
            &[
                json!({"type":"user","message":{"role":"user","content":"hi"}}),
                json!({"type":"assistant","requestId":"r1","timestamp":"2026-12-26T10:00:00Z",
                       "message":{"id":"m1","model":"claude-sonnet","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":20}}}),
                json!({"type":"assistant","requestId":"r1","timestamp":"2026-12-26T10:00:00Z",
                       "message":{"id":"m1","model":"claude-sonnet","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":20}}}),
                json!({"type":"assistant","requestId":"r2","timestamp":"2026-12-26T11:00:00Z",
                       "message":{"id":"m2","model":"claude-sonnet","usage":{"input_tokens":4,"output_tokens":6,"cache_read_input_tokens":10,"cache_creation_input_tokens":0}}}),
            ],
        );

        // Codex: cumulative token_count deltas + turn_context model.
        write_lines(
            &codex.join("2026/rollout-1.jsonl"),
            &[
                json!({"timestamp":"2026-12-26T10:00:00Z","type":"turn_context","payload":{"model":"gpt-5-codex"}}),
                json!({"timestamp":"2026-12-26T10:00:01Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":20,"reasoning_output_tokens":5}}}}),
                json!({"timestamp":"2026-12-26T10:00:02Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":150,"cached_input_tokens":60,"output_tokens":30,"reasoning_output_tokens":8}}}}),
            ],
        );

        // Pi: message_end + repeated turn_end (same message id) and a standalone turn_end.
        write_lines(
            &pi.join("session-pi.jsonl"),
            &[
                json!({"type":"message_end","message":{"id":"pm1","role":"assistant","model":"pi-model","usage":{"input":7,"output":3,"cacheRead":2,"cacheWrite":1,"totalTokens":13}}}),
                json!({"type":"turn_end","message":{"id":"pm1","role":"assistant","model":"pi-model","usage":{"input":7,"output":3,"cacheRead":2,"cacheWrite":1,"totalTokens":13}}}),
                json!({"type":"turn_end","message":{"role":"assistant","model":"pi-model","usage":{"input":5,"output":5,"cacheRead":0,"cacheWrite":0}}}),
            ],
        );

        let report = collect_usage(&UsageQueryOptions {
            roots: vec![
                ("claude".into(), claude),
                ("codex".into(), codex),
                ("pi".into(), pi),
            ],
            since_ms: None,
            agents: vec![],
        });
        assert_eq!(
            report.totals.requests, 6,
            "2 claude + 2 codex + 2 pi (repeated id deduped)"
        );
        assert_eq!(report.totals.input_tokens, 14 + 150 + 12);
        assert_eq!(report.totals.output_tokens, 11 + 30 + 8);
        assert_eq!(report.totals.cache_read_tokens, 110 + 60 + 2);
        assert_eq!(report.totals.cache_write_tokens, 21);
        assert_eq!(report.totals.reasoning_tokens, 8);
        assert_eq!(report.totals.total_tokens, 358);
        // by model
        let model = |name: &str| {
            report
                .by_model
                .iter()
                .find(|g| g.key == name)
                .unwrap_or_else(|| panic!("model {name} missing"))
                .bucket
                .clone()
        };
        assert_eq!(model("claude-sonnet").requests, 2);
        assert_eq!(model("claude-sonnet").total_tokens, 155);
        assert_eq!(model("gpt-5-codex").requests, 2);
        assert_eq!(model("gpt-5-codex").total_tokens, 180);
        assert_eq!(model("pi-model").requests, 2);
        assert_eq!(model("pi-model").total_tokens, 23);
        // by agent
        let agent = |name: &str| {
            report
                .by_agent
                .iter()
                .find(|g| g.key == name)
                .unwrap()
                .bucket
                .clone()
        };
        assert_eq!(agent("claude").requests, 2);
        assert_eq!(agent("codex").requests, 2);
        assert_eq!(agent("pi").requests, 2);
        // by project (first path component under each root)
        assert!(report.by_project.iter().any(|g| g.key == "proj-a"));
        assert!(report.by_project.iter().any(|g| g.key == "2026"));
        // Filtering by agent.
        let codex_only = collect_usage(&UsageQueryOptions {
            roots: vec![
                ("claude".into(), dir.join("claude")),
                ("codex".into(), dir.join("codex")),
            ],
            since_ms: None,
            agents: vec!["codex".into()],
        });
        assert_eq!(codex_only.totals.requests, 2);
        assert_eq!(codex_only.by_agent.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn since_filter_excludes_old_entries() {
        let dir = temp_dir("since");
        write_lines(
            &dir.join("s/a.jsonl"),
            &[
                json!({"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{"id":"old","model":"m","usage":{"input_tokens":1,"output_tokens":1}}}),
                json!({"type":"assistant","timestamp":"2026-12-26T12:00:00Z","message":{"id":"new","model":"m","usage":{"input_tokens":10,"output_tokens":20}}}),
            ],
        );
        let report = collect_usage(&UsageQueryOptions {
            roots: vec![("claude".into(), dir.join("s"))],
            since_ms: parse_since("2026-12-01", 0).unwrap(),
            agents: vec![],
        });
        assert_eq!(report.totals.requests, 1);
        assert_eq!(report.totals.input_tokens, 10);
        assert_eq!(report.totals.output_tokens, 20);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_root_reports_not_exists() {
        let report = collect_usage(&UsageQueryOptions {
            roots: vec![("claude".into(), PathBuf::from("/definitely/not/here"))],
            since_ms: None,
            agents: vec![],
        });
        assert_eq!(report.totals.requests, 0);
        assert_eq!(report.roots.len(), 1);
        assert!(!report.roots[0].exists);
    }

    #[test]
    fn report_json_uses_camel_case_and_table_renders() {
        let dir = temp_dir("json");
        write_lines(
            &dir.join("p/x.jsonl"),
            &[
                json!({"type":"assistant","timestamp":"2026-12-26T12:00:00Z","message":{"id":"1","model":"m","usage":{"input_tokens":3,"output_tokens":4}}}),
            ],
        );
        let report = collect_usage(&UsageQueryOptions {
            roots: vec![("claude".into(), dir.join("p"))],
            since_ms: None,
            agents: vec![],
        });
        let value = serde_json::to_value(&report).unwrap();
        assert!(value.get("byModel").is_some());
        assert!(value.get("by_model").is_none());
        assert_eq!(value["totals"]["totalTokens"], 7);
        let table = render_table(&report);
        assert!(table.contains("by model:"));
        assert!(table.contains("m"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn filter_entries_uses_timestamps_or_mtime() {
        let entries = vec![
            UsageEntry {
                agent: "claude".into(),
                model: "m".into(),
                project: "p".into(),
                timestamp_ms: Some(100),
                bucket: UsageBucket {
                    requests: 1,
                    total_tokens: 1,
                    ..Default::default()
                },
            },
            UsageEntry {
                agent: "claude".into(),
                model: "m".into(),
                project: "p".into(),
                timestamp_ms: Some(200),
                bucket: UsageBucket {
                    requests: 1,
                    total_tokens: 2,
                    ..Default::default()
                },
            },
        ];
        assert_eq!(filter_entries(entries.clone(), None).len(), 2);
        assert_eq!(filter_entries(entries.clone(), Some(150)).len(), 1);
        assert_eq!(filter_entries(entries, Some(500)).len(), 0);
    }
}
