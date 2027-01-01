//! Content-addressed local blob storage for uploaded files (F-01 / F-04).
//!
//! - Blobs are stored at `<root>/<sha256[..2]>/<sha256>` (full lowercase hex).
//!   Uploads are deduplicated by content: writing the same bytes again reuses
//!   the existing blob file.
//! - Writes are atomic: bytes go to a unique temp file under `<root>/tmp/`
//!   (permissions `0600` on Unix) and are then `rename`d into place (same
//!   filesystem because the temp dir lives under the root).
//! - Chunked uploads stage each chunk atomically under
//!   `<root>/uploads/<upload_id>/<index>.part`; `assemble_upload` concatenates
//!   the chunks (verifying per-chunk size + sha256), returns a temp file plus
//!   the overall sha256, and `commit_temp` moves it into the content-addressed
//!   layout.
//! - Only validated SHA-256 hex strings and upload ids (`[A-Za-z0-9_-]{1,64}`)
//!   ever become path components: filenames are metadata and are never used as
//!   filesystem paths (path traversal is rejected by construction).
//! - Directories are created lazily on first write/read-miss, so construction
//!   (`BlobStore::new`) never touches the filesystem.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

/// Default blob root relative to the hub process working directory.
pub const DEFAULT_BLOB_DIR: &str = "./data/blobs";

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Errors returned by [`BlobStore`].
#[derive(Debug, thiserror::Error)]
pub enum BlobError {
    #[error("blob io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid sha256: {0}")]
    InvalidSha256(String),
    #[error("invalid upload id: {0}")]
    InvalidUploadId(String),
    #[error("chunk verification failed: {0}")]
    ChunkMismatch(String),
}

/// Outcome of storing bytes: the content hash, its size and whether an
/// identical blob already existed (dedupe).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PutResult {
    pub sha256: String,
    pub size: u64,
    pub deduplicated: bool,
}

/// One expected chunk handed to [`BlobStore::assemble_upload`].
#[derive(Debug, Clone)]
pub struct UploadChunkSpec<'a> {
    pub chunk_index: i64,
    pub size: i64,
    pub sha256: &'a str,
}

/// Result of assembling chunks into a temp file (not yet visible at its
/// content-addressed path).
#[derive(Debug, Clone)]
pub struct AssembledUpload {
    pub sha256: String,
    pub size: i64,
    pub temp_path: PathBuf,
}

/// Lowercase hex SHA-256 of a byte slice.
pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// `true` when `value` is a 64-char lowercase hex SHA-256 digest.
pub fn is_valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `true` when `value` is a safe upload id path component
/// (`[A-Za-z0-9_-]{1,64}`).
pub fn is_valid_upload_id(value: &str) -> bool {
    let len = value.len();
    (1..=64).contains(&len)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn validate_upload_id(upload_id: &str) -> Result<(), BlobError> {
    if is_valid_upload_id(upload_id) {
        Ok(())
    } else {
        Err(BlobError::InvalidUploadId(upload_id.to_string()))
    }
}

fn unique_tmp_name(prefix: &str) -> String {
    let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let rnd = rand::random::<u64>();
    format!(
        "{prefix}-{:x}-{nanos:x}-{n}-{rnd:016x}.tmp",
        std::process::id()
    )
}

async fn open_new_private(path: &Path) -> std::io::Result<tokio::fs::File> {
    let mut opts = tokio::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    opts.open(path).await
}

/// Local content-addressed blob store rooted at `root`.
#[derive(Debug, Clone)]
pub struct BlobStore {
    root: PathBuf,
    max_total_bytes: u64,
    quota_gate: Arc<tokio::sync::Mutex<()>>,
}

impl BlobStore {
    /// Create a handle without touching the filesystem (directories are
    /// created lazily on first write).
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self::with_max_total_bytes(root, 0)
    }

    /// Create a handle with a hard total-bytes cap for content-addressed
    /// blobs (`0` = unlimited). Clones share one quota gate so concurrent
    /// uploads cannot overshoot the cap.
    pub fn with_max_total_bytes(root: impl Into<PathBuf>, max_total_bytes: u64) -> Self {
        Self {
            root: root.into(),
            max_total_bytes,
            quota_gate: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn max_total_bytes(&self) -> u64 {
        self.max_total_bytes
    }

    /// Serialize quota check + blob write across concurrent uploads.
    pub async fn lock_quota(&self) -> tokio::sync::OwnedMutexGuard<()> {
        self.quota_gate.clone().lock_owned().await
    }

    /// `true` when the content-addressed blob already exists (dedupe: writing
    /// it again consumes no additional quota).
    pub async fn has_blob(&self, sha256: &str) -> bool {
        match self.hash_path(sha256) {
            Ok(path) => tokio::fs::try_exists(path).await.unwrap_or(false),
            Err(_) => false,
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn tmp_dir(&self) -> PathBuf {
        self.root.join("tmp")
    }

    pub fn uploads_dir(&self) -> PathBuf {
        self.root.join("uploads")
    }

    /// `true` when the blob store root exists on disk.
    pub async fn root_exists(&self) -> bool {
        tokio::fs::try_exists(&self.root).await.unwrap_or(false)
    }

    async fn ensure_dirs(&self) -> Result<(), BlobError> {
        tokio::fs::create_dir_all(self.root.join("tmp")).await?;
        tokio::fs::create_dir_all(self.root.join("uploads")).await?;
        Ok(())
    }

    /// Content-addressed path `<root>/<sha[..2]>/<sha>`; rejects anything that
    /// is not a 64-char lowercase hex digest.
    pub fn hash_path(&self, sha256: &str) -> Result<PathBuf, BlobError> {
        if !is_valid_sha256(sha256) {
            return Err(BlobError::InvalidSha256(sha256.to_string()));
        }
        Ok(self.root.join(&sha256[..2]).join(sha256))
    }

    /// Per-upload staging directory `<root>/uploads/<upload_id>`.
    pub fn upload_dir(&self, upload_id: &str) -> Result<PathBuf, BlobError> {
        validate_upload_id(upload_id)?;
        Ok(self.root.join("uploads").join(upload_id))
    }

    /// Path of one staged chunk `<root>/uploads/<upload_id>/<index>.part`.
    pub fn chunk_path(&self, upload_id: &str, chunk_index: i64) -> Result<PathBuf, BlobError> {
        validate_upload_id(upload_id)?;
        if chunk_index < 0 {
            return Err(BlobError::InvalidUploadId(format!(
                "invalid chunk index {chunk_index}"
            )));
        }
        Ok(self
            .root
            .join("uploads")
            .join(upload_id)
            .join(format!("{chunk_index}.part")))
    }

    /// Write `bytes` atomically to `final_path` via `<root>/tmp/`.
    ///
    /// `skip_if_exists = true` (content-addressed blobs) returns
    /// `Ok(true)` without writing when the destination already exists
    /// (dedupe); `skip_if_exists = false` (chunks) replaces the destination.
    async fn write_atomic(
        &self,
        final_path: &Path,
        bytes: &[u8],
        skip_if_exists: bool,
    ) -> Result<bool, BlobError> {
        self.ensure_dirs().await?;
        if skip_if_exists && tokio::fs::try_exists(final_path).await.unwrap_or(false) {
            return Ok(true);
        }
        if let Some(parent) = final_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let tmp_path = self.tmp_dir().join(unique_tmp_name("blob"));
        let write_result = async {
            let mut file = open_new_private(&tmp_path).await?;
            file.write_all(bytes).await?;
            file.flush().await?;
            drop(file);
            tokio::fs::rename(&tmp_path, final_path).await?;
            Ok::<(), std::io::Error>(())
        }
        .await;
        match write_result {
            Ok(()) => Ok(false),
            Err(err) => {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                if skip_if_exists && tokio::fs::try_exists(final_path).await.unwrap_or(false) {
                    // A concurrent writer won the race: dedupe.
                    return Ok(true);
                }
                Err(err.into())
            }
        }
    }

    /// Store `bytes` content-addressed, computing its SHA-256. Identical
    /// content reuses the existing blob file (`deduplicated = true`).
    pub async fn put_bytes(&self, bytes: &[u8]) -> Result<PutResult, BlobError> {
        let sha256 = sha256_hex(bytes);
        let path = self.hash_path(&sha256)?;
        let deduplicated = self.write_atomic(&path, bytes, true).await?;
        Ok(PutResult {
            sha256,
            size: bytes.len() as u64,
            deduplicated,
        })
    }

    /// Read a blob by its SHA-256 digest. Missing blobs yield `Ok(None)`.
    pub async fn read_bytes(&self, sha256: &str) -> Result<Option<Vec<u8>>, BlobError> {
        let path = self.hash_path(sha256)?;
        match tokio::fs::read(&path).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(BlobError::Io(err)),
        }
    }

    /// Open a blob for streaming reads, returning `(file, byte_len)`. Missing
    /// blobs yield `Ok(None)`. Used by `GET /api/v1/files/{id}/content` so
    /// large downloads never buffer the entire file in hub RAM.
    pub async fn open_reader(
        &self,
        sha256: &str,
    ) -> Result<Option<(tokio::fs::File, u64)>, BlobError> {
        let path = self.hash_path(sha256)?;
        match tokio::fs::File::open(&path).await {
            Ok(file) => {
                let len = file.metadata().await?.len();
                Ok(Some((file, len)))
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(BlobError::Io(err)),
        }
    }

    /// `true` when a blob file exists for `sha256`.
    pub async fn exists(&self, sha256: &str) -> Result<bool, BlobError> {
        let path = self.hash_path(sha256)?;
        Ok(tokio::fs::try_exists(&path).await.unwrap_or(false))
    }

    /// Remove a blob file. Returns `true` when a file was deleted, `false`
    /// when it was already absent.
    pub async fn remove(&self, sha256: &str) -> Result<bool, BlobError> {
        let path = self.hash_path(sha256)?;
        let removed = match tokio::fs::remove_file(&path).await {
            Ok(()) => true,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
            Err(err) => return Err(BlobError::Io(err)),
        };
        if let Some(parent) = path.parent() {
            // Best-effort cleanup of the empty prefix directory.
            let _ = tokio::fs::remove_dir(parent).await;
        }
        Ok(removed)
    }

    /// Stage one chunk file atomically (overwrites a previous upload of the
    /// same index, making chunk retries idempotent).
    pub async fn put_chunk(
        &self,
        upload_id: &str,
        chunk_index: i64,
        bytes: &[u8],
    ) -> Result<(), BlobError> {
        let path = self.chunk_path(upload_id, chunk_index)?;
        self.write_atomic(&path, bytes, false).await?;
        Ok(())
    }

    /// Concatenate staged chunks in order into a temp file, verifying each
    /// chunk's recorded size and sha256, and computing the overall sha256.
    /// The chunks stay on disk so a checksum mismatch can be retried.
    pub async fn assemble_upload(
        &self,
        upload_id: &str,
        chunks: &[UploadChunkSpec<'_>],
    ) -> Result<AssembledUpload, BlobError> {
        validate_upload_id(upload_id)?;
        self.ensure_dirs().await?;
        if let Some(first) = chunks.first()
            && first.chunk_index != 0
        {
            return Err(BlobError::ChunkMismatch(
                "first chunk index must be 0".to_string(),
            ));
        }
        let tmp_path = self.tmp_dir().join(unique_tmp_name("assemble"));
        let result = async {
            let mut file = open_new_private(&tmp_path).await?;
            let mut hasher = Sha256::new();
            let mut total: i64 = 0;
            for spec in chunks {
                let chunk_path = self.chunk_path(upload_id, spec.chunk_index)?;
                let data = tokio::fs::read(&chunk_path).await?;
                if data.len() as i64 != spec.size {
                    return Err(BlobError::ChunkMismatch(format!(
                        "chunk {} size mismatch (expected {}, found {})",
                        spec.chunk_index,
                        spec.size,
                        data.len()
                    )));
                }
                let actual = sha256_hex(&data);
                if actual != spec.sha256 {
                    return Err(BlobError::ChunkMismatch(format!(
                        "chunk {} checksum mismatch",
                        spec.chunk_index
                    )));
                }
                file.write_all(&data).await?;
                hasher.update(&data);
                total = total.saturating_add(data.len() as i64);
            }
            file.flush().await?;
            drop(file);
            Ok::<(String, i64), BlobError>((hex::encode(hasher.finalize()), total))
        }
        .await;
        match result {
            Ok((sha256, size)) => Ok(AssembledUpload {
                sha256,
                size,
                temp_path: tmp_path,
            }),
            Err(err) => {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                Err(err)
            }
        }
    }

    /// Move an assembled temp file into its content-addressed path. Returns
    /// `true` when an identical blob already existed (dedupe, temp removed).
    pub async fn commit_temp(&self, temp_path: &Path, sha256: &str) -> Result<bool, BlobError> {
        let final_path = self.hash_path(sha256)?;
        if tokio::fs::try_exists(&final_path).await.unwrap_or(false) {
            let _ = tokio::fs::remove_file(temp_path).await;
            return Ok(true);
        }
        if let Some(parent) = final_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        match tokio::fs::rename(temp_path, &final_path).await {
            Ok(()) => Ok(false),
            Err(err) => {
                let _ = tokio::fs::remove_file(temp_path).await;
                if tokio::fs::try_exists(&final_path).await.unwrap_or(false) {
                    return Ok(true);
                }
                Err(err.into())
            }
        }
    }

    /// Remove an upload's staged chunk directory (missing is fine).
    pub async fn remove_upload(&self, upload_id: &str) -> Result<(), BlobError> {
        let dir = self.upload_dir(upload_id)?;
        match tokio::fs::remove_dir_all(&dir).await {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(BlobError::Io(err)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh_root(tag: &str) -> PathBuf {
        let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "berry-blobs-{tag}-{}-{nanos:x}-{n}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    async fn tmp_entries(root: &Path) -> Vec<String> {
        let mut out = Vec::new();
        if let Ok(mut dir) = tokio::fs::read_dir(root.join("tmp")).await {
            while let Ok(Some(entry)) = dir.next_entry().await {
                out.push(entry.file_name().to_string_lossy().to_string());
            }
        }
        out.sort();
        out
    }

    #[tokio::test]
    async fn put_bytes_dedupes_and_reads_back() {
        let root = fresh_root("put");
        let store = BlobStore::new(&root);
        // Lazy init: construction does not create the directory.
        assert!(!store.root_exists().await);

        let first = store.put_bytes(b"hello berry").await.unwrap();
        let expected = sha256_hex(b"hello berry");
        assert_eq!(first.sha256, expected);
        assert_eq!(first.size, 11);
        assert!(!first.deduplicated);
        assert!(store.root_exists().await);
        assert!(store.exists(&expected).await.unwrap());

        let second = store.put_bytes(b"hello berry").await.unwrap();
        assert_eq!(second.sha256, expected);
        assert!(second.deduplicated);

        let path = store.hash_path(&expected).unwrap();
        assert_eq!(path, root.join(&expected[..2]).join(&expected));
        assert_eq!(tokio::fs::read(&path).await.unwrap(), b"hello berry");
        assert_eq!(
            store.read_bytes(&expected).await.unwrap().unwrap(),
            b"hello berry"
        );
        // No temp files left behind after atomic writes.
        assert!(tmp_entries(&root).await.is_empty());

        assert!(store.remove(&expected).await.unwrap());
        assert!(!store.remove(&expected).await.unwrap());
        assert!(store.read_bytes(&expected).await.unwrap().is_none());
        let _ = tokio::fs::remove_dir_all(&root).await;
    }

    #[tokio::test]
    async fn hash_and_upload_id_validation_rejects_traversal() {
        let store = BlobStore::new("/tmp/unused-blob-root");
        assert!(store.hash_path("../etc/passwd").is_err());
        assert!(store.hash_path("").is_err());
        assert!(store.hash_path(&"A".repeat(64)).is_err());
        assert!(store.hash_path(&"a".repeat(63)).is_err());
        assert!(store.hash_path(&"../".repeat(20)).is_err());
        assert!(store.hash_path(&"a".repeat(64)).is_ok());

        assert!(store.upload_dir("upl_abc-123").is_ok());
        assert!(store.upload_dir("../escape").is_err());
        assert!(store.upload_dir("a/b").is_err());
        assert!(store.upload_dir("").is_err());
        assert!(store.upload_dir(&"x".repeat(65)).is_err());
        assert!(store.chunk_path("upl_1", -1).is_err());
        assert!(store.chunk_path("upl_1", 0).unwrap().ends_with("0.part"));
    }

    #[tokio::test]
    async fn chunk_stage_assemble_and_commit_roundtrip() {
        let root = fresh_root("chunks");
        let store = BlobStore::new(&root);
        let upload_id = "upl_test01";
        store.put_chunk(upload_id, 0, b"hello ").await.unwrap();
        store.put_chunk(upload_id, 1, b"world").await.unwrap();
        // Overwriting a chunk is allowed (idempotent retry).
        store.put_chunk(upload_id, 1, b"world").await.unwrap();

        let sha0 = sha256_hex(b"hello ");
        let sha1 = sha256_hex(b"world");
        let specs = [
            UploadChunkSpec {
                chunk_index: 0,
                size: 6,
                sha256: &sha0,
            },
            UploadChunkSpec {
                chunk_index: 1,
                size: 5,
                sha256: &sha1,
            },
        ];
        let assembled = store.assemble_upload(upload_id, &specs).await.unwrap();
        let overall = sha256_hex(b"hello world");
        assert_eq!(assembled.sha256, overall);
        assert_eq!(assembled.size, 11);
        assert!(assembled.temp_path.exists());

        let dedup = store
            .commit_temp(&assembled.temp_path, &overall)
            .await
            .unwrap();
        assert!(!dedup);
        assert_eq!(
            store.read_bytes(&overall).await.unwrap().unwrap(),
            b"hello world"
        );
        assert!(tmp_entries(&root).await.is_empty());

        // Committing identical content again dedupes and removes the temp file.
        let tmp2 = root.join("tmp").join("again.tmp");
        tokio::fs::write(&tmp2, b"whatever").await.unwrap();
        assert!(store.commit_temp(&tmp2, &overall).await.unwrap());
        assert!(!tmp2.exists());

        store.remove_upload(upload_id).await.unwrap();
        assert!(!root.join("uploads").join(upload_id).exists());
        let _ = tokio::fs::remove_dir_all(&root).await;
    }

    #[tokio::test]
    async fn assemble_detects_chunk_mismatch() {
        let root = fresh_root("mismatch");
        let store = BlobStore::new(&root);
        let upload_id = "upl_mismatch";
        store.put_chunk(upload_id, 0, b"abc").await.unwrap();

        let wrong_sha = sha256_hex(b"abd");
        let specs = [UploadChunkSpec {
            chunk_index: 0,
            size: 3,
            sha256: &wrong_sha,
        }];
        let err = store.assemble_upload(upload_id, &specs).await.unwrap_err();
        assert!(matches!(err, BlobError::ChunkMismatch(_)));

        let right_sha = sha256_hex(b"abc");
        let specs = [UploadChunkSpec {
            chunk_index: 0,
            size: 4,
            sha256: &right_sha,
        }];
        let err = store.assemble_upload(upload_id, &specs).await.unwrap_err();
        assert!(matches!(err, BlobError::ChunkMismatch(_)));

        // No temp files leak after failed assemblies.
        assert!(tmp_entries(&root).await.is_empty());
        let _ = tokio::fs::remove_dir_all(&root).await;
    }
}
