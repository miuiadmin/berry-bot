//! Images a tool returned — the screenshot an agent read, a picture a tool
//! made — and images an assistant put in its own answer, kept as files of
//! the session.
//!
//! A runner reports them as base64 inside a tool result or an
//! `artifact.image` event. The hub keeps each as a content-addressed file
//! (its id made from the content, so the same picture is one file however
//! often it is read), and the event it forwards and the transcript it reads
//! name that file instead of carrying the bytes: the old Web shows such an
//! image by its file id. The log keeps the runner's own event — the bytes
//! with it — so the same is done, idempotently, for whatever was logged
//! before.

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

/// Whether an event carries an image this hub should keep: image blocks in a
/// tool result, or an `artifact.image` whose source is still inline bytes.
/// Cheap, so the event path does no more for every other event.
pub fn event_holds_images(event: &BerryEvent) -> bool {
    match &event.payload {
        BerryEventPayload::ToolCompleted { tool } | BerryEventPayload::ToolFailed { tool } => {
            output_holds_images(tool.output.as_ref())
        }
        BerryEventPayload::ArtifactImage { source, .. } => {
            source.as_ref().is_some_and(is_inline_source)
        }
        _ => false,
    }
}

fn output_holds_images(output: Option<&Value>) -> bool {
    matches!(output, Some(Value::Array(blocks)) if blocks
        .iter()
        .any(|block| block.get("type").and_then(Value::as_str) == Some("image")))
}

/// A source that still carries the bytes (base64 or a data URL), as opposed
/// to `{type:"file"}` naming a file that exists, or a `{kind:"viewed"}`
/// description of a path.
fn is_inline_source(source: &Value) -> bool {
    matches!(
        source.get("type").and_then(Value::as_str),
        Some("base64") | Some("url")
    )
}

/// The bytes and MIME type of a source value — an image block's `source`, or
/// an `artifact.image`'s.
fn source_bytes(source: &Value) -> Option<(Vec<u8>, Option<String>)> {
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

/// The bytes an inline image carries, checked and named: the MIME type the
/// source names when it is an image type, else sniffed from the bytes.
fn bytes_and_mime(source: &Value, what: &str, session_id: &str) -> Option<(Vec<u8>, String)> {
    let (bytes, named_mime) = source_bytes(source)?;
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        tracing::warn!(
            session_id = %session_id,
            size = bytes.len(),
            image = what,
            "an image is not kept (empty or over 25 MiB)"
        );
        return None;
    }
    let mime = match named_mime.as_deref().map(str::trim) {
        Some(named) if named.starts_with("image/") && named.len() <= 128 => named.to_string(),
        _ => match sniff_mime(&bytes) {
            Some(sniffed) => sniffed.to_string(),
            None => {
                tracing::debug!(
                    session_id = %session_id,
                    image = what,
                    "an image of a type the hub cannot name is not kept"
                );
                return None;
            }
        },
    };
    Some((bytes, mime))
}

/// One kept image: its file id and the name it got.
struct StoredImage {
    id: String,
    file_name: String,
}

/// Make the file for one image if it is not there yet. `label` names it in
/// its file name (`Read-1a2b3c4d.png`); `metadata` says where it came from.
async fn store_image(
    state: &AppState,
    namespace: &str,
    session_id: &str,
    label: &str,
    bytes: &[u8],
    mime: &str,
    metadata: Value,
) -> Option<StoredImage> {
    let sha256 = crate::blobs::sha256_hex(bytes);
    let id = file_id_of(&sha256);
    let label: String = label
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(24)
        .collect();
    let file_name = format!(
        "{}-{}.{}",
        if label.is_empty() { "image" } else { &label },
        &sha256[..8],
        extension_of(mime)
    );
    if !is_remembered(&sha256) {
        match state.store.get_file(&id).await {
            Ok(Some(_)) => {}
            Ok(None) => {
                if let Err(err) = state.blobs.put_bytes(bytes).await {
                    tracing::warn!(error = %err, session_id = %session_id, "an image could not be written");
                    return None;
                }
                let new = NewFile {
                    id: id.clone(),
                    namespace: namespace.to_string(),
                    user_id: None,
                    session_id: Some(session_id.to_string()),
                    filename: file_name.clone(),
                    mime: mime.to_string(),
                    size: bytes.len() as i64,
                    sha256: sha256.clone(),
                    purpose: "inline_media".to_string(),
                    metadata: Some(metadata),
                    ..Default::default()
                };
                match state.store.insert_file(new).await {
                    Ok(_) => {}
                    Err(err) => {
                        // Another session kept the same picture a moment ago.
                        tracing::debug!(error = %err, session_id = %session_id, "an image was kept by another write");
                    }
                }
            }
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, "an image could not be looked up");
                return None;
            }
        }
        remember(&sha256);
    }
    Some(StoredImage { id, file_name })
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
    let Some(source) = block.get("source") else {
        return false;
    };
    let Some((bytes, mime)) = bytes_and_mime(source, "tool result", session_id) else {
        return false;
    };
    let metadata = json!({
        "kind": "tool-image",
        "callId": call_id,
        "toolName": tool_name,
    });
    let label = tool_name.unwrap_or("image");
    let Some(kept) =
        store_image(state, namespace, session_id, label, &bytes, &mime, metadata).await
    else {
        return false;
    };
    block["source"] = json!({ "type": "file", "file_id": kept.id, "media_type": mime });
    block["image_id"] = json!(kept.id);
    block["file_name"] = json!(kept.file_name);
    true
}

/// Keep an assistant's own image (`artifact.image`) whose source still holds
/// the bytes: the file is made, and the event comes to name it. An event
/// whose source is already a file, or a description of a path, is left as it
/// is.
async fn keep_artifact_image(
    state: &AppState,
    namespace: &str,
    session_id: &str,
    image_id: &mut String,
    file_name: &mut Option<String>,
    mime_type: &mut Option<String>,
    source: &mut Option<Value>,
) -> bool {
    let Some(src) = source.as_ref() else {
        return false;
    };
    if !is_inline_source(src) {
        return false;
    }
    let Some((bytes, mime)) = bytes_and_mime(src, "assistant image", session_id) else {
        return false;
    };
    let metadata = json!({
        "kind": "artifact-image",
        "sourceImageId": image_id,
    });
    let Some(kept) = store_image(
        state, namespace, session_id, "image", &bytes, &mime, metadata,
    )
    .await
    else {
        return false;
    };
    *image_id = kept.id.clone();
    *file_name = Some(kept.file_name);
    *mime_type = Some(mime.clone());
    *source = Some(json!({ "type": "file", "file_id": kept.id, "media_type": mime }));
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
        BerryEventPayload::ArtifactImage {
            image_id,
            file_name,
            mime_type,
            source,
            ..
        } => {
            if keep_artifact_image(
                state, namespace, session_id, image_id, file_name, mime_type, source,
            )
            .await
            {
                1
            } else {
                0
            }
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
        let bytes = source_bytes(&json!({ "type": "base64", "data": PNG })).expect("bytes");
        assert_eq!(sniff_mime(&bytes.0), Some("image/png"));
        assert!(bytes.1.is_none());
        let url =
            source_bytes(&json!({ "type": "url", "url": format!("data:image/png;base64,{PNG}") }))
                .expect("bytes from a data url");
        assert_eq!(url.1.as_deref(), Some("image/png"));
        // Not an image to keep.
        assert!(source_bytes(&json!({ "type": "file", "file_id": "file_img1" })).is_none());
        assert!(source_bytes(&json!({ "type": "base64", "data": "%%%not base64%%%" })).is_none());
        // An assistant image with inline bytes is one to keep; a file id or
        // a path description is not.
        let payload: BerryEventPayload = serde_json::from_value(json!({
            "type": "artifact.image",
            "imageId": "img_1",
            "source": { "type": "base64", "data": PNG }
        }))
        .expect("payload");
        assert!(event_holds_images(&BerryEvent::new(
            "e2",
            "s1",
            berry_protocol::Channel::default(),
            payload
        )));
        let payload: BerryEventPayload = serde_json::from_value(json!({
            "type": "artifact.image",
            "imageId": "img_2",
            "source": { "type": "file", "file_id": "file_img1" }
        }))
        .expect("payload");
        assert!(!event_holds_images(&BerryEvent::new(
            "e3",
            "s1",
            berry_protocol::Channel::default(),
            payload
        )));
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
