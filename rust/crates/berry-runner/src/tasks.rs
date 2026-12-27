//! `berry-runner task list|pause|resume`: a client of the hub's session-task
//! API, for the person at a machine's terminal. It speaks with a client token
//! — the one the CLI and the old web use (`BERRY_CLIENT_TOKEN`, or the old
//! CLI's `CLI_API_TOKEN`) — never with the runner's own.

use crate::config::{TaskArgs, TaskCommand};
use crate::state::resolve_state_dir_or_default;
use serde_json::{Value, json};

/// The hub's REST base: an explicit URL, else `BERRY_API_URL`, else the
/// runner's own hub address (a `ws://` or `wss://` one becomes `http(s)://`
/// and loses its runner path), else the stored auth's.
fn hub_url(explicit: Option<&str>, state_dir: Option<&std::path::Path>) -> Result<String, String> {
    let from_ws = |raw: &str| -> String {
        let scheme = if raw.starts_with("wss://") {
            "https://"
        } else {
            "http://"
        };
        let rest = raw.trim_start_matches("wss://").trim_start_matches("ws://");
        let authority = rest.split('/').next().unwrap_or(rest);
        format!("{scheme}{authority}")
    };
    if let Some(url) = explicit.map(str::trim).filter(|url| !url.is_empty()) {
        return Ok(url.trim_end_matches('/').to_string());
    }
    for name in ["BERRY_API_URL"] {
        if let Ok(url) = std::env::var(name)
            && !url.trim().is_empty()
        {
            return Ok(url.trim().trim_end_matches('/').to_string());
        }
    }
    if let Ok(url) = std::env::var("BERRY_HUB_URL")
        && !url.trim().is_empty()
    {
        return Ok(from_ws(url.trim()));
    }
    if let Some(dir) = resolve_state_dir_or_default(state_dir)
        && let Some(auth) = crate::auth::load_auth(&dir)
    {
        return Ok(from_ws(&auth.hub_url));
    }
    Err("no hub to ask: pass --hub <url>, or set BERRY_API_URL".to_string())
}

/// A client token: explicit, else the first of the environment's.
fn client_token(explicit: Option<&str>) -> Result<String, String> {
    client_token_with(explicit, |name| std::env::var(name).ok())
}

/// [`client_token`] with the environment handed in, for the tests.
fn client_token_with(
    explicit: Option<&str>,
    env: impl Fn(&str) -> Option<String>,
) -> Result<String, String> {
    if let Some(token) = explicit.map(str::trim).filter(|token| !token.is_empty()) {
        return Ok(token.to_string());
    }
    for name in ["BERRY_CLIENT_TOKEN", "BERRY_CLI_TOKEN", "CLI_API_TOKEN"] {
        if let Some(token) = env(name)
            .map(|value| value.trim().to_string())
            .filter(|token| !token.is_empty())
        {
            return Ok(token);
        }
    }
    Err("no client token: pass --token <token>, or set BERRY_CLIENT_TOKEN".to_string())
}

/// Run one task command against the hub. Returns when it has said all it has
/// to say.
pub async fn run(args: TaskArgs) -> Result<(), String> {
    let hub = hub_url(args.hub.as_deref(), args.state_dir.as_deref())?;
    let token = client_token(args.token.as_deref())?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|err| format!("an HTTP client for the hub: {err}"))?;
    match args.command {
        TaskCommand::List { session } => {
            list(&client, &hub, &token, session.as_deref(), args.json).await
        }
        TaskCommand::Pause { task_id } => {
            set_state(&client, &hub, &token, &task_id, "paused", args.json).await
        }
        TaskCommand::Resume { task_id } => {
            set_state(&client, &hub, &token, &task_id, "active", args.json).await
        }
    }
}

async fn call(
    client: &reqwest::Client,
    method: reqwest::Method,
    hub: &str,
    token: &str,
    path: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let mut request = client
        .request(method, format!("{hub}{path}"))
        .bearer_auth(token);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request
        .send()
        .await
        .map_err(|err| format!("the hub could not be reached: {err}"))?;
    let status = response.status();
    let text = response.text().await.map_err(|err| err.to_string())?;
    let value = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
    if !status.is_success() {
        let reason = value
            .pointer("/error")
            .and_then(Value::as_str)
            .or_else(|| value.pointer("/message").and_then(Value::as_str))
            .unwrap_or(&text);
        return Err(format!("HTTP {}: {}", status.as_u16(), reason));
    }
    Ok(value)
}

async fn list(
    client: &reqwest::Client,
    hub: &str,
    token: &str,
    session: Option<&str>,
    json_out: bool,
) -> Result<(), String> {
    let path = match session.map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) => format!("/api/v1/sessions/{id}/tasks"),
        None => "/api/v1/session-tasks".to_string(),
    };
    let value = call(client, reqwest::Method::GET, hub, token, &path, None).await?;
    let tasks = value
        .get("tasks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if json_out {
        println!(
            "{}",
            serde_json::to_string_pretty(&tasks).unwrap_or_else(|_| "[]".into())
        );
        return Ok(());
    }
    if tasks.is_empty() {
        println!("no tasks");
        return Ok(());
    }
    println!(
        "{:<8} {:<8} {:>5}  {:<16} {:<22} session / first prompt",
        "state", "kind", "runs", "next", "task"
    );
    for task in &tasks {
        let text = |pointer: &str| {
            task.pointer(pointer)
                .and_then(Value::as_str)
                .unwrap_or("-")
                .to_string()
        };
        let number = |pointer: &str| {
            task.pointer(pointer)
                .and_then(Value::as_i64)
                .map(|n| n.to_string())
                .unwrap_or_else(|| "-".to_string())
        };
        let next = match task.pointer("/nextRunAt").and_then(Value::as_i64) {
            Some(at) => stamp(at),
            None => {
                let reason = text("/waitingReason");
                if reason == "-" {
                    "-".to_string()
                } else {
                    reason
                }
            }
        };
        let session_title = text("/sessionTitle");
        let session_id = text("/sessionId");
        let prompt = task
            .pointer("/items/0")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(48)
            .collect::<String>();
        println!(
            "{:<8} {:<8} {:>5}  {:<16} {:<22} {}{} {}",
            text("/state"),
            text("/kind"),
            number("/runCount"),
            next,
            text("/id"),
            session_id.chars().take(13).collect::<String>(),
            if session_title == "-" {
                String::new()
            } else {
                format!(" {}", session_title.chars().take(16).collect::<String>())
            },
            prompt.replace('\n', " ")
        );
    }
    Ok(())
}

async fn set_state(
    client: &reqwest::Client,
    hub: &str,
    token: &str,
    task_id: &str,
    state: &str,
    json_out: bool,
) -> Result<(), String> {
    let task_id = task_id.trim();
    if task_id.is_empty() {
        return Err("a task id is required".to_string());
    }
    let value = call(
        client,
        reqwest::Method::PATCH,
        hub,
        token,
        &format!("/api/v1/session-tasks/{task_id}"),
        Some(json!({"state": state})),
    )
    .await?;
    if json_out {
        println!(
            "{}",
            serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".into())
        );
        return Ok(());
    }
    let said = value
        .pointer("/task/state")
        .and_then(Value::as_str)
        .unwrap_or(state);
    println!("{said} {task_id}");
    Ok(())
}

/// A millisecond stamp as its distance from now: "in 7m", "3m ago".
fn stamp(ms: i64) -> String {
    let delta = ms.saturating_sub(crate::state::now_ms());
    let minutes = delta.unsigned_abs() / 60_000;
    let length = if minutes < 1 {
        format!("{}s", (delta.unsigned_abs() / 1000).max(1))
    } else if minutes < 60 {
        format!("{minutes}m")
    } else {
        format!("{}h{}m", minutes / 60, minutes % 60)
    };
    if delta >= 0 {
        format!("in {length}")
    } else {
        format!("{length} ago")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_client_token_comes_from_the_flag_then_the_environment() {
        assert_eq!(
            client_token_with(Some(" abc "), |_| None).unwrap(),
            "abc",
            "the flag wins and is trimmed"
        );
        assert_eq!(
            client_token_with(None, |name| {
                (name == "CLI_API_TOKEN").then(|| " t ".to_string())
            })
            .unwrap(),
            "t",
            "the first variable that is set wins, trimmed"
        );
        assert_eq!(
            client_token_with(Some(""), |name| {
                (name == "BERRY_CLIENT_TOKEN").then(|| "e".to_string())
            })
            .unwrap(),
            "e",
            "a blank flag is no flag"
        );
        // No flag and no variable: said so, not an empty token sent.
        assert!(
            client_token_with(None, |_| None)
                .unwrap_err()
                .contains("BERRY_CLIENT_TOKEN")
        );
    }
}
