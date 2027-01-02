//! H-18 `berry-bot runtime doctor`: environment / configuration diagnostics.
//!
//! Checks (never printing the token value):
//! - `agent`: the configured agent spec parses and its executable exists
//!   (absolute/path or found on `PATH`);
//! - `hub`: hub URL configured (CLI `--hub`, `BERRY_HUB_URL`, or stored auth)
//!   and a TCP connect to host:port succeeds within `--timeout-ms`;
//! - `token`: runner token configured (CLI `--token`, `BERRY_RUNNER_TOKEN`,
//!   `BERRY_HUB_TOKEN`, or stored auth) — value is never shown;
//! - `state_dir`: state directory (CLI `--state-dir`, `BERRY_RUNNER_STATE_DIR`,
//!   else `$HOME/.berry`) exists or can be created and is writable;
//! - `spool`: spool directory writable when configured;
//! - `terminal_shell`: resolved shell exists and is executable;
//! - `adapters`: agent spec parse check (`adapters_from_spec`).
//!
//! Exit code is 1 when any check is `fail`, else 0. `--json` prints a machine
//! readable report `{ok, version, checks:[{name,status,detail}]}`.
//!
//! Every setting is read from one of three places — the command line, an
//! environment, the stored auth — and the environment is a parameter
//! ([`run_doctor_with`]): [`run_doctor`] hands it the process's own.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::auth::load_auth;
use crate::state::{STATE_TTL_ENV, resolve_state_dir_or_default_with, resolve_state_ttl_ms};
use crate::util::{ALLOWED_ROOTS_ENV, TERMINAL_SHELL_ENV};

/// An environment as the doctor reads it: what a variable says, or `None`
/// when it is not set.
type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

#[derive(Debug, Clone, Default)]
pub struct DoctorOptions {
    pub hub: Option<String>,
    pub token: Option<String>,
    pub state_dir: Option<PathBuf>,
    pub agent_spec: Option<String>,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DoctorCheck {
    pub name: String,
    /// `ok` | `warn` | `fail`
    pub status: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub ok: bool,
    pub version: String,
    pub checks: Vec<DoctorCheck>,
}

impl DoctorReport {
    pub fn has_failure(&self) -> bool {
        self.checks.iter().any(|c| c.status == "fail")
    }
}

/// What `env` says for `name`, trimmed; a blank is as good as unset.
fn env_nonempty(env: Env<'_>, name: &str) -> Option<String> {
    env(name)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Parse a hub URL (`ws://`, `wss://`, `http://`, `https://`) into `host:port`.
pub fn hub_host_port(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let default_port = match scheme.to_ascii_lowercase().as_str() {
        "ws" | "http" => 80,
        "wss" | "https" => 443,
        _ => return None,
    };
    let authority = rest.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit('@').next()?;
    if authority.is_empty() {
        return None;
    }
    if authority.starts_with('[') {
        // IPv6 literal `[::1]:port`
        let end = authority.find(']')?;
        let host = &authority[..=end];
        let port = authority[end + 1..]
            .strip_prefix(':')
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap_or(default_port);
        return Some(format!("{host}:{port}"));
    }
    match authority.rsplit_once(':') {
        Some((host, port)) => {
            let port: u16 = port.parse().ok()?;
            Some(format!("{host}:{port}"))
        }
        None => Some(format!("{authority}:{default_port}")),
    }
}

/// Find an executable by path or on the process's `PATH`.
pub fn find_executable(program: &str) -> Option<PathBuf> {
    find_executable_on(program, std::env::var_os("PATH").as_deref())
}

/// [`find_executable`] with the search path handed in (`None`: nothing is
/// looked up by name).
pub fn find_executable_on(program: &str, search_path: Option<&OsStr>) -> Option<PathBuf> {
    if program.trim().is_empty() {
        return None;
    }
    let path = Path::new(program);
    if program.contains('/') {
        return is_executable(path).then(|| path.to_path_buf());
    }
    for dir in std::env::split_paths(&search_path?) {
        let candidate = dir.join(program);
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// First token (executable) of an agent spec, if it is a concrete command.
/// Declarative flavors (`dsh`, `cursor`, ...) use flavor defaults. The
/// executables of the built-in specs come from `env` as the launch reads it.
pub fn agent_spec_program(spec: &str, env: Env<'_>) -> Option<String> {
    let spec = spec.trim();
    if spec.is_empty() {
        return None;
    }
    if let Some(rest) = spec
        .strip_prefix("acp:")
        .or_else(|| spec.strip_prefix("mock:"))
    {
        return rest.split_whitespace().next().map(String::from);
    }
    if let Some(rest) = spec.strip_prefix("claude:") {
        return Some(
            rest.split_whitespace()
                .next()
                .unwrap_or("claude")
                .to_string(),
        );
    }
    if spec == "claude" {
        return Some(
            env_nonempty(env, "BERRY_CLAUDE_PATH").unwrap_or_else(|| "claude".to_string()),
        );
    }
    if let Some(rest) = spec.strip_prefix("codex:") {
        return rest.split_whitespace().next().map(String::from);
    }
    if spec == "codex" || spec.starts_with("codex ") {
        return Some(
            env_nonempty(env, "BERRY_CODEX_APP_SERVER_BIN").unwrap_or_else(|| "codex".to_string()),
        );
    }
    if let Some(rest) = spec.strip_prefix("pi:") {
        return rest.split_whitespace().next().map(String::from);
    }
    if spec == "pi" || spec.starts_with("pi ") {
        return Some(
            env_nonempty(env, "BERRY_PI_PATH")
                .or_else(|| env_nonempty(env, "BERRY_PI_COMMAND"))
                .unwrap_or_else(|| "pi".to_string()),
        );
    }
    // Declarative ACP flavor (`dsh`, `cursor`, ...): resolve its default command.
    if let Some(Ok((_flavor, argv))) = crate::flavors::match_flavor_spec(spec) {
        return argv.into_iter().next();
    }
    None
}

fn probe_writable_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let probe = dir.join(format!(
        ".doctor-probe-{}-{}",
        std::process::id(),
        crate::state::now_ms()
    ));
    std::fs::write(&probe, b"ok").map_err(|e| format!("cannot write in {}: {e}", dir.display()))?;
    let _ = std::fs::remove_file(&probe);
    Ok(())
}

fn resolved_terminal_shell(env: Env<'_>) -> String {
    env_nonempty(env, TERMINAL_SHELL_ENV)
        .or_else(|| env_nonempty(env, "SHELL"))
        .unwrap_or_else(|| "/bin/sh".to_string())
}

async fn tcp_reachable(addr: &str, timeout: Duration) -> Result<(), String> {
    match tokio::time::timeout(timeout, tokio::net::TcpStream::connect(addr)).await {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(err)) => Err(format!("connect {addr} failed: {err}")),
        Err(_) => Err(format!(
            "connect {addr} timed out after {}ms",
            timeout.as_millis()
        )),
    }
}

/// Run all doctor checks against the process's environment and build the
/// report.
pub async fn run_doctor(options: &DoctorOptions) -> DoctorReport {
    run_doctor_with(options, &|name: &str| std::env::var(name).ok()).await
}

/// [`run_doctor`] with the environment handed in: `env` says what each
/// variable is set to, or that it is not.
pub async fn run_doctor_with(options: &DoctorOptions, env: Env<'_>) -> DoctorReport {
    let mut checks = Vec::new();
    let path = env("PATH");
    let path = path.as_deref().map(OsStr::new);
    let state_dir = resolve_state_dir_or_default_with(options.state_dir.as_deref(), env);
    let stored = state_dir.as_deref().and_then(load_auth);

    // hub
    let hub_url = options
        .hub
        .clone()
        .filter(|url| !url.trim().is_empty())
        .or_else(|| env_nonempty(env, "BERRY_HUB_URL"))
        .or_else(|| stored.as_ref().map(|a| a.hub_url.clone()));
    match &hub_url {
        Some(url) => match hub_host_port(url) {
            Some(addr) => {
                let timeout = Duration::from_millis(options.timeout_ms.max(50));
                match tcp_reachable(&addr, timeout).await {
                    Ok(()) => checks.push(DoctorCheck {
                        name: "hub".into(),
                        status: "ok".into(),
                        detail: format!("{url} reachable ({addr})"),
                    }),
                    Err(err) => checks.push(DoctorCheck {
                        name: "hub".into(),
                        status: "fail".into(),
                        detail: err,
                    }),
                }
            }
            None => checks.push(DoctorCheck {
                name: "hub".into(),
                status: "fail".into(),
                detail: format!("invalid hub url `{url}`"),
            }),
        },
        None => checks.push(DoctorCheck {
            name: "hub".into(),
            status: "warn".into(),
            detail: "no hub configured (--hub / BERRY_HUB_URL / auth login)".into(),
        }),
    }

    // token (presence only — never print the value)
    let token_source = if options
        .token
        .as_deref()
        .map(|t| !t.trim().is_empty())
        .unwrap_or(false)
    {
        Some("cli")
    } else if env_nonempty(env, "BERRY_RUNNER_TOKEN").is_some() {
        Some("env:BERRY_RUNNER_TOKEN")
    } else if env_nonempty(env, "BERRY_HUB_TOKEN").is_some() {
        Some("env:BERRY_HUB_TOKEN")
    } else if stored.is_some() {
        Some("auth_file")
    } else {
        None
    };
    match token_source {
        Some(source) => checks.push(DoctorCheck {
            name: "token".into(),
            status: "ok".into(),
            detail: format!("configured ({source})"),
        }),
        None => checks.push(DoctorCheck {
            name: "token".into(),
            status: "warn".into(),
            detail: "no runtime token configured (--token / BERRY_RUNTIME_TOKEN / auth login)"
                .into(),
        }),
    }

    // state dir
    match &state_dir {
        Some(dir) => match probe_writable_dir(dir) {
            Ok(()) => checks.push(DoctorCheck {
                name: "state_dir".into(),
                status: "ok".into(),
                detail: format!("{} writable", dir.display()),
            }),
            Err(err) => checks.push(DoctorCheck {
                name: "state_dir".into(),
                status: "fail".into(),
                detail: err,
            }),
        },
        None => checks.push(DoctorCheck {
            name: "state_dir".into(),
            status: "warn".into(),
            detail: "no state dir resolvable (set BERRY_RUNNER_STATE_DIR or HOME)".into(),
        }),
    }

    // spool dir (only when configured), as the runner resolves it
    let spool_dir = crate::spool::resolve_spool_dir_with(
        None,
        options.state_dir.as_deref().or(state_dir.as_deref()),
        env,
    );
    match &spool_dir {
        Some(dir) => match probe_writable_dir(dir) {
            Ok(()) => checks.push(DoctorCheck {
                name: "spool".into(),
                status: "ok".into(),
                detail: format!("{} writable", dir.display()),
            }),
            Err(err) => checks.push(DoctorCheck {
                name: "spool".into(),
                status: "fail".into(),
                detail: err,
            }),
        },
        None => checks.push(DoctorCheck {
            name: "spool".into(),
            status: "warn".into(),
            detail: "spool disabled (no state/spool dir)".into(),
        }),
    }

    // terminal shell
    let shell = resolved_terminal_shell(env);
    match find_executable_on(&shell, path) {
        Some(path) => checks.push(DoctorCheck {
            name: "terminal_shell".into(),
            status: "ok".into(),
            detail: format!("{} -> {}", shell, path.display()),
        }),
        None => checks.push(DoctorCheck {
            name: "terminal_shell".into(),
            status: "fail".into(),
            detail: format!("shell `{shell}` not found or not executable"),
        }),
    }

    // agent spec / executable
    let spec = options
        .agent_spec
        .clone()
        .or_else(|| env_nonempty(env, "BERRY_AGENT_SPEC"))
        .unwrap_or_else(|| "claude".to_string());
    if let Err(err) = crate::adapter::adapters_from_spec(&spec) {
        checks.push(DoctorCheck {
            name: "adapters".into(),
            status: "fail".into(),
            detail: format!("agent spec `{spec}` invalid: {err}"),
        });
    } else {
        checks.push(DoctorCheck {
            name: "adapters".into(),
            status: "ok".into(),
            detail: format!("agent spec `{spec}` parses"),
        });
    }
    match agent_spec_program(&spec, env) {
        Some(program) => match find_executable_on(&program, path) {
            Some(path) => checks.push(DoctorCheck {
                name: "agent".into(),
                status: "ok".into(),
                detail: format!("{program} -> {}", path.display()),
            }),
            None => checks.push(DoctorCheck {
                name: "agent".into(),
                status: "fail".into(),
                detail: format!("agent executable `{program}` not found or not executable"),
            }),
        },
        None => checks.push(DoctorCheck {
            name: "agent".into(),
            status: "fail".into(),
            detail: format!("cannot resolve agent executable from spec `{spec}`"),
        }),
    }

    // informational hints
    if env_nonempty(env, TERMINAL_SHELL_ENV).is_none()
        && env_nonempty(env, ALLOWED_ROOTS_ENV).is_some()
    {
        checks.push(DoctorCheck {
            name: "cwd_policy".into(),
            status: "ok".into(),
            detail: "BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS is set".into(),
        });
    }
    let _ = (resolve_state_ttl_ms(None), STATE_TTL_ENV);

    let report = DoctorReport {
        ok: true,
        version: env!("CARGO_PKG_VERSION").to_string(),
        checks,
    };
    let has_failure = report.has_failure();
    DoctorReport {
        ok: !has_failure,
        ..report
    }
}

/// Render a human-readable report (never contains token values).
pub fn render_report(report: &DoctorReport) -> String {
    let mut out = String::new();
    out.push_str(&format!("berry-bot runtime {} doctor\n", report.version));
    for check in &report.checks {
        let tag = match check.status.as_str() {
            "ok" => "OK  ",
            "warn" => "WARN",
            "fail" => "FAIL",
            _ => "?   ",
        };
        out.push_str(&format!("[{tag}] {}: {}\n", check.name, check.detail));
    }
    out.push_str(if report.ok {
        "result: ok\n"
    } else {
        "result: failure\n"
    });
    out
}

/// Render JSON for `--json`.
pub fn render_report_json(report: &DoctorReport) -> String {
    serde_json::to_string_pretty(report).unwrap_or_else(|_| "{}".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "berry-runner-doctor-{tag}-{}-{nanos:x}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fake_executable(dir: &Path, name: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, "#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        path
    }

    /// An environment of just the named variables. What this test binary
    /// inherited — on a developer's machine a running runner's `BERRY_*` —
    /// is not what a test is about.
    fn with<'a>(names: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name: &str| {
            names
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.to_string())
        }
    }

    fn status<'a>(report: &'a DoctorReport, name: &str) -> &'a str {
        &report
            .checks
            .iter()
            .find(|check| check.name == name)
            .unwrap_or_else(|| panic!("no `{name}` check in {report:?}"))
            .status
    }

    fn detail<'a>(report: &'a DoctorReport, name: &str) -> &'a str {
        &report
            .checks
            .iter()
            .find(|check| check.name == name)
            .unwrap_or_else(|| panic!("no `{name}` check in {report:?}"))
            .detail
    }

    #[test]
    fn hub_host_port_parsing() {
        assert_eq!(
            hub_host_port("ws://127.0.0.1:8787/ws/v1/runner").as_deref(),
            Some("127.0.0.1:8787")
        );
        assert_eq!(
            hub_host_port("wss://hub.example.com/ws/v1/runner").as_deref(),
            Some("hub.example.com:443")
        );
        assert_eq!(
            hub_host_port("ws://user@host:9000/x").as_deref(),
            Some("host:9000")
        );
        assert_eq!(
            hub_host_port("ws://[::1]:8000/x").as_deref(),
            Some("[::1]:8000")
        );
        assert_eq!(hub_host_port("ftp://x"), None);
        assert_eq!(hub_host_port("not a url"), None);
    }

    #[tokio::test]
    async fn doctor_reports_reachable_hub_and_clean_output() {
        let dir = temp_dir("ok");
        let bin = fake_executable(&dir, "fake-agent");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let accept = tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                drop(stream);
            }
        });
        let options = DoctorOptions {
            hub: Some(format!("ws://{addr}/ws/v1/runner")),
            token: Some("s3cret-token-value".into()),
            state_dir: Some(dir.join("state")),
            agent_spec: Some(format!("acp:{}", bin.display())),
            timeout_ms: 1000,
        };
        let report = run_doctor_with(&options, &with(&[])).await;
        assert!(report.ok, "{report:?}");
        assert!(!report.has_failure());
        for check in &report.checks {
            assert_eq!(check.status, "ok", "{check:?}");
        }
        let human = render_report(&report);
        let json = render_report_json(&report);
        assert!(!human.contains("s3cret-token-value"), "{human}");
        assert!(!json.contains("s3cret-token-value"), "{json}");
        assert!(human.contains("[OK  ] hub:"));
        let parsed: DoctorReport = serde_json::from_str(&json).unwrap();
        assert!(parsed.ok);
        assert!(
            parsed
                .checks
                .iter()
                .any(|c| c.name == "agent" && c.status == "ok")
        );
        let _ = accept.await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn doctor_fails_for_unreachable_hub_and_missing_agent() {
        let dir = temp_dir("fail");
        let options = DoctorOptions {
            // Port 1 on loopback is not listening (and tests are unprivileged).
            hub: Some("ws://127.0.0.1:1/ws/v1/runner".to_string()),
            token: None,
            state_dir: Some(dir.join("state")),
            agent_spec: Some(format!("acp:{}", dir.join("missing-agent").display())),
            timeout_ms: 250,
        };
        let report = run_doctor_with(&options, &with(&[])).await;
        assert!(!report.ok);
        assert!(report.has_failure());
        assert_eq!(status(&report, "hub"), "fail");
        assert_eq!(status(&report, "agent"), "fail");
        // Nothing and nobody said where the hub is or what the token is.
        assert_eq!(status(&report, "token"), "warn");
        assert_eq!(status(&report, "state_dir"), "ok");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn doctor_accepts_auth_file_and_never_prints_token() {
        let dir = temp_dir("auth");
        let bin = fake_executable(&dir, "fake-agent");
        let state = dir.join("state");
        crate::auth::save_auth(&state, "ws://127.0.0.1:1/ws/v1/runner", "tok-from-auth").unwrap();
        let report = run_doctor_with(
            &DoctorOptions {
                hub: None,
                token: None,
                state_dir: Some(state),
                agent_spec: Some(format!("acp:{}", bin.display())),
                timeout_ms: 150,
            },
            &with(&[]),
        )
        .await;
        assert_eq!(status(&report, "token"), "ok");
        assert_eq!(detail(&report, "token"), "configured (auth_file)");
        // The hub comes from the stored auth too, and is probed.
        assert!(detail(&report, "hub").contains("127.0.0.1:1"), "{report:?}");
        let all = render_report(&report) + &render_report_json(&report);
        assert!(!all.contains("tok-from-auth"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The hub and the token are taken from the command line, then the
    /// environment, then the stored auth — in that order, and a blank
    /// environment value is no value. None of the token values is printed.
    #[tokio::test]
    async fn doctor_says_where_the_hub_and_the_token_come_from() {
        let dir = temp_dir("sources");
        let bin = fake_executable(&dir, "fake-agent");
        let state = dir.join("state");
        crate::auth::save_auth(&state, "ws://127.0.0.1:1/ws/v1/runner", "tok-from-auth").unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let reachable = format!("ws://{}/ws/v1/runner", listener.local_addr().unwrap());
        // Answered for as long as the test runs: the hub is probed more than once.
        let _accept = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                drop(stream);
            }
        });
        let mut options = DoctorOptions {
            hub: None,
            token: None,
            state_dir: Some(state),
            agent_spec: Some(format!("acp:{}", bin.display())),
            timeout_ms: 1000,
        };
        let secrets = [
            "tok-from-auth",
            "tok-from-runner-env",
            "tok-from-hub-env",
            "tok-from-cli",
        ];

        // The environment over the stored auth, for both.
        let hub_and_token = [
            ("BERRY_HUB_URL", reachable.as_str()),
            ("BERRY_RUNNER_TOKEN", "tok-from-runner-env"),
        ];
        let env = with(&hub_and_token);
        let report = run_doctor_with(&options, &env).await;
        assert_eq!(
            detail(&report, "token"),
            "configured (env:BERRY_RUNNER_TOKEN)"
        );
        assert_eq!(status(&report, "hub"), "ok", "{report:?}");
        assert!(detail(&report, "hub").starts_with(&reachable), "{report:?}");
        assert!(!render_report_json(&report).contains("tok-from-auth"));

        // The older name of the token in the environment.
        let older_name = [("BERRY_HUB_TOKEN", " tok-from-hub-env ")];
        let report = run_doctor_with(&options, &with(&older_name)).await;
        assert_eq!(detail(&report, "token"), "configured (env:BERRY_HUB_TOKEN)");

        // The command line over the environment; a blank on the command
        // line is no answer and loses to nothing.
        options.token = Some("tok-from-cli".into());
        options.hub = Some("  ".into());
        let report = run_doctor_with(&options, &with(&hub_and_token)).await;
        assert_eq!(detail(&report, "token"), "configured (cli)");
        assert!(detail(&report, "hub").starts_with(&reachable), "{report:?}");

        // The stored auth once the environment says nothing.
        let report = run_doctor_with(&options, &with(&[])).await;
        assert!(detail(&report, "hub").contains("127.0.0.1:1"), "{report:?}");

        // A blank environment value is as good as an unset one.
        options.token = None;
        options.hub = None;
        let report = run_doctor_with(&options, &with(&[("BERRY_RUNNER_TOKEN", " ")])).await;
        assert_eq!(detail(&report, "token"), "configured (auth_file)");

        let nothing = DoctorOptions {
            state_dir: Some(dir.join("empty-state")),
            agent_spec: Some(format!("acp:{}", bin.display())),
            timeout_ms: 250,
            ..DoctorOptions::default()
        };
        let report = run_doctor_with(&nothing, &with(&[])).await;
        assert_eq!(status(&report, "token"), "warn");
        assert_eq!(status(&report, "hub"), "warn", "{report:?}");
        for report in [
            report,
            run_doctor_with(&options, &with(&[])).await,
            run_doctor_with(
                &nothing,
                &with(&[("BERRY_RUNNER_TOKEN", "tok-from-runner-env")]),
            )
            .await,
        ] {
            let all = render_report(&report) + &render_report_json(&report);
            for secret in secrets {
                assert!(!all.contains(secret), "{all}");
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What the doctor says of the state and the spool directory.
    type DirectorySaying = (String, String, String, String);

    async fn directories_of(
        agent_spec: &str,
        state_dir: Option<PathBuf>,
        env: &dyn Fn(&str) -> Option<String>,
    ) -> DirectorySaying {
        let options = DoctorOptions {
            hub: Some("ws://127.0.0.1:1/ws/v1/runner".to_string()),
            token: Some("tok".into()),
            state_dir,
            agent_spec: Some(agent_spec.to_string()),
            timeout_ms: 50,
        };
        let report = run_doctor_with(&options, env).await;
        (
            status(&report, "state_dir").to_string(),
            detail(&report, "state_dir").to_string(),
            status(&report, "spool").to_string(),
            detail(&report, "spool").to_string(),
        )
    }

    /// The directories are resolved as the runner resolves them: the command
    /// line, then the environment, then `$HOME` — and the spool has an
    /// environment name of its own that the state directory does not silence.
    #[tokio::test]
    async fn doctor_finds_the_directories_as_the_runner_does() {
        let dir = temp_dir("dirs");
        let bin = fake_executable(&dir, "fake-agent");
        let agent_spec = format!("acp:{}", bin.display());
        let nothing = with(&[]);
        // What a check says of a directory it could write in.
        let writable = |path: &Path| format!("{} writable", path.display());
        let home = dir.join("home");
        let _ = std::fs::create_dir_all(&home);
        let from_home = home.join(crate::state::DEFAULT_STATE_DIR_NAME);

        // The command line: the state directory, and the spool under it.
        let cli_state = dir.join("cli-state");
        let (state, state_detail, spool, spool_detail) =
            directories_of(&agent_spec, Some(cli_state.clone()), &nothing).await;
        assert_eq!((state.as_str(), spool.as_str()), ("ok", "ok"));
        assert_eq!(state_detail, writable(&cli_state));
        assert_eq!(spool_detail, writable(&cli_state.join("spool")));

        // The environment's state directory, and `$HOME` without it.
        let env_state = dir.join("env-state");
        let named = [("BERRY_RUNNER_STATE_DIR", env_state.to_str().unwrap())];
        let env = with(&named);
        let (_, state_detail, spool, spool_detail) = directories_of(&agent_spec, None, &env).await;
        assert_eq!(spool, "ok");
        assert_eq!(state_detail, writable(&env_state));
        assert_eq!(spool_detail, writable(&env_state.join("spool")));
        // With no state directory named, `$HOME/.berry-runner`.
        let named = [("HOME", home.to_str().unwrap())];
        let env = with(&named);
        let (state, state_detail, spool, spool_detail) =
            directories_of(&agent_spec, None, &env).await;
        assert_eq!((state.as_str(), spool.as_str()), ("ok", "ok"));
        assert_eq!(state_detail, writable(&from_home));
        assert_eq!(spool_detail, writable(&from_home.join("spool")));

        // The spool's own name in the environment outranks both.
        let env_spool = dir.join("elsewhere");
        let named = [
            ("BERRY_RUNNER_SPOOL_DIR", env_spool.to_str().unwrap()),
            ("BERRY_RUNNER_STATE_DIR", env_state.to_str().unwrap()),
        ];
        let env = with(&named);
        let (_, state_detail, spool, spool_detail) = directories_of(&agent_spec, None, &env).await;
        assert_eq!(spool, "ok");
        assert_eq!(state_detail, writable(&env_state));
        assert_eq!(spool_detail, writable(&env_spool));
        let (_, _, spool, spool_detail) = directories_of(&agent_spec, Some(cli_state), &env).await;
        assert_eq!(spool, "ok");
        assert_eq!(spool_detail, writable(&env_spool));

        // No `HOME`, no state directory, no spool: said so, and no failure.
        let (state, _, spool, _) = directories_of(&agent_spec, None, &nothing).await;
        assert_eq!((state.as_str(), spool.as_str()), ("warn", "warn"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn agent_spec_program_resolution() {
        let nothing = with(&[]);
        assert_eq!(
            agent_spec_program("acp:my-bin --flag", &nothing).as_deref(),
            Some("my-bin")
        );
        assert_eq!(
            agent_spec_program("mock:/bin/echo hi", &nothing).as_deref(),
            Some("/bin/echo")
        );
        assert_eq!(
            agent_spec_program("claude:/opt/claude -x", &nothing).as_deref(),
            Some("/opt/claude")
        );
        assert_eq!(
            agent_spec_program("codex:/opt/codex app-server", &nothing).as_deref(),
            Some("/opt/codex")
        );
        assert_eq!(
            agent_spec_program("pi:/opt/pi --mode rpc", &nothing).as_deref(),
            Some("/opt/pi")
        );
        // The built-in specs take their executable from the environment.
        let env = with(&[
            ("BERRY_CLAUDE_PATH", "/opt/claude-env"),
            ("BERRY_CODEX_APP_SERVER_BIN", "/opt/codex-env"),
            ("BERRY_PI_COMMAND", "/opt/pi-env"),
        ]);
        assert_eq!(
            agent_spec_program("claude", &env).as_deref(),
            Some("/opt/claude-env")
        );
        assert_eq!(
            agent_spec_program("codex app-server", &env).as_deref(),
            Some("/opt/codex-env")
        );
        assert_eq!(
            agent_spec_program("pi", &env).as_deref(),
            Some("/opt/pi-env")
        );
        assert_eq!(
            agent_spec_program("claude", &nothing).as_deref(),
            Some("claude")
        );
        // A path spelled out is not looked up in the environment.
        assert_eq!(
            agent_spec_program("claude:/opt/claude", &env).as_deref(),
            Some("/opt/claude")
        );
        assert!(agent_spec_program("dsh", &nothing).is_some());
        assert_eq!(agent_spec_program("", &nothing).as_deref(), None);
    }
}
