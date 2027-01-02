//! `berry-bot` — the single Berry Bot executable (Owner 2027-01-02 / `2.2-W0-12`).
//!
//! One binary, one install path, one BuildStamp, one signing identity:
//!   - `berry-bot hub`          Berry Core server (legacy `berry-hub`)
//!   - `berry-bot runtime ...`  machine-level Berry Bot Runtime (legacy `berry-runner`)
//!   - `berry-bot import ...`   importer (legacy `berry-importer`)
//!   - `berry-bot ...`          CLI commands (legacy `berry`)
//!   - `berry-bot version`      unified BuildStamp JSON
//!   - `berry-bot mcp-bridge`   internal stdio bridge spawned by the runtime
//!
//! Legacy binary entry points (`berry-hub`, `berry-runner`, `berry`,
//! `berry-importer`) stay as thin wrappers during the migration window and are
//! removed once deployments have moved to `berry-bot`.

use std::process::ExitCode;

use berry_protocol::BuildStamp;

/// Runner subcommands that may follow `berry-bot runtime`; anything else (or
/// nothing at all) is treated as arguments to the default `run` subcommand.
const RUNTIME_SUBCOMMANDS: &[&str] = &[
    "run",
    "doctor",
    "auth",
    "version",
    "usage",
    "import",
    "task",
    "rollback",
    "mcp-bridge",
];

fn build_stamp() -> BuildStamp {
    BuildStamp::from_compile_fields(
        env!("CARGO_PKG_VERSION"),
        include_str!(concat!(env!("OUT_DIR"), "/build_number.txt")),
        include_str!(concat!(env!("OUT_DIR"), "/build_git_sha.txt")),
        include_str!(concat!(env!("OUT_DIR"), "/build_label.txt")),
        include_str!(concat!(env!("OUT_DIR"), "/build_date.txt")),
        include_str!(concat!(env!("OUT_DIR"), "/build_channel.txt")),
        include_str!(concat!(env!("OUT_DIR"), "/build_target.txt")),
    )
}

fn print_help() {
    println!(
        "berry-bot {}\n\nUsage:\n  berry-bot hub                 run Berry Core (hub server)\n  berry-bot runtime [command]   run Berry Bot Runtime (default: run)\n  berry-bot import <command>    import legacy data / transcripts\n  berry-bot send <path...>      deliver media (video/image/audio) or any file to chat\n  berry-bot <command>           CLI commands (e.g. send, file, peer, catalog, call, tasks)\n  berry-bot version             print the unified build stamp as JSON\n  berry-bot help                this help",
        env!("CARGO_PKG_VERSION")
    );
}

fn argv_with_program(program: &str, args: &[String]) -> Vec<String> {
    let mut argv = Vec::with_capacity(args.len() + 1);
    argv.push(program.to_string());
    argv.extend_from_slice(args);
    argv
}

fn runtime_args(rest: &[String]) -> Vec<String> {
    if rest.is_empty() {
        return vec!["run".to_string()];
    }
    if RUNTIME_SUBCOMMANDS.contains(&rest[0].as_str()) {
        rest.to_vec()
    } else {
        // `berry-bot runtime --hub wss://...` and similar start CLI flags map
        // to the default `run` subcommand.
        let mut args = Vec::with_capacity(rest.len() + 1);
        args.push("run".to_string());
        args.extend_from_slice(rest);
        args
    }
}

/// Legacy entry points that may be symlinked/hardlinked to `berry-bot` (or
/// replaced in place by OTA under their old filename) during migration.
fn legacy_alias(argv0: &str) -> Option<&'static str> {
    let name = std::path::Path::new(argv0)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(argv0);
    match name {
        "berry-runner" => Some("runtime"),
        "berry-hub" => Some("hub"),
        "berry-importer" => Some("import"),
        "berry" => Some("cli"),
        _ => None,
    }
}

fn main() -> ExitCode {
    berry_protocol::env_compat::install_aliases();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("build tokio runtime");
    runtime.block_on(async_main())
}

async fn async_main() -> ExitCode {
    let raw: Vec<String> = std::env::args().collect();
    let alias = raw.first().and_then(|argv0| legacy_alias(argv0));
    let args: Vec<String> = raw.into_iter().skip(1).collect();
    if let Some(role) = alias {
        return dispatch_alias(role, args).await;
    }
    let Some(command) = args.first().cloned() else {
        print_help();
        return ExitCode::SUCCESS;
    };
    dispatch(command.as_str(), args).await
}

async fn dispatch_alias(role: &str, args: Vec<String>) -> ExitCode {
    match role {
        "hub" => berry_hub::server::run_server().await,
        "runtime" => {
            let code = berry_runner::run_entry(runtime_args(&args)).await;
            ExitCode::from(u8::try_from(code).unwrap_or(1))
        }
        "import" => berry_importer::cli::run_args(argv_with_program("berry-bot", &args)),
        "cli" => berry_cli::run_args(argv_with_program("berry-bot", &args)).await,
        _ => ExitCode::from(1),
    }
}

async fn dispatch(command: &str, args: Vec<String>) -> ExitCode {
    match command {
        "help" | "--help" | "-h" => {
            print_help();
            ExitCode::SUCCESS
        }
        "version" | "--version" | "-V" => {
            match serde_json::to_string_pretty(&build_stamp()) {
                Ok(json) => println!("{json}"),
                Err(_) => println!("berry-bot {}", env!("CARGO_PKG_VERSION")),
            }
            ExitCode::SUCCESS
        }
        "hub" => berry_hub::server::run_server().await,
        "runtime" => {
            let code = berry_runner::run_entry(runtime_args(&args[1..])).await;
            ExitCode::from(u8::try_from(code).unwrap_or(1))
        }
        "import" => berry_importer::cli::run_args(argv_with_program("berry-bot", &args[1..])),
        // Spawned by the runtime itself as `current_exe() mcp-bridge ...`.
        "mcp-bridge" => {
            let code = berry_runner::run_entry(args.clone()).await;
            ExitCode::from(u8::try_from(code).unwrap_or(1))
        }
        "cli" => berry_cli::run_args(argv_with_program("berry-bot", &args[1..])).await,
        _ => berry_cli::run_args(argv_with_program("berry-bot", &args)).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_aliases_route_by_argv0() {
        assert_eq!(
            legacy_alias("/Users/x/.berry-rust/bin/berry-runner"),
            Some("runtime")
        );
        assert_eq!(legacy_alias("berry-runner"), Some("runtime"));
        assert_eq!(legacy_alias("/usr/local/bin/berry-hub"), Some("hub"));
        assert_eq!(legacy_alias("berry-importer"), Some("import"));
        assert_eq!(legacy_alias("/opt/homebrew/bin/berry"), Some("cli"));
        assert_eq!(legacy_alias("/usr/local/bin/berry-bot"), None);
    }

    #[test]
    fn runtime_args_default_to_run_and_keep_explicit_subcommands() {
        assert_eq!(runtime_args(&[]), vec!["run"]);
        assert_eq!(runtime_args(&["run".into()]), vec!["run"]);
        assert_eq!(
            runtime_args(&["--hub".into(), "wss://example".into()]),
            vec!["run", "--hub", "wss://example"]
        );
        assert_eq!(
            runtime_args(&["doctor".into(), "--json".into()]),
            vec!["doctor", "--json"]
        );
        assert_eq!(
            runtime_args(&["mcp-bridge".into(), "--cwd".into(), "/tmp".into()]),
            vec!["mcp-bridge", "--cwd", "/tmp"]
        );
    }
}
