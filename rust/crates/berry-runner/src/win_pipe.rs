//! Windows named-pipe server loop for the turn-scoped `ToolTransport`
//! (`2.2-W2-06`).
//!
//! The wire contract is byte-for-byte the Unix socket contract: one JSON-line
//! request in, one JSON-line `{httpStatus, body}` response out. Only the
//! stream differs — `\\.\pipe\berry-tool-gen-<N>-<tag>` created in byte mode.

use std::future::Future;
use std::io;
use std::sync::Arc;

use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

/// Serve clients on `pipe_name`, spawning one task per connection. The first
/// instance claims the name exclusively (`FILE_FLAG_FIRST_PIPE_INSTANCE`) so
/// a stray process cannot pre-create the turn endpoint; later instances share
/// it (`max_instances` defaults to `PIPE_UNLIMITED_INSTANCES`).
pub async fn serve<H, Fut>(pipe_name: &str, handler: H) -> io::Result<()>
where
    H: Fn(NamedPipeServer) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let handler = Arc::new(handler);
    let create = |first: bool| {
        let mut options = ServerOptions::new();
        options.first_pipe_instance(first);
        options.create(pipe_name)
    };
    let mut current = create(true)?;
    loop {
        current.connect().await?;
        // Have the next listening instance ready before yielding `current`
        // to its handler, so a back-to-back CLI call is never refused with
        // ERROR_PIPE_BUSY while the previous handler is still running.
        let next = create(false)?;
        let server = current;
        current = next;
        let handler = Arc::clone(&handler);
        tokio::spawn(async move { handler.as_ref()(server).await });
    }
}
