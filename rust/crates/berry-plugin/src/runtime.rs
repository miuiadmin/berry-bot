//! Tier 1 Out-of-Process Stdio JSON-RPC 2.0 Plugin Host (`berry-plugin`, Berry 2.1 `2.1-W2-03`).
//!
//! Security & isolation invariants:
//! - Spawns each Tier 1 plugin in its own Unix `process_group(0)` so `Drop`
//!   terminates the entire child process tree via negative-PGID `SIGKILL`.
//! - Calls `cmd.env_clear()` and ONLY forwards `PATH` + variables explicitly
//!   declared in `ResolvedPlugin.capabilities.secrets_env` (never leaks host
//!   `BERRY_CLIENT_TOKEN`, database URLs, or unrelated API keys).
//! - Newline-delimited JSON-RPC 2.0 over stdin/stdout with per-request bounded
//!   timeouts (`plugin/init`, `plugin/call`, `plugin/config_update`, `plugin/shutdown`).
//! - Supports DSH-inspired live hot-update (`plugin/config_update`) when
//!   `diff_config_requires_restart == false`.

use std::process::Stdio;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

use crate::{PluginRuntime, ResolvedPlugin, diff_config_requires_restart, refuse_secrets};

#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("plugin `{0}` is not a Tier 1 stdio-json-rpc plugin")]
    NotTier1(String),
    #[error("plugin `{0}` has empty command")]
    EmptyCommand(String),
    #[error("plugin `{0}` is disabled")]
    Disabled(String),
    #[error("plugin spawn failed: {0}")]
    Spawn(#[from] std::io::Error),
    #[error("plugin stdio was not piped")]
    MissingStdio,
    #[error("plugin RPC timed out after {0:?}")]
    Timeout(Duration),
    #[error("plugin closed stdout unexpectedly")]
    Eof,
    #[error("plugin returned invalid JSON: {0}")]
    InvalidJson(#[from] serde_json::Error),
    #[error("plugin returned JSON-RPC error ({code}): {message}")]
    RpcError { code: i64, message: String },
    #[error("plugin config validation failed: {0}")]
    Config(#[from] crate::PluginError),
}

/// Active out-of-process Tier 1 stdio JSON-RPC plugin instance.
pub struct Tier1ProcessPlugin {
    plugin: ResolvedPlugin,
    child: Child,
    child_pid: Option<u32>,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl Tier1ProcessPlugin {
    /// Spawn a Tier 1 plugin with `env_clear()`, explicit `secrets_env`
    /// allowlist, and isolated Unix `process_group(0)`.
    pub fn spawn(plugin: ResolvedPlugin) -> Result<Self, RuntimeError> {
        if plugin.disabled {
            return Err(RuntimeError::Disabled(plugin.id));
        }
        if plugin.runtime != PluginRuntime::Tier1StdioJsonRpc {
            return Err(RuntimeError::NotTier1(plugin.id));
        }
        let Some((program, args)) = plugin.command.split_first() else {
            return Err(RuntimeError::EmptyCommand(plugin.id));
        };
        refuse_secrets(&plugin.id, &plugin.config)?;

        let mut cmd = Command::new(program);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .env_clear();

        if let Ok(path) = std::env::var("PATH") {
            cmd.env("PATH", path);
        }
        // Only forward explicitly declared secret env vars — zero ambient leakage.
        for env_name in &plugin.capabilities.secrets_env {
            let trimmed = env_name.trim();
            if !trimmed.is_empty()
                && let Ok(val) = std::env::var(trimmed)
            {
                cmd.env(trimmed, val);
            }
        }
        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd.spawn()?;
        let child_pid = child.id();
        let Some(stdin) = child.stdin.take() else {
            return Err(RuntimeError::MissingStdio);
        };
        let Some(stdout) = child.stdout.take() else {
            return Err(RuntimeError::MissingStdio);
        };

        Ok(Self {
            plugin,
            child,
            child_pid,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
        })
    }

    pub fn plugin(&self) -> &ResolvedPlugin {
        &self.plugin
    }

    /// Perform the initial `plugin/init` handshake carrying slot & resolved config.
    pub async fn init(&mut self, timeout: Duration) -> Result<Value, RuntimeError> {
        let params = json!({
            "pluginId": self.plugin.id,
            "slot": self.plugin.slot,
            "scope": self.plugin.scope,
            "config": self.plugin.config,
        });
        self.rpc("plugin/init", params, timeout).await
    }

    /// Invoke a plugin capability method (`plugin/call` or slot-specific method).
    pub async fn call(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, RuntimeError> {
        self.rpc(method, params, timeout).await
    }

    /// Apply a live config update. Returns `Ok(true)` if hot-updated in place
    /// via `plugin/config_update`, or `Ok(false)` if a non-volatile key changed
    /// and the caller must recycle/restart the plugin process.
    pub async fn try_hot_update_config(
        &mut self,
        new_config: Value,
        timeout: Duration,
    ) -> Result<bool, RuntimeError> {
        refuse_secrets(&self.plugin.id, &new_config)?;
        if diff_config_requires_restart(
            &self.plugin.config,
            &new_config,
            &self.plugin.volatile_keys,
        ) {
            return Ok(false);
        }
        let _ = self
            .rpc(
                "plugin/config_update",
                json!({"config": new_config}),
                timeout,
            )
            .await?;
        self.plugin.config = new_config;
        Ok(true)
    }

    /// Gracefully ask the plugin to exit via `plugin/shutdown`, then reap its process group.
    pub async fn shutdown(mut self, timeout: Duration) -> Result<(), RuntimeError> {
        let _ = self.rpc("plugin/shutdown", json!({}), timeout).await;
        kill_process_group(self.child_pid);
        let _ = self.child.start_kill();
        let _ = tokio::time::timeout(Duration::from_millis(500), self.child.wait()).await;
        Ok(())
    }

    async fn rpc(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, RuntimeError> {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&frame)?;
        line.push('\n');

        let io = async {
            self.stdin.write_all(line.as_bytes()).await?;
            self.stdin.flush().await?;
            let mut reply = String::new();
            let n = self.stdout.read_line(&mut reply).await?;
            if n == 0 {
                return Err(RuntimeError::Eof);
            }
            let parsed: Value = serde_json::from_str(reply.trim())?;
            if let Some(err) = parsed.get("error").filter(|v| !v.is_null()) {
                let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32000);
                let message = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("plugin error")
                    .to_string();
                return Err(RuntimeError::RpcError { code, message });
            }
            Ok(parsed.get("result").cloned().unwrap_or(Value::Null))
        };

        tokio::time::timeout(timeout, io)
            .await
            .map_err(|_| RuntimeError::Timeout(timeout))?
    }
}

impl Drop for Tier1ProcessPlugin {
    fn drop(&mut self) {
        kill_process_group(self.child_pid);
        let _ = self.child.start_kill();
    }
}

fn kill_process_group(pid: Option<u32>) {
    let Some(pid) = pid.filter(|p| *p > 0) else {
        return;
    };
    #[cfg(unix)]
    {
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        // SAFETY: SIGKILL (9) to `-pgid` targets only the isolated child
        // process group created via `process_group(0)`.
        unsafe {
            kill(-(pid as i32), 9);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::{PluginCapabilities, PluginScope, PluginSlot};

    #[tokio::test]
    async fn tier1_stdio_plugin_enforces_env_isolation_rpc_and_volatile_hot_update() {
        // Set one allowlisted secret and one ambient non-allowlisted host secret.
        let allow_key = "TEST_PLUGIN_ALLOW_SECRET";
        let block_key = "TEST_PLUGIN_BLOCK_SECRET";
        // SAFETY: test-local unique env var names.
        unsafe {
            std::env::set_var(allow_key, "allowed-val");
            std::env::set_var(block_key, "must-not-leak");
        }

        let script = r#"
while IFS= read -r line; do
  case "$line" in
    *'"plugin/init"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"ok":true,"allowed":"%s","blocked":"%s"}}\n' "$TEST_PLUGIN_ALLOW_SECRET" "$TEST_PLUGIN_BLOCK_SECRET"
      ;;
    *'"plugin/call"'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"echo":"pong"}}\n'
      ;;
    *'"plugin/config_update"'*)
      printf '{"jsonrpc":"2.0","id":3,"result":{"updated":true}}\n'
      ;;
    *'"plugin/shutdown"'*)
      printf '{"jsonrpc":"2.0","id":4,"result":{"bye":true}}\n'
      exit 0
      ;;
  esac
done
"#;

        let resolved = ResolvedPlugin {
            id: "test-stdio-plugin".into(),
            slot: PluginSlot::Tool,
            runtime: PluginRuntime::Tier1StdioJsonRpc,
            scope: PluginScope::Runner,
            command: vec!["/bin/sh".into(), "-c".into(), script.into()],
            sha256: None,
            endpoint: None,
            capabilities: PluginCapabilities {
                secrets_env: vec![allow_key.into()],
                ..Default::default()
            },
            volatile_keys: vec!["budgetMs".into()],
            config: json!({"budgetMs": 1000, "mode": "strict"}),
            disabled: false,
        };

        let mut proc = Tier1ProcessPlugin::spawn(resolved).unwrap();
        let init_res = proc.init(Duration::from_secs(5)).await.unwrap();
        assert_eq!(init_res["ok"], true);
        assert_eq!(init_res["allowed"], "allowed-val");
        assert_eq!(
            init_res["blocked"], "",
            "undeclared ambient host env must never leak into Tier 1 plugin"
        );

        let call_res = proc
            .call("plugin/call", json!({"arg": 1}), Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(call_res["echo"], "pong");

        // Volatile-only config change hot-updates in place without restart.
        let hot = proc
            .try_hot_update_config(
                json!({"budgetMs": 2000, "mode": "strict"}),
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        assert!(hot, "volatile key change should hot-update in place");

        // Non-volatile config change signals caller to restart instead.
        let cold = proc
            .try_hot_update_config(
                json!({"budgetMs": 2000, "mode": "relaxed"}),
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        assert!(!cold, "non-volatile change must require restart");

        proc.shutdown(Duration::from_secs(5)).await.unwrap();
    }
}
