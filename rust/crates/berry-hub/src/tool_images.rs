//! Images a tool returned — the screenshot an agent read, a picture a tool
//! made — kept as files of the session.
//!
//! A runner reports them as base64 inside a tool result. The hub keeps each
//! as a content-addressed file (its id made from the content, so the same
//! picture is one file however often it is read), and the event it forwards
//! and the transcript it reads name that file instead of carrying the bytes:
//! the old Web shows such an image by its file id. The log keeps the runner's
//! own event — the bytes with it — so the same is done, idempotently, for
//! whatever was logged before.

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use berry_protocol::ToolCallRecord;
use berry_protocol::event::{BerryEvent, BerryEventPayload};
use berry_store::NewFile;
use serde_json::{Value, json};

use crate::state::AppState;

/// The largest image kept (the old CLI's limit).
pub const MAX_IMAGE_BYTES: usize = 25 * 1024 * 1024;
/// How many kept images the hub remembers without asking the store.
const REMEMBERED_MAX: usize = 4096;

static REMEMBERED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

/// The file id of an image with this content: `file_img` and 40 hex of its
/// SHA-256.
pub fn file_id_of(sha256: &str) -> String {
    format!("file_img{}", &sha256[..40.min(sha256.len())])
}

/// Whether an event's tool output holds image blocks at all. Cheap, so the
/// event path does no more for every other event.
pub fn event_holds_images(event: &BerryEvent) -> bool {
    match &event.payload {
        BerryEventPayload::ToolCompleted { tool } | BerryEventPayload::ToolFailed { tool } => {
            output_holds_images(tool.output.as_ref())
        }
        _ => false,
    }
}

fn output_holds_images(output: Option<&Value>) -> bool {
    matches!(output, Some(Value::Array(blocks)) if blocks
        .iter()
        .any(|block| block.get("type").and_then(Value::as_str) == Some("image")))
}

/// The bytes and MIME type of an image block's source, or `None` when the
/// block is no image the hub keeps (already a file, not base64, too large).
fn image_bytes(block: &Value) -> Option<(Vec<u8>, Option<String>)> {
    let source = block.get("source")?;
    match source.get("type").and_then(Value::as_str) {
        Some("base64") => {
            let data = source.get("data")?.as_str()?;
            let bytes = BASE64.decode(data.trim()).ok()?;
            Some((
                bytes,
                source
                    .get("media_type")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            ))
        }
        Some("url") => {
            // A data URL: `data:image/png;base64,…`.
            let url = source.get("url")?.as_str()?;
            let rest = url.strip_prefix("data:")?;
            let (mime, data) = rest.split_once(",")?;
            let mime = mime.split(';').next().unwrap_or_default();
            Some((BASE64.decode(data.trim()).ok()?, Some(mime.to_string())))
        }
        _ => None,
    }
}

/// The image type from the bytes' own signature, for a source that names none.
fn sniff_mime(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0xff, 0xd8, 0xff, ..] => Some("image/jpeg"),
        [0x89, b'P', b'N', b'G', ..] => Some("image/png"),
        [b'G', b'I', b'F', b'8', ..] => Some("image/gif"),
        [b'B', b'M', ..] => Some("image/bmp"),
        [
            b'R',
            b'I',
            b'F',
            b'F',
            _,
            _,
            _,
            _,
            b'W',
            b'E',
            b'B',
            b'P',
            ..,
        ] => Some("image/webp"),
        _ => None,
    }
}

fn extension_of(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        "image/svg+xml" => "svg",
        "image/avif" => "avif",
        _ => "bin",
    }
}

fn is_remembered(sha256: &str) -> bool {
    remembered().contains(sha256)
}

fn remember(sha256: &str) {
    let mut set = remembered();
    if set.len() >= REMEMBERED_MAX {
        set.clear();
    }
    set.insert(sha256.to_string());
}

fn remembered() -> std::sync::MutexGuard<'static, HashSet<String>> {
    REMEMBERED
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Keep one image of a tool's result: the file is made if it does not exist,
/// and the block comes to name it. `None` leaves the block as it was.
async fn keep_block(
    state: &AppState,
    namespace: &str,
    session_id: &str,
    call_id: &str,
    tool_name: Option<&str>,
    block: &mut Value,
) -> bool {
    let Some((bytes, named_mime)) = image_bytes(block) else {
        return false;
    };
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        tracing::warn!(
            session_id = %session_id,
            size = bytes.len(),
            "a tool returned an image that is not kept (empty or over 25 MiB)"
        );
        return false;
    }
    let mime = match named_mime.as_deref().map(str::trim) {
        Some(named) if named.starts_with("image/") && named.len() <= 128 => named.to_string(),
        _ => match sniff_mime(&bytes) {
            Some(sniffed) => sniffed.to_string(),
            None => {
                tracing::debug!(
                    session_id = %session_id,
                    "a tool returned an image of a type the hub cannot name; not kept"
                );
                return false;
            }
        },
    };
    let sha256 = crate::blobs::sha256_hex(&bytes);
    let id = file_id_of(&sha256);
    // `Read-1a2b3c4d.png`: the tool that returned it, the start of its
    // content's hash, its type.
    let label: String = tool_name
        .unwrap_or("image")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(24)
        .collect();
    let file_name = format!(
        "{}-{}.{}",
        if label.is_empty() { "image" } else { &label },
        &sha256[..8],
        extension_of(&mime)
    );
    if !is_remembered(&sha256) {
        match state.store.get_file(&id).await {
            Ok(Some(_)) => {}
            Ok(None) => {
                if let Err(err) = state.blobs.put_bytes(&bytes).await {
                    tracing::warn!(error = %err, session_id = %session_id, "an image of a tool result could not be written");
                    return false;
                }
                let new = NewFile {
                    id: id.clone(),
                    namespace: namespace.to_string(),
                    user_id: None,
                    session_id: Some(session_id.to_string()),
                    filename: file_name.clone(),
                    mime: mime.clone(),
                    size: bytes.len() as i64,
                    sha256: sha256.clone(),
                    metadata: Some(json!({
                        "kind": "tool-image",
                        "callId": call_id,
                        "toolName": tool_name,
                    })),
                };
                match state.store.insert_file(new).await {
                    Ok(_) => {}
                    Err(err) => {
                        // Another session kept the same picture a moment ago.
                        tracing::debug!(error = %err, session_id = %session_id, "an image of a tool result was kept by another write");
                    }
                }
            }
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, "an image of a tool result could not be looked up");
                return false;
            }
        }
        remember(&sha256);
    }
    block["source"] = json!({ "type": "file", "file_id": id, "media_type": mime });
    block["image_id"] = json!(file_id_of(&sha256));
    block["file_name"] = json!(file_name);
    true
}

/// Keep the images of a tool record's output where they are not files yet,
/// and make each block name its file. How many were kept.
pub async fn keep_in_tool(
    state: &AppState,
    namespace: &str,
    session_id: &str,
    tool: &mut ToolCallRecord,
) -> usize {
    let Some(Value::Array(blocks)) = tool.output.as_mut() else {
        return 0;
    };
    if !blocks
        .iter()
        .any(|block| block.get("type").and_then(Value::as_str) == Some("image"))
    {
        return 0;
    }
    let mut kept = 0;
    for block in blocks.iter_mut() {
        if block.get("type").and_then(Value::as_str) != Some("image") {
            continue;
        }
        if keep_block(
            state,
            namespace,
            session_id,
            &tool.call_id,
            tool.name.as_deref(),
            block,
        )
        .await
        {
            kept += 1;
        }
    }
    kept
}

/// The images of a tool event the hub just took: kept as files, and the
/// event — which is forwarded and projected from here — names them instead of
/// carrying their bytes.
pub async fn keep_for_event(
    state: &AppState,
    namespace: &str,
    session_id: &str,
    event: &mut BerryEvent,
) -> usize {
    if !event_holds_images(event) {
        return 0;
    }
    match &mut event.payload {
        BerryEventPayload::ToolCompleted { tool } | BerryEventPayload::ToolFailed { tool } => {
            keep_in_tool(state, namespace, session_id, tool).await
        }
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 1×1 transparent PNG.
    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

    fn block(source: Value) -> Value {
        json!({ "type": "image", "source": source })
    }

    #[test]
    fn an_image_block_is_found_and_its_type_is_read_from_its_bytes_when_the_source_names_none() {
        let event = BerryEvent::new(
            "e1",
            "s1",
            berry_protocol::Channel::default(),
            BerryEventPayload::ToolCompleted {
                tool: ToolCallRecord {
                    call_id: "c1".into(),
                    output: Some(json!([
                        { "type": "text", "text": "here" },
                        block(json!({ "type": "base64", "data": PNG }))
                    ])),
                    ..ToolCallRecord::default()
                },
            },
        );
        assert!(event_holds_images(&event));
        let bytes = image_bytes(&block(json!({ "type": "base64", "data": PNG }))).expect("bytes");
        assert_eq!(sniff_mime(&bytes.0), Some("image/png"));
        assert!(bytes.1.is_none());
        let url = image_bytes(&block(
            json!({ "type": "url", "url": format!("data:image/png;base64,{PNG}") }),
        ))
        .expect("bytes from a data url");
        assert_eq!(url.1.as_deref(), Some("image/png"));
        // Not an image to keep.
        assert!(image_bytes(&block(json!({ "type": "file", "file_id": "file_img1" }))).is_none());
        assert!(
            image_bytes(&block(
                json!({ "type": "base64", "data": "%%%not base64%%%" })
            ))
            .is_none()
        );
    }

    #[test]
    fn a_file_id_is_made_of_the_content() {
        let id = file_id_of(&"a".repeat(64));
        assert!(id.starts_with("file_img"));
        assert_eq!(id.len(), "file_img".len() + 40);
        assert!(crate::files::is_valid_file_id(&id));
        assert_eq!(extension_of("image/jpeg"), "jpg");
        assert_eq!(extension_of("image/x-unknown"), "bin");
    }
}
