use thiserror::Error;

pub type Result<T> = std::result::Result<T, StoreError>;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("database error: {0}")]
    Db(#[from] sqlx::Error),

    #[error("migration error: {0}")]
    Migrate(#[from] sqlx::migrate::MigrateError),

    #[error("session not found: {0}")]
    SessionNotFound(String),

    #[error("message not found: {0}")]
    MessageNotFound(String),

    #[error("machine not found: {0}")]
    MachineNotFound(String),

    #[error("invalid event: {0}")]
    InvalidEvent(String),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("conflict: {0}")]
    Conflict(String),

    /// The session's title is the user's: they renamed it, and nothing
    /// automatic writes over it until they release it.
    #[error("the session title is locked by the user")]
    TitleLocked,

    /// A fork would copy more events than the configured limit (M-10).
    #[error("fork too large: {0}")]
    ForkTooLarge(String),

    /// A push device with the same `(platform, token_hash)` is already bound
    /// to a different user (L-07).
    #[error("device owned by another user: {0}")]
    DeviceOwnedByOther(String),

    /// A chunked upload id does not exist.
    #[error("upload not found: {0}")]
    UploadNotFound(String),

    /// A chunked upload is no longer in `uploading` state (completed/aborted).
    #[error("upload conflict: {0}")]
    UploadConflict(String),

    #[error("turn job not found: {0}")]
    TurnJobNotFound(String),

    #[error("invalid turn job: {0}")]
    InvalidTurnJob(String),
}
