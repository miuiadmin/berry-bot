//! `berry` legacy CLI binary entrypoint (canonical entry is `berry-bot`).

use std::process::ExitCode;

fn main() -> ExitCode {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build tokio runtime");
    runtime.block_on(berry_cli::run_args(std::env::args().collect()))
}
