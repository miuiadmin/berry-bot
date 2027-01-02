//! `2.2-W0-12`: the unified `berry-bot` binary routes its roles by subcommand.
//! No database / network is touched: only version, help and parse-error paths.

use std::process::Command;

fn run(args: &[&str]) -> (i32, String, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_berry-bot"))
        .args(args)
        .output()
        .expect("run berry-bot");
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

#[test]
fn version_prints_unified_build_stamp_json() {
    let (code, stdout, stderr) = run(&["version"]);
    assert_eq!(code, 0, "{stderr}");
    let value: serde_json::Value = serde_json::from_str(&stdout).expect("JSON build stamp");
    assert_eq!(value["version"], env!("CARGO_PKG_VERSION"));
    assert!(value["channel"].is_string(), "{value}");
}

#[test]
fn help_lists_the_unified_roles_without_the_old_runner_name() {
    let (code, stdout, _) = run(&["--help"]);
    assert_eq!(code, 0);
    assert!(stdout.contains("berry-bot hub"), "{stdout}");
    assert!(stdout.contains("berry-bot runtime"), "{stdout}");
    assert!(stdout.contains("berry-bot import"), "{stdout}");
    assert!(!stdout.contains("runner"), "{stdout}");
}

#[test]
fn cli_and_importer_commands_dispatch_through_berry_bot() {
    let (code, stdout, stderr) = run(&["plugin", "validate", "--help"]);
    assert_eq!(code, 0, "cli help stderr: {stderr}");
    assert!(
        stdout.contains("validate") || stdout.contains("Usage"),
        "{stdout}"
    );
    let (code, stdout, stderr) = run(&["import", "--help"]);
    assert_eq!(code, 0, "importer help stderr: {stderr}");
    assert!(stdout.contains("Usage"), "{stdout}");
    assert!(stdout.contains("legacy"), "{stdout}");
}

#[test]
fn send_subcommand_dispatches_through_berry_bot() {
    let (code, stdout, stderr) = run(&["send", "--help"]);
    assert_eq!(code, 0, "send help stderr: {stderr}");
    assert!(stdout.contains("--as"), "{stdout}");
    assert!(stdout.contains("--session"), "{stdout}");
    assert!(stdout.contains("--ttl"), "{stdout}");
    assert!(stdout.contains("--no-poster"), "{stdout}");
}

#[test]
fn runtime_version_reports_berry_bot_runtime_name() {
    let (code, stdout, stderr) = run(&["runtime", "version"]);
    assert_eq!(code, 0, "{stderr}");
    assert!(stdout.starts_with("berry-bot runtime "), "{stdout}");
    let (code, stdout, _) = run(&["runtime", "version", "--json"]);
    assert_eq!(code, 0);
    let value: serde_json::Value = serde_json::from_str(&stdout).expect("runtime version JSON");
    assert_eq!(value["name"], "berry-bot-runtime");
}
