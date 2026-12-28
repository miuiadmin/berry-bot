//! The attachments of a prompt as the agent gets them: fetched from the hub
//! with the grant each came with, written under the runner's state directory
//! for the turn, named to the agent, and gone when the turn is done.
//!
//! An agent that reads files is told of them the way it reads anything else
//! — `@path`, before the text. Images an ACP agent takes as content blocks
//! travel that way instead, and are not named twice.

use std::path::{Path, PathBuf};

use berry_protocol::AttachmentRef;

/// What one attachment is on this machine, for the turn.
#[derive(Debug, Clone)]
pub struct PromptAttachment {
    pub path: PathBuf,
    pub mime: String,
    pub filename: String,
}

/// The largest attachment fetched when the hub did not say its size.
const MAX_ATTACHMENT_BYTES: usize = 64 * 1024 * 1024;
/// How long one fetch may take.
const FETCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// The image kinds an ACP agent takes as a content block.
pub fn is_inline_image(mime: &str) -> bool {
    matches!(
        mime.trim().to_ascii_lowercase().as_str(),
        "image/png" | "image/jpeg" | "image/jpg" | "image/webp" | "image/gif"
    )
}

/// `@path` for each attachment — with the inline images left out when the
/// agent is given them another way.
pub fn references(attachments: &[PromptAttachment], skip_inline_images: bool) -> String {
    attachments
        .iter()
        .filter(|attachment| !(skip_inline_images && is_inline_image(&attachment.mime)))
        .map(|attachment| format!("@{}", attachment.path.display()))
        .collect::<Vec<_>>()
        .join(" ")
}

/// The directories the attachments are in, each once, in order — the ones an
/// agent that keeps to its working directory is given as well for the turn.
pub fn directories(attachments: &[PromptAttachment]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for attachment in attachments {
        if let Some(dir) = attachment.path.parent()
            && !out.iter().any(|seen| seen == dir)
        {
            out.push(dir.to_path_buf());
        }
    }
    out
}

/// The prompt with its attachments named before its text.
pub fn prompt_with_references(
    prompt: &str,
    attachments: &[PromptAttachment],
    skip_inline_images: bool,
) -> String {
    let references = references(attachments, skip_inline_images);
    if references.is_empty() {
        return prompt.to_string();
    }
    if prompt.trim().is_empty() {
        references
    } else {
        format!("{references}\n\n{prompt}")
    }
}

/// A name that cannot leave the directory it is put in.
fn safe_component(raw: &str) -> String {
    let kept: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if kept.is_empty() {
        "_".to_string()
    } else {
        kept.chars().take(80).collect()
    }
}

/// Where a turn's attachments live.
fn turn_dir(state_dir: Option<&Path>, session_id: &str, turn_id: &str) -> Option<PathBuf> {
    let state = state_dir?;
    Some(
        state
            .join("uploads")
            .join(safe_component(session_id))
            .join(safe_component(turn_id)),
    )
}

/// The hub as an http(s) origin: the runner speaks to it over `ws(s)://`.
pub(crate) fn hub_origin(hub_url: &str) -> Option<String> {
    let (scheme, rest) = hub_url.split_once("://")?;
    let scheme = match scheme {
        "wss" => "https",
        "ws" => "http",
        other => other,
    };
    let host = rest.split(['/', '?', '#']).next()?.trim();
    (!host.is_empty()).then(|| format!("{scheme}://{host}"))
}

/// Fetch the attachments of a prompt. One that cannot be had is left out and
/// named in the second half of the answer, for the session to be told.
pub async fn fetch(
    hub_url: &str,
    state_dir: Option<&Path>,
    session_id: &str,
    turn_id: &str,
    attachments: &[AttachmentRef],
) -> (Vec<PromptAttachment>, Vec<String>) {
    let mut had = Vec::new();
    let mut missed = Vec::new();
    if attachments.is_empty() {
        return (had, missed);
    }
    let Some(origin) = hub_origin(hub_url) else {
        return (
            had,
            vec!["attachments could not be fetched: the hub has no http origin".to_string()],
        );
    };
    let Some(dir) = turn_dir(state_dir, session_id, turn_id) else {
        return (
            had,
            vec!["attachments could not be kept: this runner has no state directory".to_string()],
        );
    };
    if let Err(err) = tokio::fs::create_dir_all(&dir).await {
        return (had, vec![format!("attachments could not be kept: {err}")]);
    }
    let client = crate::relay_calls::http().clone();
    for (index, attachment) in attachments.iter().enumerate() {
        let name = attachment
            .filename
            .as_deref()
            .map(Path::new)
            .and_then(Path::file_name)
            .map(|name| name.to_string_lossy().to_string())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "attachment".to_string());
        let missed_one = |why: String| format!("{}: {why}", name);
        let Some(token) = attachment
            .download_token
            .as_deref()
            .filter(|t| !t.is_empty())
        else {
            missed.push(missed_one("the hub sent no grant to fetch it".into()));
            continue;
        };
        let url = format!(
            "{origin}/api/v1/files/{}/content",
            urlencode(&attachment.file_id)
        );
        let fetched = match tokio::time::timeout(
            FETCH_TIMEOUT,
            client
                .get(&url)
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
                .send(),
        )
        .await
        {
            Ok(Ok(response)) => response,
            Ok(Err(err)) => {
                missed.push(missed_one(format!("could not be fetched: {}", short(&err))));
                continue;
            }
            Err(_) => {
                missed.push(missed_one("could not be fetched in time".into()));
                continue;
            }
        };
        if !fetched.status().is_success() {
            missed.push(missed_one(format!(
                "could not be fetched (HTTP {})",
                fetched.status().as_u16()
            )));
            continue;
        }
        let cap = attachment
            .size
            .filter(|size| *size > 0)
            .map(|size| size as usize + 1)
            .unwrap_or(MAX_ATTACHMENT_BYTES);
        if fetched.content_length().is_some_and(|len| len > cap as u64) {
            missed.push(missed_one("is larger than the hub said it is".into()));
            continue;
        }
        let bytes = match fetched.bytes().await {
            Ok(bytes) => bytes,
            Err(err) => {
                missed.push(missed_one(format!("could not be read: {}", short(&err))));
                continue;
            }
        };
        if bytes.len() > cap {
            missed.push(missed_one("is larger than the hub said it is".into()));
            continue;
        }
        let path = dir.join(format!("{index:02}-{}", safe_component(&name)));
        if let Err(err) = tokio::fs::write(&path, &bytes).await {
            missed.push(missed_one(format!("could not be kept: {err}")));
            continue;
        }
        tracing::info!(
            session_id,
            turn_id,
            file_id = %attachment.file_id,
            bytes = bytes.len(),
            "attachment fetched for the turn"
        );
        had.push(PromptAttachment {
            path,
            mime: attachment.mime.clone().unwrap_or_default(),
            filename: name,
        });
    }
    (had, missed)
}

/// Remove a turn's attachments; the agent has nothing to read any more.
pub fn remove_turn(state_dir: Option<&Path>, session_id: &str, turn_id: &str) {
    if let Some(dir) = turn_dir(state_dir, session_id, turn_id) {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// At startup: what a process before this one kept for its turns is no one's.
pub fn remove_all(state_dir: Option<&Path>) {
    if let Some(state) = state_dir {
        let _ = std::fs::remove_dir_all(state.join("uploads"));
    }
}

/// The characters a path segment may not carry.
fn urlencode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// An error's first line, without its source chain.
fn short(err: &reqwest::Error) -> String {
    err.to_string()
        .lines()
        .next()
        .unwrap_or("the hub could not be reached")
        .to_string()
}
