//! Error type shared by the transport layer, the state machine and storage.

use berry_protocol::RpcError;

/// Every fallible operation in `berry-client-kernel` returns this error.
///
/// Mapping note for FFI layers: expose `kind()` (or serialize as JSON) so
/// bindings can map it onto their own exception types.
#[derive(Debug, Clone, thiserror::Error)]
pub enum ClientError {
    /// Non-2xx HTTP response. `code` is the protocol `error.code` when the
    /// body matched `{"error":{"code","message"}}`.
    #[error("http error {status}: {message}")]
    Http {
        status: u16,
        code: Option<String>,
        message: String,
    },
    /// HTTP 409 `runner_unavailable` (no online runner owns the session).
    #[error("runner unavailable: {message}")]
    RunnerUnavailable { message: String },
    /// WebSocket transport failure (connect / send / receive / closed).
    #[error("websocket error: {0}")]
    Ws(String),
    /// Malformed JSON / unexpected response shape.
    #[error("protocol error: {0}")]
    Protocol(String),
    /// Underlying network / reqwest transport error.
    #[error("transport error: {0}")]
    Transport(String),
    /// No active WebSocket connection (call `connect_ws()` first).
    #[error("not connected")]
    NotConnected,
    /// A remote RPC error (`{code, message, ...}`).
    #[error("rpc error {0:?}")]
    Rpc(RpcError),
    /// Storage backend failure.
    #[error("storage error: {0}")]
    Storage(String),
}

impl ClientError {
    /// Protocol error code, when the error carries one.
    pub fn code(&self) -> Option<&str> {
        match self {
            ClientError::Http { code, .. } => code.as_deref(),
            ClientError::RunnerUnavailable { .. } => Some("runner_unavailable"),
            ClientError::Rpc(err) => Some(&err.code),
            _ => None,
        }
    }

    /// HTTP status, when the error came from an HTTP response.
    pub fn http_status(&self) -> Option<u16> {
        match self {
            ClientError::Http { status, .. } => Some(*status),
            ClientError::RunnerUnavailable { .. } => Some(409),
            _ => None,
        }
    }

    pub fn is_runner_unavailable(&self) -> bool {
        matches!(self, ClientError::RunnerUnavailable { .. })
            || matches!(
                self,
                ClientError::Http {
                    status: 409,
                    code: Some(code),
                    ..
                } if code == "runner_unavailable"
            )
    }

    pub fn is_unauthorized(&self) -> bool {
        matches!(self, ClientError::Http { status: 401, .. })
    }
}
