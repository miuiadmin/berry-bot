//! `berry-hub` server entrypoint (legacy binary name; canonical entry is `berry-bot hub`).

use std::process::ExitCode;

#[tokio::main]
async fn main() -> ExitCode {
    berry_hub::server::run_server().await
}
