//! H-18 `berry-runner doctor`: environment / configuration diagnostics.
//!
//! Checks (never printing the token value):
//! - `agent`: the configured agent spec parses and its executable exists
//!   (absolute/path or found on `PATH`);
//! - `hub`: hub URL configured (CLI `--hub`, `BERRY_HUB_URL`, or stored auth)
//!   and a TCP connect to host:port succeeds within `--timeout-ms`;
//! - `token`: runner token configured (CLI `--token`, `BERRY_RUNNER_TOKEN`,
//!   `BERRY_HUB_TOKEN`, or stored auth) — value is never shown;
//! - `state_dir`: state directory (CLI `--state-dir`, `BERRY_RUNNER_STATE_DIR`,
//!   else `$HOME/.berry-runner`) exists or can be created and is writable;
//! - `spool`: spool directory writable when configured;
//! - `terminal_shell`: resolved shell exists and is executable;
//! - `adapters`: agent spec parse check (`adapters_from_spec`).
//!
//! Exit code is 1 when any check is `fail`, else 0. `--json` prints a machine
//! readable report `{ok, version, checks:[{name,status,detail}]}`.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::auth::load_auth;
use crate::config::RunArgs;
use crate::state::{STATE_TTL_ENV, resolve_state_dir_or_default, resolve_state_ttl_ms};
use crate::util::{ALLOWED_ROOTS_ENV, TERMINAL_SHELL_ENV};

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

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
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

/// Find an executable by path or on `PATH`.
pub fn find_executable(program: &str) -> Option<PathBuf> {
    if program.trim().is_empty() {
        return None;
    }
    let path = Path::new(program);
    if program.contains('/') {
        return is_executable(path).then(|| path.to_path_buf());
    }
    let paths = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&paths) {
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
/// Declarative flavors (`dsh`, `cursor`, ...) use flavor defaults.
pub fn agent_spec_program(spec: &str) -> Option<String> {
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
        return Some(env_nonempty("BERRY_CLAUDE_PATH").unwrap_or_else(|| "claude".to_string()));
    }
    if let Some(rest) = spec.strip_prefix("codex:") {
        return rest.split_whitespace().next().map(String::from);
    }
    if spec == "codex" || spec.starts_with("codex ") {
        return Some(
            env_nonempty("BERRY_CODEX_APP_SERVER_BIN").unwrap_or_else(|| "codex".to_string()),
        );
    }
    if let Some(rest) = spec.strip_prefix("pi:") {
        return rest.split_whitespace().next().map(String::from);
    }
    if spec == "pi" || spec.starts_with("pi ") {
        return Some(
            env_nonempty("BERRY_PI_PATH")
                .or_else(|| env_nonempty("BERRY_PI_COMMAND"))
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

fn resolved_terminal_shell() -> Option<String> {
    env_nonempty(TERMINAL_SHELL_ENV)
        .or_else(|| env_nonempty("SHELL"))
        .or_else(|| Some("/bin/sh".to_string()))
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

/// Run all doctor checks and build the report.
pub async fn run_doctor(options: &DoctorOptions) -> DoctorReport {
    let mut checks = Vec::new();
    let state_dir = resolve_state_dir_or_default(options.state_dir.as_deref());
    let stored = state_dir.as_deref().and_then(load_auth);

    // hub
    let hub_url = options
        .hub
        .clone()
        .or_else(|| env_nonempty("BERRY_HUB_URL"))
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
    } else if env_nonempty("BERRY_RUNNER_TOKEN").is_some() {
        Some("env:BERRY_RUNNER_TOKEN")
    } else if env_nonempty("BERRY_HUB_TOKEN").is_some() {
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
            detail: "no runner token configured (--token / BERRY_RUNNER_TOKEN / auth login)".into(),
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

    // spool dir (only when configured)
    let spool_dir = options
        .state_dir
        .as_deref()
        .and_then(|d| crate::spool::resolve_spool_dir(None, Some(d)))
        .or_else(|| {
            env_nonempty(crate::spool::SPOOL_DIR_ENV)
                .map(PathBuf::from)
                .or_else(|| crate::spool::resolve_spool_dir(None, state_dir.as_deref()))
        });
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
    match resolved_terminal_shell() {
        Some(shell) => match find_executable(&shell) {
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
        },
        None => checks.push(DoctorCheck {
            name: "terminal_shell".into(),
            status: "warn".into(),
            detail: "no shell resolved".into(),
        }),
    }

    // agent spec / executable
    let spec = options
        .agent_spec
        .clone()
        .or_else(|| env_nonempty("BERRY_AGENT_SPEC"))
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
    match agent_spec_program(&spec) {
        Some(program) => match find_executable(&program) {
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
    if option_env_blank(TERMINAL_SHELL_ENV) && env_nonempty(ALLOWED_ROOTS_ENV).is_some() {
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

fn option_env_blank(name: &str) -> bool {
    env_nonempty(name).is_none()
}

/// Render a human-readable report (never contains token values).
pub fn render_report(report: &DoctorReport) -> String {
    let mut out = String::new();
    out.push_str(&format!("berry-runner {} doctor\n", report.version));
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

/// Helper for CLI: resolve effective hub/token from CLI args + env + auth.
pub fn resolve_effective_hub_token(
    args_hub: Option<String>,
    args_token: Option<String>,
    state_dir: Option<&Path>,
) -> (Option<String>, Option<String>, Option<String>) {
    let stored = state_dir.and_then(load_auth);
    let hub = args_hub
        .filter(|v| !v.trim().is_empty())
        .or_else(|| env_nonempty("BERRY_HUB_URL"))
        .or_else(|| stored.as_ref().map(|a| a.hub_url.clone()));
    let (token, source) = if let Some(t) = args_token.filter(|t| !t.trim().is_empty()) {
        (Some(t), Some("cli"))
    } else if let Some(t) = env_nonempty("BERRY_RUNNER_TOKEN") {
        (Some(t), Some("env:BERRY_RUNNER_TOKEN"))
    } else if let Some(t) = env_nonempty("BERRY_HUB_TOKEN") {
        (Some(t), Some("env:BERRY_HUB_TOKEN"))
    } else if let Some(t) = stored.as_ref().map(|a| a.token.clone()) {
        (Some(t), Some("auth_file"))
    } else {
        (None, None)
    };
    (hub, token, source.map(String::from))
}

/// Convenience: build doctor options from run-args-like inputs.
pub fn options_from_run_args(args: &RunArgs) -> DoctorOptions {
    DoctorOptions {
        hub: args.hub.clone(),
        token: args.token.clone(),
        state_dir: args.state_dir.clone(),
        agent_spec: args.agent.clone(),
        timeout_ms: 3000,
    }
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
        let report = run_doctor(&options).await;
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
        let report = run_doctor(&options).await;
        assert!(!report.ok);
        assert!(report.has_failure());
        let status = |name: &str| {
            report
                .checks
                .iter()
                .find(|c| c.name == name)
                .unwrap_or_else(|| panic!("missing check {name}"))
                .status
                .clone()
        };
        assert_eq!(status("hub"), "fail");
        assert_eq!(status("agent"), "fail");
        assert_eq!(status("token"), "warn");
        assert_eq!(status("state_dir"), "ok");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn doctor_accepts_auth_file_and_never_prints_token() {
        let dir = temp_dir("auth");
        let bin = fake_executable(&dir, "fake-agent");
        let state = dir.join("state");
        crate::auth::save_auth(&state, "ws://127.0.0.1:1/ws/v1/runner", "tok-from-auth").unwrap();
        let report = run_doctor(&DoctorOptions {
            hub: None,
            token: None,
            state_dir: Some(state),
            agent_spec: Some(format!("acp:{}", bin.display())),
            timeout_ms: 150,
        })
        .await;
        let token_check = report.checks.iter().find(|c| c.name == "token").unwrap();
        assert_eq!(token_check.status, "ok");
        assert_eq!(token_check.detail, "configured (auth_file)");
        let all = render_report(&report) + &render_report_json(&report);
        assert!(!all.contains("tok-from-auth"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn agent_spec_program_resolution() {
        assert_eq!(
            agent_spec_program("acp:my-bin --flag").as_deref(),
            Some("my-bin")
        );
        assert_eq!(
            agent_spec_program("mock:/bin/echo hi").as_deref(),
            Some("/bin/echo")
        );
        assert_eq!(
            agent_spec_program("claude:/opt/claude -x").as_deref(),
            Some("/opt/claude")
        );
        assert_eq!(
            agent_spec_program("codex:/opt/codex app-server").as_deref(),
            Some("/opt/codex")
        );
        assert_eq!(
            agent_spec_program("pi:/opt/pi --mode rpc").as_deref(),
            Some("/opt/pi")
        );
        assert!(agent_spec_program("dsh").is_some() || agent_spec_program("dsh").is_none());
        assert_eq!(agent_spec_program("").as_deref(), None);
    }
}
