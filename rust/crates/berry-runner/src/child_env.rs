//! Default-deny child-process environment (`2.2-W0-02`, L-08).
//!
//! Agent adapters, PTY shells and helper subprocesses inherit the runner's
//! environment by default. Host secrets must never leak that way: remove
//! bearer tokens, DB URLs, cloud keys and provider API keys before spawning;
//! callers that legitimately need one inject it explicitly after scrubbing.

/// Whether an environment variable name is a host secret that child
/// processes must not inherit. Pure over the key (no value inspection).
pub fn is_host_secret(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "DATABASE_URL"
            | "MYSQL_URL"
            | "REDIS_URL"
            | "AWS_ACCESS_KEY_ID"
            | "AWS_SECRET_ACCESS_KEY"
            | "AWS_SESSION_TOKEN"
            | "GITHUB_TOKEN"
            | "GH_TOKEN"
            | "CLOUDFLARE_API_TOKEN"
            | "BERRY_RUNNER_TOKEN"
            | "BERRY_CLIENT_TOKEN"
            | "BERRY_HUB_TOKEN"
            | "BERRY_SESSION_TOKEN"
            | "BERRY_TOKEN"
            | "BERRY_HUB_MYSQL_URL"
            | "BERRY_TOOL_SOCK"
    ) {
        return true;
    }
    if upper.ends_with("_TOKEN_FILE") {
        // A path to a 0600 file is explicitly injected by the bridge when
        // needed (e.g. BERRY_PI_MCP_TOKEN_FILE), not a host credential.
        return false;
    }
    upper.starts_with("BERRY_")
        && (upper.ends_with("_TOKEN")
            || upper.ends_with("_SECRET")
            || upper.ends_with("_PASSWORD")
            || upper.ends_with("_PASSWD")
            || upper.contains("_API_KEY")
            || upper.contains("_PRIVATE_KEY"))
        || upper.ends_with("_API_KEY")
        || upper.ends_with("_SECRET_ACCESS_KEY")
        || upper.ends_with("_ACCESS_KEY_ID")
        || upper.ends_with("_AUTH_TOKEN")
}

/// Names of host-secret variables currently present in this process.
pub fn secret_env_keys() -> Vec<String> {
    std::env::vars()
        .map(|(key, _)| key)
        .filter(|key| is_host_secret(key))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_host_secrets_and_keeps_explicit_paths() {
        for key in [
            "BERRY_RUNNER_TOKEN",
            "BERRY_CLIENT_TOKEN",
            "BERRY_SESSION_TOKEN",
            "BERRY_SOME_API_KEY",
            "BERRY_FOO_SECRET",
            "DATABASE_URL",
            "BERRY_HUB_MYSQL_URL",
            "AWS_SECRET_ACCESS_KEY",
            "OPENAI_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
        ] {
            assert!(is_host_secret(key), "{key}");
        }
        for key in [
            "PATH",
            "HOME",
            "BERRY_WORKTREE_PATH",
            "BERRY_PI_MCP_URL",
            "BERRY_PI_MCP_TOKEN_FILE",
            "BERRY_CLI_BIN",
            "TERM",
        ] {
            assert!(!is_host_secret(key), "{key}");
        }
    }
}
