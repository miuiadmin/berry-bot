//! Which machine id this runner reports to the hub.
//!
//! Sessions belong to the machine id their runner reported when they were
//! created, so a runner taking over from an old Berry installation on this
//! machine has to keep reporting that id, or every session the old runner
//! made is left pointing at a machine that never comes online. The id is
//! resolved in this order:
//!
//! 1. `--machine-id`
//! 2. `BERRY_MACHINE_ID`
//! 3. The old installation's own id: `settings.json` → `machineId`, then
//!    `runner.state.json` → `startedWithMachineId`; looked up in `BERRY_HOME`,
//!    `~/.berry-bot` and `~/.hapi` (the name before the rename)
//! 4. This machine's host name
//!
//! An id given explicitly has to be valid as it stands. One found in an old
//! installation is skipped when it is not. A host name is made valid, and a
//! host name with nothing usable in it is an error rather than a substitute
//! that two machines could end up sharing.
//!
//! The hub routes by machine id alone, so two runners on one machine id can
//! never divide the sessions between them: whichever connected last gets
//! every prompt, for sessions the other one may be holding open. [`check_no_legacy_runner`]
//! therefore refuses to start beside a running old runner under the same id.

use std::path::{Path, PathBuf};

use serde_json::Value;

/// Longest machine id the hub's store accepts.
pub const MAX_LEN: usize = 64;
/// Set to `1` to start even though the old runner is running under the same id.
pub const ALLOW_LEGACY_RUNNER_ENV: &str = "BERRY_RUNNER_ALLOW_LEGACY_RUNNER";

/// Letters, digits, `.`, `_` and `-`, 1–64 of them: safe as a store key and
/// in a URL path.
pub fn is_valid(id: &str) -> bool {
    let len = id.chars().count();
    (1..=MAX_LEN).contains(&len)
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// A resolved machine id and where it came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachineId {
    pub id: String,
    pub source: MachineIdSource,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MachineIdSource {
    Cli,
    Env,
    /// An old installation's `settings.json` or `runner.state.json`.
    Legacy(PathBuf),
    Hostname,
}

impl MachineIdSource {
    /// How the id was found, for the startup log.
    pub fn describe(&self) -> String {
        match self {
            MachineIdSource::Cli => "--machine-id".to_string(),
            MachineIdSource::Env => "BERRY_MACHINE_ID".to_string(),
            MachineIdSource::Legacy(dir) => format!("the old installation in {}", dir.display()),
            MachineIdSource::Hostname => "this machine's host name".to_string(),
        }
    }
}

/// Directories an old Berry installation may live in, nearest override first.
pub fn legacy_home_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = non_blank_env("BERRY_HOME") {
        dirs.push(PathBuf::from(home));
    }
    if let Some(home) = non_blank_env("HOME") {
        dirs.push(PathBuf::from(&home).join(".berry-bot"));
        dirs.push(PathBuf::from(home).join(".hapi"));
    }
    dirs
}

/// Resolve the machine id from the process's own CLI args and environment.
pub fn resolve(cli: Option<&str>, env: Option<&str>) -> Result<MachineId, String> {
    resolve_in(cli, env, &legacy_home_dirs(), os_hostname().as_deref())
}

/// [`resolve`] over given candidates, so the order can be tested without
/// touching the environment.
pub fn resolve_in(
    cli: Option<&str>,
    env: Option<&str>,
    legacy_dirs: &[PathBuf],
    hostname: Option<&str>,
) -> Result<MachineId, String> {
    if let Some(raw) = cli.map(str::trim).filter(|raw| !raw.is_empty()) {
        return validate_explicit(raw, "--machine-id").map(|id| MachineId {
            id,
            source: MachineIdSource::Cli,
        });
    }
    if let Some(raw) = env.map(str::trim).filter(|raw| !raw.is_empty()) {
        return validate_explicit(raw, "BERRY_MACHINE_ID").map(|id| MachineId {
            id,
            source: MachineIdSource::Env,
        });
    }
    for dir in legacy_dirs {
        if let Some(id) = legacy_id_in(dir).filter(|id| is_valid(id)) {
            return Ok(MachineId {
                id,
                source: MachineIdSource::Legacy(dir.clone()),
            });
        }
    }
    let Some(host) = hostname.map(str::trim).filter(|host| !host.is_empty()) else {
        return Err(
            "could not determine this machine's host name; pass --machine-id (or BERRY_MACHINE_ID)"
                .to_string(),
        );
    };
    from_hostname(host).map(|id| MachineId {
        id,
        source: MachineIdSource::Hostname,
    }).ok_or_else(|| {
        format!(
            "this machine's host name `{host}` has nothing usable as a machine id; pass --machine-id (or BERRY_MACHINE_ID)"
        )
    })
}

/// Make a host name valid as a machine id: every run of characters that
/// cannot be used becomes one `-`; leading and trailing `-`/`.` are dropped.
/// `None` when nothing usable is left.
pub fn from_hostname(host: &str) -> Option<String> {
    let mut id = String::with_capacity(host.len());
    for ch in host.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            id.push(ch);
        } else if ch == '.' {
            if !id.is_empty() && !id.ends_with(['.', '-']) {
                id.push('.');
            }
        } else if !id.is_empty() && !id.ends_with('-') {
            id.push('-');
        }
    }
    let taken: String = id.trim_matches(['.', '-']).chars().take(MAX_LEN).collect();
    let id = taken.trim_matches(['.', '-']).to_string();
    (!id.is_empty()).then_some(id)
}

fn validate_explicit(raw: &str, name: &str) -> Result<String, String> {
    if is_valid(raw) {
        Ok(raw.to_string())
    } else {
        Err(format!(
            "invalid {name}: `{raw}`; use 1-{MAX_LEN} characters from letters, digits, `.`, `_` and `-`"
        ))
    }
}

fn non_blank_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn non_blank_string(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn read_json(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

/// The machine id an old installation in `dir` used, when it has one.
/// `settings.json` is where the old runner kept it; `startedWithMachineId` in
/// the runner state is the id its last run started with, for an installation
/// whose settings were lost.
fn legacy_id_in(dir: &Path) -> Option<String> {
    let settings = read_json(&dir.join("settings.json"));
    let state = read_json(&dir.join("runner.state.json"));
    settings
        .as_ref()
        .and_then(|value| non_blank_string(value, "machineId"))
        .or_else(|| {
            state
                .as_ref()
                .and_then(|value| non_blank_string(value, "startedWithMachineId"))
        })
}

fn os_hostname() -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: `buf` is valid for writes of its full length and `gethostname`
    // never writes more than that, always NUL-terminating.
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) };
    if rc != 0 {
        return None;
    }
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    Some(String::from_utf8_lossy(&buf[..end]).into_owned())
}

/// An old Berry runner that is still running on this machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyRunner {
    pub pid: i64,
    pub state_file: PathBuf,
}

/// The old runner running under `machine_id`, if there is one: the runner
/// state names that id and its process is alive.
pub fn running_legacy_runner(machine_id: &str, legacy_dirs: &[PathBuf]) -> Option<LegacyRunner> {
    legacy_dirs.iter().find_map(|dir| {
        let state_file = dir.join("runner.state.json");
        let state = read_json(&state_file)?;
        // A runner state from before it recorded the id it started with
        // belongs to whatever the settings next to it name.
        let started_with =
            non_blank_string(&state, "startedWithMachineId").or_else(|| legacy_id_in(dir));
        if started_with.as_deref() != Some(machine_id) {
            return None;
        }
        let pid = state.get("pid")?.as_i64()?;
        process_alive(pid).then_some(LegacyRunner { pid, state_file })
    })
}

fn process_alive(pid: i64) -> bool {
    // A pid outside this range would be read as a process group (`<= 0`) or
    // wrap; it is not a process to find.
    if !(1..=i32::MAX as i64).contains(&pid) {
        return false;
    }
    // SAFETY: signal 0 sends nothing; it only checks that the process exists.
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Refuse to run beside the old Berry runner under the same machine id.
///
/// The hub routes by machine id alone, so with both running every other
/// reconnect would hand all of the machine's prompts to the other runner, for
/// sessions it may be holding open. `BERRY_RUNNER_ALLOW_LEGACY_RUNNER=1`
/// starts anyway.
pub fn check_no_legacy_runner(machine_id: &str) -> Result<(), String> {
    if std::env::var(ALLOW_LEGACY_RUNNER_ENV).is_ok_and(|v| matches!(v.trim(), "1" | "true")) {
        return Ok(());
    }
    match running_legacy_runner(machine_id, &legacy_home_dirs()) {
        None => Ok(()),
        Some(runner) => Err(format!(
            "the old Berry runner is still running on this machine (pid {}) under machine id {machine_id}; two runners must not share one machine id. Stop it first, or start this runner with another --machine-id. If it is not running, remove the stale `pid` from {} — or set {ALLOW_LEGACY_RUNNER_ENV}=1 to start anyway.",
            runner.pid,
            runner.state_file.display()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempHome(PathBuf);

    impl TempHome {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "berry-runner-machine-id-{tag}-{}-{:x}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            std::fs::create_dir_all(&dir).expect("create temp home");
            Self(dir)
        }

        fn path(&self) -> PathBuf {
            self.0.clone()
        }

        fn write(&self, name: &str, body: &str) {
            std::fs::write(self.0.join(name), body).expect("write file");
        }
    }

    impl Drop for TempHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const HOME_ID: &str = "9713add0-7d5f-40cd-bf84-29583121c5d0";
    const OTHER_ID: &str = "03b67e4e-e9b4-4ad5-9b77-87041e02f7f6";

    fn hostname() -> Option<&'static str> {
        Some("MIUIMacBook-Pro")
    }

    #[test]
    fn an_explicit_id_wins_and_has_to_be_valid_as_it_stands() {
        let home = TempHome::new("explicit");
        home.write("settings.json", &format!(r#"{{"machineId":"{HOME_ID}"}}"#));
        let dirs = vec![home.path()];

        let cli = resolve_in(Some(" chosen-id "), Some("env-id"), &dirs, hostname()).unwrap();
        assert_eq!(cli.id, "chosen-id");
        assert_eq!(cli.source, MachineIdSource::Cli);

        let env = resolve_in(None, Some(" env-id "), &dirs, hostname()).unwrap();
        assert_eq!(env.id, "env-id");
        assert_eq!(env.source, MachineIdSource::Env);

        // The old installation is not consulted at all, and a blank is not an id.
        assert_eq!(
            resolve_in(Some("  "), Some(HOME_ID), &dirs, hostname())
                .unwrap()
                .id,
            HOME_ID
        );

        let err = resolve_in(Some("has space"), None, &[], hostname()).unwrap_err();
        assert!(err.contains("invalid --machine-id: `has space`"), "{err}");
        let err = resolve_in(None, Some(&"x".repeat(65)), &[], hostname()).unwrap_err();
        assert!(err.contains("invalid BERRY_MACHINE_ID"), "{err}");
        let err = resolve_in(None, Some("id/with/slash"), &[], hostname()).unwrap_err();
        assert!(err.contains("BERRY_MACHINE_ID"), "{err}");
    }

    #[test]
    fn the_old_installations_id_comes_next() {
        let berry = TempHome::new("berry");
        berry.write(
            "settings.json",
            &format!(r#"{{"machineId":"{HOME_ID}","cliApiToken":"x"}}"#),
        );
        let hapi = TempHome::new("hapi");
        hapi.write("settings.json", &format!(r#"{{"machineId":"{OTHER_ID}"}}"#));
        let dirs = vec![berry.path(), hapi.path()];

        let found = resolve_in(None, None, &dirs, hostname()).unwrap();
        assert_eq!(found.id, HOME_ID);
        assert_eq!(found.source, MachineIdSource::Legacy(berry.path()));
        assert_eq!(
            found.source.describe(),
            format!("the old installation in {}", berry.path().display())
        );

        // Without a settings file the id its last run started with is used.
        let state_only = TempHome::new("state");
        state_only.write(
            "runner.state.json",
            &format!(r#"{{"pid":4242,"startedWithMachineId":"{HOME_ID}"}}"#),
        );
        let found = resolve_in(None, None, &[state_only.path()], hostname()).unwrap();
        assert_eq!(found.id, HOME_ID);
        assert_eq!(found.source, MachineIdSource::Legacy(state_only.path()));

        // The first directory with a usable id wins; one with no id, an
        // unreadable file or an unusable id is passed over.
        let empty = TempHome::new("empty");
        let broken = TempHome::new("broken");
        broken.write("settings.json", "{not json");
        broken.write(
            "runner.state.json",
            r#"{"startedWithMachineId":"not usable: has spaces"}"#,
        );
        let found = resolve_in(
            None,
            None,
            &[empty.path(), broken.path(), hapi.path()],
            hostname(),
        )
        .unwrap();
        assert_eq!(found.id, OTHER_ID);
        assert_eq!(found.source, MachineIdSource::Legacy(hapi.path()));
    }

    #[test]
    fn without_an_old_installation_the_host_name_is_used() {
        let home = TempHome::new("no-id");
        home.write("settings.json", r#"{"cliApiToken":"x"}"#);
        home.write("runner.state.json", r#"{"pid":4242}"#);

        let found = resolve_in(None, None, &[home.path()], Some("MIUIMacBook-Pro")).unwrap();
        assert_eq!(found.id, "MIUIMacBook-Pro");
        assert_eq!(found.source, MachineIdSource::Hostname);

        let err = resolve_in(None, None, &[], None).unwrap_err();
        assert!(
            err.contains("could not determine this machine's host name"),
            "{err}"
        );
        let err = resolve_in(None, None, &[], Some("  ")).unwrap_err();
        assert!(
            err.contains("could not determine this machine's host name"),
            "{err}"
        );
        let err = resolve_in(None, None, &[], Some("公司电脑")).unwrap_err();
        assert!(
            err.contains("host name `公司电脑` has nothing usable"),
            "{err}"
        );
    }

    #[test]
    fn a_host_name_is_made_valid() {
        assert_eq!(
            from_hostname("MIUIMacBook-Pro").as_deref(),
            Some("MIUIMacBook-Pro")
        );
        assert_eq!(from_hostname("box.local").as_deref(), Some("box.local"));
        assert_eq!(
            from_hostname("的 MacBook  Pro").as_deref(),
            Some("MacBook-Pro")
        );
        assert_eq!(from_hostname("-a..b_c-").as_deref(), Some("a.b_c"));
        assert_eq!(
            from_hostname("under_score-1.2").as_deref(),
            Some("under_score-1.2")
        );
        assert_eq!(from_hostname("..."), None);
        assert_eq!(from_hostname(""), None);
        assert_eq!(from_hostname("/"), None);

        let long = from_hostname(&format!("{}{}", "a".repeat(70), "的")).unwrap();
        assert_eq!(long.chars().count(), MAX_LEN);
        assert!(is_valid(&long));
    }

    #[test]
    fn validity_matches_the_store() {
        assert!(is_valid(HOME_ID));
        assert!(is_valid("a"));
        assert!(is_valid(&"a".repeat(64)));
        assert!(!is_valid(""));
        assert!(!is_valid(&"a".repeat(65)));
        assert!(!is_valid(" a"));
        assert!(!is_valid("a/b"));
        assert!(!is_valid("a:b"));
        assert!(!is_valid("名字"));
    }

    /// A pid that was a process a moment ago and is no longer.
    fn dead_pid() -> i64 {
        let mut child = std::process::Command::new("true")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .spawn()
            .expect("spawn a short-lived process");
        let pid = child.id() as i64;
        child.wait().expect("reap the short-lived process");
        pid
    }

    #[test]
    fn the_old_runner_is_found_only_when_it_runs_under_this_id() {
        let home = TempHome::new("running");
        home.write(
            "runner.state.json",
            &format!(
                r#"{{"pid":{},"startedWithMachineId":"{HOME_ID}"}}"#,
                std::process::id()
            ),
        );
        let dirs = vec![home.path()];

        let running = running_legacy_runner(HOME_ID, &dirs).unwrap();
        assert_eq!(running.pid, std::process::id() as i64);
        assert_eq!(running.state_file, home.path().join("runner.state.json"));

        // The same runner is no obstacle to another machine id.
        assert!(running_legacy_runner(OTHER_ID, &dirs).is_none());

        // A runner whose process is gone is not running.
        home.write(
            "runner.state.json",
            &format!(
                r#"{{"pid":{},"startedWithMachineId":"{HOME_ID}"}}"#,
                dead_pid()
            ),
        );
        assert!(running_legacy_runner(HOME_ID, &dirs).is_none());

        // A state from before it recorded the id it started with belongs to
        // the machine the settings next to it name.
        home.write(
            "runner.state.json",
            &format!(r#"{{"pid":{}}}"#, std::process::id()),
        );
        assert!(running_legacy_runner(HOME_ID, &dirs).is_none());
        home.write("settings.json", &format!(r#"{{"machineId":"{HOME_ID}"}}"#));
        assert!(running_legacy_runner(HOME_ID, &dirs).is_some());
        assert!(running_legacy_runner(OTHER_ID, &dirs).is_none());

        // Nor one whose state names no pid the OS could have.
        for pid in ["0", "-1", "9223372036854775807", "\"4242\""] {
            home.write(
                "runner.state.json",
                &format!(r#"{{"pid":{pid},"startedWithMachineId":"{HOME_ID}"}}"#),
            );
            assert!(running_legacy_runner(HOME_ID, &dirs).is_none(), "pid {pid}");
        }
    }
}
