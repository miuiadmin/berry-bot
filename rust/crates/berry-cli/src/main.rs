//! `berry` legacy CLI binary entrypoint (canonical entry is `berry-bot`).

use std::process::ExitCode;

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    berry_cli::run_args(std::env::args().collect()).await
}
