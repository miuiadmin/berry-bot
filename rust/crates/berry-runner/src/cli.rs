//! H-18 CLI subcommand dispatch (`run`, `doctor`, `auth`, `version`, `usage`,
//! `import`) shared by `main.rs` and tests.

use std::path::PathBuf;

use crate::auth::{auth_status, clear_auth, save_auth};
use crate::config::{
    AuthArgs, AuthCommand, Cli, Command, DoctorArgs, ImportArgs, RunArgs, RunnerConfig, TaskArgs,
    UsageArgs, VersionArgs,
};
use crate::doctor::{
    DoctorOptions, find_executable, render_report, render_report_json, run_doctor,
};
use crate::state::{now_ms, resolve_state_dir_or_default};
use crate::usage::{UsageQueryOptions, collect_usage, default_roots, parse_since, render_table};

/// Execute a parsed CLI command. Returns the process exit code.
pub async fn execute(cli: Cli) -> i32 {
    match cli.command {
        Command::Run(args) => execute_run(args).await,
        Command::Doctor(args) => execute_doctor(args).await,
        Command::Auth(args) => execute_auth(args),
        Command::Version(args) => execute_version(args),
        Command::Usage(args) => execute_usage(args),
        Command::Import(args) => execute_import(args),
        Command::Task(args) => execute_task(args).await,
        Command::Rollback => match crate::upgrade::rollback_self() {
            Ok(prev) => {
                println!(
                    "rolled back runner executable from {}; restart runner service to activate",
                    prev.display()
                );
                0
            }
            Err(err) => {
                eprintln!("berry-bot runtime rollback: {err}");
                1
            }
        },
    }
}

async fn execute_task(args: TaskArgs) -> i32 {
    match crate::tasks::run(args).await {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("berry-bot runtime task: {err}");
            1
        }
    }
}

async fn execute_run(args: RunArgs) -> i32 {
    match RunnerConfig::from_args(args) {
        Ok(config) => match crate::run(config).await {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("berry-bot runtime: {err}");
                1
            }
        },
        Err(err) => {
            eprintln!("berry-bot runtime: {err}");
            1
        }
    }
}

async fn execute_doctor(args: DoctorArgs) -> i32 {
    let state_dir = resolve_state_dir_or_default(args.state_dir.as_deref());
    let options = DoctorOptions {
        hub: args.hub,
        token: args.token,
        state_dir,
        agent_spec: args.agent,
        timeout_ms: args.timeout_ms.max(50),
    };
    let report = run_doctor(&options).await;
    if args.json {
        println!("{}", render_report_json(&report));
    } else {
        print!("{}", render_report(&report));
    }
    if report.ok { 0 } else { 1 }
}

fn enroll_runner(
    state_dir: &std::path::Path,
    hub: &str,
    token: &str,
    machine_id: &str,
    namespace: Option<&str>,
) -> i32 {
    let http_base = if let Some(rest) = hub.trim().strip_prefix("wss://") {
        format!("https://{rest}")
    } else if let Some(rest) = hub.trim().strip_prefix("ws://") {
        format!("http://{rest}")
    } else {
        hub.trim().to_string()
    };
    let Ok(mut url) = reqwest::Url::parse(&http_base) else {
        eprintln!("berry-bot runtime auth enroll: invalid hub URL");
        return 1;
    };
    url.set_path("/api/v1/runner/auth/enroll");
    url.set_query(None);
    let mut body = serde_json::json!({ "machineId": machine_id.trim() });
    if let Some(namespace) = namespace.map(str::trim).filter(|ns| !ns.is_empty()) {
        body["namespace"] = serde_json::Value::String(namespace.to_string());
    }
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(err) => {
            eprintln!("berry-bot runtime auth enroll: runtime error: {err}");
            return 1;
        }
    };
    let result = runtime.block_on(async {
        let response = reqwest::Client::new()
            .post(url)
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .map_err(|err| err.to_string())?;
        let status = response.status();
        let payload: serde_json::Value = response
            .json()
            .await
            .map_err(|err| format!("invalid response: {err}"))?;
        if !status.is_success() {
            let message = payload
                .pointer("/error/message")
                .and_then(|v| v.as_str())
                .unwrap_or("enrollment refused");
            return Err(format!("{message} (HTTP {})", status.as_u16()));
        }
        payload
            .get("token")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .ok_or_else(|| "enrollment response missing token".to_string())
    });
    match result {
        Ok(new_token) => match save_auth(state_dir, hub, &new_token) {
            Ok(stored) => {
                println!(
                    "enrolled machine {} (hub: {}, token: <redacted>, saved to {})",
                    machine_id.trim(),
                    stored.hub_url,
                    crate::auth::auth_file(state_dir).display()
                );
                0
            }
            Err(err) => {
                eprintln!("berry-bot runtime auth enroll: save failed: {err}");
                1
            }
        },
        Err(err) => {
            eprintln!("berry-bot runtime auth enroll: {err}");
            1
        }
    }
}

fn execute_auth(args: AuthArgs) -> i32 {
    let Some(state_dir) = resolve_state_dir_or_default(args.state_dir.as_deref()) else {
        eprintln!(
            "berry-bot runtime auth: no state directory (set BERRY_RUNTIME_STATE_DIR or HOME)"
        );
        return 1;
    };
    match args.command {
        None => {
            println!("{}", auth_help());
            0
        }
        Some(AuthCommand::Login { hub, token }) => match save_auth(&state_dir, &hub, &token) {
            Ok(stored) => {
                println!(
                    "saved credentials to {} (hub: {}, token: <redacted>)",
                    crate::auth::auth_file(&state_dir).display(),
                    stored.hub_url
                );
                0
            }
            Err(err) => {
                eprintln!("berry-bot runtime auth login: {err}");
                1
            }
        },
        Some(AuthCommand::Enroll {
            hub,
            token,
            machine_id,
            namespace,
        }) => enroll_runner(&state_dir, &hub, &token, &machine_id, namespace.as_deref()),
        Some(AuthCommand::Logout) => {
            if clear_auth(&state_dir) {
                println!(
                    "removed stored credentials from {}",
                    crate::auth::auth_file(&state_dir).display()
                );
            } else {
                println!("no stored credentials to remove");
            }
            0
        }
        Some(AuthCommand::Status { json }) => {
            let status = auth_status(&state_dir);
            let env_token = std::env::var("BERRY_RUNNER_TOKEN")
                .ok()
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false)
                || std::env::var("BERRY_HUB_TOKEN")
                    .ok()
                    .map(|v| !v.trim().is_empty())
                    .unwrap_or(false);
            if json {
                let value = serde_json::json!({
                    "stateDir": status.state_dir,
                    "authFile": status.auth_file,
                    "fileExists": status.file_exists,
                    "hubUrl": status.hub_url,
                    "hasToken": status.has_token,
                    "savedAt": status.saved_at,
                    "source": status.source,
                    "envTokenPresent": env_token,
                });
                println!(
                    "{}",
                    serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".into())
                );
            } else {
                println!("state dir: {}", status.state_dir);
                println!(
                    "auth file: {} (exists: {})",
                    status.auth_file, status.file_exists
                );
                println!(
                    "hub url: {}",
                    status.hub_url.as_deref().unwrap_or("(not stored)")
                );
                println!(
                    "token: {} (source: {}{})",
                    if status.has_token {
                        "stored"
                    } else {
                        "missing"
                    },
                    status.source,
                    if env_token {
                        "; environment token present"
                    } else {
                        ""
                    }
                );
            }
            0
        }
    }
}

fn auth_help() -> &'static str {
    "berry-bot runtime auth - manage locally stored hub credentials\n\
     \n\
     Usage:\n\
       berry-bot runtime auth login --hub <ws://...> --token <token>\n\
       berry-bot runtime auth enroll --hub <ws://...> --token <token> --machine-id <id>\n\
       berry-bot runtime auth status [--json]\n\
       berry-bot runtime auth logout\n\
     \n\
     Stored in <state-dir>/auth.json (0600). The token is never printed."
}

fn execute_version(args: VersionArgs) -> i32 {
    if args.json {
        println!(
            "{}",
            serde_json::json!({
                "name": "berry-bot-runtime",
                "version": env!("CARGO_PKG_VERSION"),
            })
        );
    } else {
        println!("berry-bot runtime {}", env!("CARGO_PKG_VERSION"));
    }
    0
}

/// Parse `--root` values: `<agent>=<dir>` (known agent label) or `<dir>` with
/// agent detection.
pub fn parse_usage_roots(raw_roots: &[String]) -> Vec<(String, PathBuf)> {
    if raw_roots.is_empty() {
        return default_roots();
    }
    raw_roots
        .iter()
        .map(|raw| {
            if let Some((prefix, rest)) = raw.split_once('=')
                && matches!(prefix, "claude" | "codex" | "pi" | "auto")
                && !rest.is_empty()
            {
                return (prefix.to_string(), PathBuf::from(rest));
            }
            ("auto".to_string(), PathBuf::from(raw.trim()))
        })
        .collect()
}

fn execute_usage(args: UsageArgs) -> i32 {
    const KNOWN: [&str; 3] = ["claude", "codex", "pi"];
    for agent in &args.agents {
        if !KNOWN.contains(&agent.as_str()) {
            eprintln!(
                "berry-bot runtime usage: unknown --agent `{agent}` (expected claude, codex or pi)"
            );
            return 1;
        }
    }
    let since_ms = match args.since.as_deref() {
        Some(raw) => match parse_since(raw, now_ms()) {
            Ok(value) => value,
            Err(err) => {
                eprintln!("berry-bot runtime usage: {err}");
                return 1;
            }
        },
        None => None,
    };
    let options = UsageQueryOptions {
        roots: parse_usage_roots(&args.roots),
        since_ms,
        agents: args.agents,
    };
    let report = collect_usage(&options);
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".into())
        );
    } else {
        print!("{}", render_table(&report));
    }
    0
}

/// Resolve the `berry-importer` binary: explicit option > env > sibling of
/// the current executable > `PATH`.
pub fn resolve_importer_bin(explicit: Option<&str>) -> Option<PathBuf> {
    if let Some(bin) = explicit.map(str::trim).filter(|b| !b.is_empty()) {
        return Some(PathBuf::from(bin));
    }
    if let Some(env_bin) = std::env::var("BERRY_IMPORTER_BIN")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        return Some(PathBuf::from(env_bin));
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let sibling = dir.join("berry-importer");
        if sibling.is_file() {
            return Some(sibling);
        }
        // `target/debug/deps/test-...` → `target/debug/berry-importer`
        if let Some(grandparent) = dir.parent() {
            let candidate = grandparent.join("berry-importer");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    find_executable("berry-importer")
}

fn execute_import(args: ImportArgs) -> i32 {
    match resolve_importer_bin(args.importer_bin.as_deref()) {
        Some(bin) => match std::process::Command::new(&bin).args(&args.args).status() {
            Ok(status) => status.code().unwrap_or(1),
            Err(err) => {
                eprintln!(
                    "berry-bot runtime import: failed to run importer {}: {err}",
                    bin.display()
                );
                1
            }
        },
        None => {
            println!(
                "berry-bot runtime import delegates to `berry-bot import` (or legacy `berry-importer`).\n\
                 No `berry-importer` binary was found (pass --importer-bin <path>, set\n\
                 BERRY_IMPORTER_BIN, or build it with `cargo build -p berry-importer`).\n\
                 Arguments: {:?}",
                args.args
            );
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_usage_roots_handles_labels_and_plain_paths() {
        let roots = parse_usage_roots(&[
            "claude=/tmp/c".into(),
            "codex=/tmp/x".into(),
            "/tmp/auto".into(),
            "weird=dir/with=eq".into(),
        ]);
        assert_eq!(
            roots,
            vec![
                ("claude".to_string(), PathBuf::from("/tmp/c")),
                ("codex".to_string(), PathBuf::from("/tmp/x")),
                ("auto".to_string(), PathBuf::from("/tmp/auto")),
                ("auto".to_string(), PathBuf::from("weird=dir/with=eq")),
            ]
        );
    }

    #[test]
    fn resolve_importer_bin_prefers_explicit_path() {
        assert_eq!(
            resolve_importer_bin(Some("/opt/bin/berry-importer")),
            Some(PathBuf::from("/opt/bin/berry-importer"))
        );
    }
}
