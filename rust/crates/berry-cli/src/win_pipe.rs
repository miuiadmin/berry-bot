//! Windows named-pipe client for `BERRY_TOOL_SOCK` (`2.2-W2-06`).
//!
//! Mirrors the Unix `UnixStream::connect` path: one JSON line out, one JSON
//! line back. `ERROR_PIPE_BUSY` is retried briefly because the runner may be
//! swapping its listening pipe instance between two CLI calls.

use std::io;
use std::time::Duration;

use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient};

const ERROR_PIPE_BUSY: i32 = 231;
const MAX_BUSY_RETRIES: usize = 20;
const RETRY_DELAY: Duration = Duration::from_millis(25);

pub async fn connect(pipe_name: &str) -> io::Result<NamedPipeClient> {
    let mut retries = 0;
    loop {
        match ClientOptions::new().open(pipe_name) {
            Ok(client) => return Ok(client),
            Err(err)
                if err.raw_os_error() == Some(ERROR_PIPE_BUSY) && retries < MAX_BUSY_RETRIES =>
            {
                retries += 1;
                tokio::time::sleep(RETRY_DELAY).await;
            }
            Err(err) => return Err(err),
        }
    }
}
