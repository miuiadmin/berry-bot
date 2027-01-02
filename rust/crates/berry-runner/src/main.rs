//! `berry-runner` legacy binary entrypoint (canonical entry is `berry-bot runtime`).

fn main() {
    berry_protocol::env_compat::install_aliases();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("build tokio runtime");
    let code = runtime.block_on(berry_runner::run_entry(std::env::args().skip(1).collect()));
    if code != 0 {
        std::process::exit(code);
    }
}
