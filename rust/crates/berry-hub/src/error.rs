//! Unified JSON error type for REST handlers.

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use berry_store::StoreError;
use serde_json::json;

/// `{"error":{"code","message"}}` with an HTTP status.
#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: String,
    pub message: String,
    /// Optional `Retry-After` header value in seconds (rate limiting).
    pub retry_after: Option<u64>,
    /// Extra fields the page reads (merged into the body's `error` object
    /// and, for the legacy shell, at its top level too).
    pub details: Option<serde_json::Value>,
}

impl ApiError {
    pub fn new(status: StatusCode, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            retry_after: None,
            details: None,
        }
    }

    /// Attach fields the page reads off the error (e.g. a `reasonCode`).
    pub fn with_details(mut self, details: serde_json::Value) -> Self {
        self.details = Some(details);
        self
    }

    /// Attach a `Retry-After` header (seconds) to the response.
    pub fn with_retry_after(mut self, seconds: u64) -> Self {
        self.retry_after = Some(seconds);
        self
    }

    pub fn bad_request(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, code, message)
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "unauthorized", message)
    }

    pub fn not_found(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, code, message)
    }

    pub fn conflict(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, code, message)
    }

    pub fn forbidden(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, code, message)
    }

    pub fn unsupported_media_type(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNSUPPORTED_MEDIA_TYPE, code, message)
    }

    pub fn payload_too_large(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(StatusCode::PAYLOAD_TOO_LARGE, code, message)
    }

    pub fn insufficient_storage(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(StatusCode::INSUFFICIENT_STORAGE, code, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", message)
    }

    pub fn service_unavailable(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(StatusCode::SERVICE_UNAVAILABLE, code, message)
    }

    /// Map a store error: missing session -> 404, invalid input -> 400,
    /// conflict -> 409, pool exhaustion/query timeout -> 503 + Retry-After,
    /// everything else -> 500.
    pub fn from_store(err: StoreError) -> Self {
        match err {
            StoreError::Db(db_err) => Self::from_db(db_err),
            StoreError::SessionNotFound(id) => {
                Self::not_found("session_not_found", format!("session {id} not found"))
            }
            StoreError::MessageNotFound(id) => {
                Self::not_found("message_not_found", format!("message {id} not found"))
            }
            StoreError::InvalidEvent(message) => Self::bad_request("invalid_request", message),
            StoreError::ForkTooLarge(message) => Self::bad_request("fork_too_large", message),
            StoreError::DeviceOwnedByOther(message) => {
                Self::conflict("device_owned_by_other", message)
            }
            StoreError::UploadNotFound(id) => {
                Self::not_found("upload_not_found", format!("upload {id} not found"))
            }
            StoreError::UploadConflict(message) => Self::conflict("upload_conflict", message),
            StoreError::Conflict(message) => Self::conflict("conflict", message),
            StoreError::TitleLocked => Self::conflict(
                "title_locked",
                "Session title is locked by the user. Only the user can unlock it.",
            ),
            other => {
                tracing::error!(error = %other, "berry-store error");
                Self::internal("internal store error")
            }
        }
    }

    pub fn from_db(err: sqlx::Error) -> Self {
        match &err {
            sqlx::Error::PoolTimedOut | sqlx::Error::PoolClosed => {
                tracing::error!(error = %err, "database connection pool exhausted");
                return Self::service_unavailable(
                    "db_pool_exhausted",
                    "database connection pool is temporarily saturated; please retry shortly",
                )
                .with_retry_after(5);
            }
            sqlx::Error::Database(db_err) => {
                let code = db_err.code();
                // MySQL 3024 (ER_QUERY_TIMEOUT / max_execution_time), 1205 (lock wait),
                // 1040 (too many connections), 1213 (deadlock).
                if matches!(code.as_deref(), Some("HY000" | "08004" | "40001"))
                    && (db_err
                        .message()
                        .contains("maximum statement execution time")
                        || db_err.message().contains("Lock wait timeout")
                        || db_err.message().contains("Too many connections"))
                {
                    tracing::warn!(error = %err, "database query/overload timeout");
                    return Self::service_unavailable(
                        "db_query_timeout",
                        "database is busy or query exceeded time limit; please retry",
                    )
                    .with_retry_after(3);
                }
            }
            _ => {}
        }
        tracing::error!(error = %err, "database error");
        Self::internal("internal database error")
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {} ({})", self.code, self.message, self.status)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let details = self.details;
        let mut error = json!({
            "code": self.code,
            "message": self.message,
        });
        if let (Some(error_object), Some(fields)) = (
            error.as_object_mut(),
            details.as_ref().and_then(serde_json::Value::as_object),
        ) {
            for (key, value) in fields {
                error_object.insert(key.clone(), value.clone());
            }
        }
        let mut body = json!({ "error": error });
        if let (Some(body_object), Some(fields)) = (
            body.as_object_mut(),
            details.as_ref().and_then(serde_json::Value::as_object),
        ) {
            for (key, value) in fields {
                body_object.insert(key.clone(), value.clone());
            }
        }
        let mut response = (self.status, Json(body)).into_response();
        if let Some(seconds) = self.retry_after
            && let Ok(value) = axum::http::HeaderValue::from_str(&seconds.to_string())
        {
            response.headers_mut().insert("retry-after", value);
        }
        response
    }
}
