---
description: "Every berry-bot command and its main flags: agent launchers, hub, runner, auth, resume, peer tools, jobs, usage and diagnostics."
---

# CLI Reference

Every `berry-bot` command, its purpose and its main flags. Options for agent
commands go after the agent name. For environment variables, see
[Configuration](./configuration.md).

```bash
berry-bot                       # Choose an installed agent interactively
berry-bot <agent> [options]     # Start an agent session
berry-bot <command> [options]   # Run a Berry Bot command
berry-bot --help                # Short help (-h, help)
berry-bot --version             # Print the version (-v)
```

Running `berry-bot` with no arguments needs an interactive terminal. Scripts and
services must name the agent or command explicitly.

## Agent sessions

Each command starts the agent in the current directory and registers the
session with the hub. If `BERRY_API_URL` and `apiUrl` are unset, this machine
has run a hub before (its token is in `settings.json`), and nothing listens
on port 3006, the CLI starts a hub in the background for the duration of the
session. `berry-bot claude` also starts the runner if it is not running the
installed version.

| Command | Agent |
|---------|-------|
| `berry-bot claude` | Claude Code |
| `berry-bot codex` | OpenAI Codex |
| `berry-bot cursor` | Cursor Agent |
| `berry-bot copilot` | GitHub Copilot |
| `berry-bot grok` | Grok Build |
| `berry-bot opencode` | OpenCode |
| `berry-bot kimi` | Kimi Code |
| `berry-bot pi` | Pi |
| `berry-bot dsh` | DeepSeek Harness (ACP) |
| `berry-bot agy` | Antigravity |

`berry-bot gemini` only prints a notice: the Gemini CLI was retired in June 2026.
Existing Gemini sessions remain viewable.

See [Supported Agents](./agents.md) for installation, permission modes and
agent-specific behavior.

### Common flags

Support varies by agent. Claude, Codex and Cursor pass unknown flags through
to the agent; the other agents ignore them.

| Flag | Description |
|------|-------------|
| `--permission-mode <mode>` | Initial permission mode. Allowed values depend on the agent (for example Claude `default`, `acceptEdits`, `auto`, `bypassPermissions`, `plan`). Pi has none. |
| `--yolo` | Shortcut for the agent's auto-approve mode (`bypassPermissions`, `yolo` or `always-proceed`). Ignored when `--permission-mode` is given. |
| `--model <id>` | Model to start with. |
| `--effort <level>` | Reasoning effort, where the agent supports it. Codex and `berry-bot dsh` use `--model-reasoning-effort` (dsh levels: `off` / `low` / `high` / `max`, as listed by its model catalog); `berry-bot dsh` rejects `--effort`. |
| `--resume <id>` | Resume a native agent conversation. Codex uses `berry-bot codex resume` instead. |

### Per-agent flags

| Agent | Flags |
|-------|-------|
| Claude | Unknown flags pass through to `claude`, so `berry-bot claude --resume` and `--continue` work; when Berry Bot already owns that conversation, the existing Berry Bot session is reopened. `--dangerously-skip-permissions` is treated as `--yolo`. `--model=<id>` is accepted. |
| Codex | `--model-reasoning-effort <level>`, `--service-tier fast\|standard`, `--collaboration-mode default\|plan`, `--dangerously-bypass-approvals-and-sandbox` (same as `--yolo`). `berry-bot codex resume <thread-id>` or `berry-bot codex resume --last [--all]` resumes a native thread. `fork`, `exec`, `review`, `login` and `logout` must be run with native `codex`. |
| Cursor | `--mode <mode>`, `--plan`, `--force` (same as `--yolo`), `--auto-review`, `--cursor-worktree [name]`, `--cursor-add-dir <dir>` (repeatable), `--continue`. `berry-bot cursor resume <chat-id>` or `--resume <chat-id>` resumes a chat. |
| Copilot | `--copilot-agent-mode interactive\|plan\|autopilot` (alias `--mode`). |
| OpenCode | `-s` / `--session <id>` resumes an OpenCode session. |
| Pi | `--session-id <id>` resumes a Pi session. |
| DeepSeek Harness, Antigravity | Remote-only; there is no local terminal UI. The ACP server for `berry-bot dsh` is set with `BERRY_DSH_ACP_*`. |

Flags beginning with `--berry-` and `--started-by`, `--existing-session-id`
are used internally when the runner spawns a session.

## Hub

### `berry-bot hub`

Starts the hub: API, web app, Socket.IO and notifications. `berry-bot server` is an
alias.

| Flag | Description |
|------|-------------|
| `--host <addr>` | Bind address (sets `BERRY_LISTEN_HOST`). Default `127.0.0.1`. |
| `--port <port>` | Port (sets `BERRY_LISTEN_PORT`). Default `3006`. |

`--host` and `--port` also accept `--host=<addr>` / `--port=<port>`. Like the
environment variables they set, they are saved to `settings.json` when
`listenHost` / `listenPort` is not set there yet, and later runs without the
flag keep the saved value. A flag always wins over the file for its run.

```bash
berry-bot hub
berry-bot hub --host 0.0.0.0 --port 8080
```

See [Installation → Hub setup](./installation.md#hub-setup) and
[Deployment](./deployment.md).

## Runner

### `berry-bot runner`

Manages the background service that spawns sessions on request from the web
or native apps.

| Subcommand | Description |
|------------|-------------|
| `start` | Start the runner in the background. Stops an existing runner first, so new flags and environment take effect. |
| `start-sync` | Run the runner in the foreground. Use this under systemd, launchd or pm2. |
| `stop` | Stop the runner. Sessions keep running. |
| `status` | Show runner diagnostics. |
| `list` | List sessions the runner is tracking. |
| `stop-session <session-id>` | Stop one runner-managed session. |
| `logs` | Print the path of the latest runner log. |

`--workspace-root <path>` (repeatable, `~` expanded) restricts directory
browsing and spawning to the given directories. It applies to `start` and
`start-sync`. Running `berry-bot runner` without a subcommand prints help.

See [Installation → Runner setup](./installation.md#runner-setup).

## Sessions

### `berry-bot resume [session-id]`

Reopens an existing Berry Bot session on this machine in the terminal, with its
original agent and settings. Without an ID, it opens a picker where you can
search by title, first message, or directory. In a non-interactive shell,
it prints the resumable sessions and exits. If the
session is running remotely, control is handed back to this terminal.

A session that last ran on a model of another machine's gateway (see
[Configuration → Model catalog](./configuration.md#model-catalog)) cannot be
resumed in a terminal: a process started there has no launch plan, and the
model's value would mean nothing to the agent on this machine. `berry-bot resume`
then says which model the session is on and asks whether to continue anyway —
the session runs on whatever this machine's agent makes of it; `--yolo` (or
`--dangerously-skip-permissions`) counts as a yes. With neither a terminal to
ask in nor the flag, it does not resume and exits with 1. `berry-bot claude
--resume <id>` behaves the same.

### `berry-bot set-mode <session> <mode>`

Changes the permission mode of a session, like the web permission picker.
Active sessions switch immediately; inactive sessions use it on next resume.
`<session>` may be an id prefix (8 characters is usually enough). An invalid
mode prints the allowed list.

### `berry-bot usage`

Shows when agents were working across every machine on the hub.

| Flag | Description |
|------|-------------|
| `--since <time>` | Window start: `30m`, `24h`, `7d`, an ISO date, or epoch milliseconds. Default: 24 hours ago. |
| `--until <time>` | Window end. Windows are at most 31 days. |
| `--json` | Machine-readable output (schema `berry.activity.v1`). |

Exit codes: `2` bad arguments, `3` not signed in or refused, `4` hub too old,
`1` other errors.

### `berry-bot attach` / `berry-bot detach` (experimental, macOS)

Bridges Berry Bot to a thread already loaded in an external Codex app-server, such
as Codex Desktop, without taking ownership of it.

```bash
berry-bot attach --socket /absolute/path.sock --list           # List attachable threads
berry-bot attach <thread-id> --socket /absolute/path.sock [--new-view]
berry-bot detach <berry-session-id>
```

`attach` runs in the foreground. Ctrl-C, `detach`, and ending the session in
Berry Bot disconnect Berry Bot only; the external thread keeps running.

### `berry-bot codex-desktop setup` / `berry-bot codex-desktop remove` (experimental, macOS)

Syncs loaded Codex conversations from the official ChatGPT desktop app to the
configured Berry Bot Hub. Open a Codex chat in ChatGPT and it appears in Berry Bot without
running `berry-bot attach`. Requires a saved Berry Bot connection.

```bash
berry-bot codex-desktop setup             # Set up this login and future GUI logins
berry-bot codex-desktop setup --restart   # Also quit and reopen ChatGPT normally
berry-bot codex-desktop remove            # Undo the setup without stopping the daemon
berry-bot codex-desktop remove --restart  # Undo and reopen ChatGPT to apply the change
```

See [desktop shared sessions](./codex-shared-sessions#experimental-external-desktop-bridge-macos)
for prerequisites and troubleshooting.

## Peer sessions

These commands let one session, script or agent work with another session on
the same hub and namespace. Inside a session, agents should prefer the
equivalent MCP tools (`list_peers`, `inspect_peer`, `ping_peer`,
`spawn_peer`). All of them fail when `BERRY_DISABLE_PEER_TOOLS` is set.

### `berry-bot ping-peer`

Sends a message to another session, or lists sessions.

```bash
berry-bot ping-peer --list [--all]                    # Active sessions; --all adds inactive
berry-bot ping-peer <session> "<message>"
berry-bot ping-peer <session> --message-file <path|->  # - reads stdin
```

| Flag | Description |
|------|-------------|
| `--delivery-mode auto\|queue\|steer` | `auto` (default) steers an active turn when the target supports it, otherwise queues. `steer` requires an active turn; `queue` waits for the current turn. |
| `--wake` | Resume an inactive target first. Without it, inactive targets are refused (exit code 5). |

### `berry-bot inspect-peer <session>`

Reads another session's metadata and recent messages without changing it.
`--limit <n>` sets the number of messages. It does not resume inactive
sessions.

### `berry-bot spawn-peer`

Spawns a new session through a runner and delivers its first message, then
verifies the message arrived.

```bash
berry-bot spawn-peer --dir ~/project --name "Fix flaky test" --message-file -
```

| Flag | Description |
|------|-------------|
| `--dir <path>` | Working directory on the target machine (required). |
| `--name <title>` | Session name, 1–255 characters (required). |
| `--message-file <path\|->` | First message; or pass the text as a positional argument. |
| `--machine <id\|hostname>` | Target runner. Default: this machine. |
| `--agent <flavor>` | Agent. Default: the hub's peer spawn default, otherwise `claude`. |
| `--model <id>`, `--effort <level>` | Model and effort overrides. |
| `--session-type simple\|worktree` | `worktree` creates a new git worktree from `--dir`. Default `simple`. |
| `--permission-mode <mode>` | Default: the hub's peer spawn default (`yolo` unless changed). |
| `--wait <seconds>` | How long to wait for the session to become active. Default `60` or `BERRY_WAIT_ACTIVE_SECS`. |

When run inside a Berry Bot session, the first message is stamped with a link to
the parent session.

## Jobs

### `berry-bot job`

Attaches long-running work that outlives an agent turn to a session, so the
session list shows its progress while the agent is idle.

```bash
berry-bot job run <session> <key> --label <text> --progress unknown|fraction|until [...] -- <command>
berry-bot job set <session> <key> --label <text> --progress unknown|fraction|until [...]
berry-bot job update <session> <key> [--done N] [--total N] [--remaining N] [--status running|completed|failed]
berry-bot job clear <session> <key>
berry-bot job list <session>
```

`run` supervises the command, sends heartbeats and reports its exit status.
`--wake-on-terminal` resumes the owning session when the job completes or
fails. See [Session-attached jobs](./session-jobs.md) for when to attach a job,
which session id to use, and every flag.

## Setup and diagnostics

### `berry-bot auth`

| Subcommand | Description |
|------------|-------------|
| `login` | Prompt for the access token and save it to `settings.json`. Requires a terminal. |
| `status` | Show the hub URL, whether a token is set and where it comes from, the machine ID and host name. |
| `logout` | Remove the saved token and this machine's ID. |

See [Authentication](./authentication.md#cli-and-runner).

### `berry-bot doctor`

| Command | Description |
|---------|-------------|
| `berry-bot doctor` | Diagnostics report: versions, configuration, runner status, logs and relevant environment. |
| `berry-bot doctor clean` | Kill runaway Berry Bot processes. |
| `berry-bot doctor inline-media` | Check the image and media display bridge used by `display_image` / `display_media`. |

### `berry-bot mcp`

Starts a stdio MCP server that forwards Berry Bot tools (`change_title`,
`display_image`, `display_video`, `display_media`, the peer tools and
`session_job`) to a session's HTTP MCP endpoint.

| Flag | Description |
|------|-------------|
| `--url <url>` | Target HTTP MCP URL. Default: `BERRY_HTTP_MCP_URL`. |
| `--tools <a,b,...>` | Expose only these tools. |

Berry Bot configures this automatically for the agents it wraps; run it yourself
only to connect another MCP client.

## Internal and retired commands

| Command | Status |
|---------|--------|
| `berry-bot mcp-proxy`, `berry-bot hook-forwarder` | Used internally by wrapped agents. Not for direct use. |
| `berry-bot connect`, `berry-bot notify` | Retired; they print an error. Use the hub's [notifications](./notifications.md) instead of `notify`. |
| `berry-bot gemini` | Retired; prints a notice. |
