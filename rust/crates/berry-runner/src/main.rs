use berry_runner::config::Cli;
use clap::Parser;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("mcp-bridge") {
        if let Err(err) = berry_runner::mcp_bridge::run(&args).await {
            eprintln!("berry mcp-bridge: {err}");
            std::process::exit(1);
        }
        return;
    }
    // Berry 2.1 (`RC-P4`): apply any staged OTA binary at the earliest point
    // in process startup before heavy initialization or CLI execution.
    if let Ok(true) = berry_runner::upgrade::apply_staged_at_start() {
        return;
    }
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt().with_env_filter(filter).init();

    let cli = Cli::parse();
    let code = berry_runner::cli::execute(cli).await;
    if code != 0 {
        std::process::exit(code);
    }
}
