//! File upload / download / attachment / scratchlist / relay handlers (F-01..F-05, P10).
//!
//! Split into focused submodules to stay well below the A3 1,500 LOC limit:
//! - [`validation`]: filename / MIME / purpose / namespace / range / body helpers
//! - [`upload`]: `POST /api/v1/files`, chunked upload lifecycle (`init`/`chunk`/`complete`/`abort`)
//! - [`download`]: streaming `GET /api/v1/files/{id}/content` (HTTP 206 Range + `?ticket=`) and
//!   `POST /api/v1/files/{id}/download-ticket`
//! - [`attachments`]: prompt/draft/scratchlist attachment resolution & runner `FileGrant`s
//! - [`relay`]: file records CRUD, `PATCH /api/v1/files/{id}`, `POST /api/v1/session-tools/files/deliver`
//!   (`artifact.file`), `grant` and session file listing

mod attachments;
mod download;
mod relay;
mod upload;
mod validation;

pub use attachments::{
    FileGrant, get_scratchlist, put_scratchlist, resolve_attachments, user_message_content,
    with_download_grants,
};
pub use download::{DownloadTicket, create_download_ticket, download_file};
pub use relay::{
    delete_file, deliver_file, get_file, grant_file, list_files, list_session_files, patch_file,
};
pub use upload::{abort_upload, complete_upload, init_upload, upload_chunk, upload_file};
pub use validation::{
    check_mime_allowed, is_valid_file_id, normalize_mime, percent_decode, read_limited_body,
    validate_filename,
};
