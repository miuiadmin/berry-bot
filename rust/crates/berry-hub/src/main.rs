//! `berry-hub` server entrypoint (legacy binary name; canonical entry is `berry-bot hub`).

use std::process::ExitCode;

fn main() -> ExitCode {
    berry_protocol::env_compat::install_aliases();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("build tokio runtime");
    runtime.block_on(berry_hub::server::run_server())
}
