//! `berry-runner` legacy binary entrypoint (canonical entry is `berry-bot runtime`).

#[tokio::main]
async fn main() {
    let code = berry_runner::run_entry(std::env::args().skip(1).collect()).await;
    if code != 0 {
        std::process::exit(code);
    }
}
