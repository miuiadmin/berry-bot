---
description: "Install the Berry Bot CLI (npm, npx, binary or source), start the hub, choose a remote access option, and connect the web or native apps."
---

# Installation

Install the Berry Bot CLI and set up the hub. To install the native phone apps and
pair them, see [Native apps (iOS / Android)](./native-apps.md); for the free
browser client, see [PWA](./pwa.md).

## Prerequisites

- At least one supported agent CLI installed (Claude Code, Codex, Cursor Agent, Grok Build, OpenCode, DeepSeek Harness ACP server, and more — see [Supported Agents](./agents.md))

Check that the agent you plan to use runs on its own first, for example
`claude --version` or `codex --version`. [Supported Agents](./agents.md) lists
the command and install steps for each agent.

## Architecture

Berry Bot uses these runtime roles:

| Component | Role | Required |
|-----------|------|----------|
| **CLI** | Wraps AI coding agents, runs sessions | Yes |
| **Hub** | Central coordinator: persistence, real-time sync, remote access | Yes |
| **Runner** | Background service for remote session spawning | Optional |
| **Client** | Native iOS/Android, Web/PWA or Telegram Mini App | One client for remote control |

### How they work together

The CLI and Runner connect to the hub over Socket.IO; clients send actions
through REST and receive live updates through SSE. The Runner spawns CLI
sessions when requested through the hub. See the [architecture overview](./how-it-works.md#architecture-overview).

- **CLI**: Choose an agent with `berry-bot`, or start one directly with `berry-bot <agent>`. The CLI wraps your AI agent and syncs with the hub. Scripts must specify the agent explicitly.
- **Hub**: Run `berry-bot hub`. Stores sessions, handles permissions, enables remote access.
- **Runner**: Run `berry-bot runner start`. Lets you spawn sessions from native or web clients without keeping a terminal open.
- **Client**: Pair a native app with the HTTPS hub origin and access token, or log in through the web app.

### Typical workflows

**Local only**: `berry-bot hub` → `berry-bot` → work in terminal

**Remote access**: `berry-bot hub` → `berry-bot runner start` → pair a native app or open the web app

## Install the CLI

```bash
npm install -g @berry/cli --registry=https://registry.npmjs.org
```

> Recommendation: use the official npm registry for global install. Some mirrors may not sync platform packages in time.

### Upgrades that still run an older version

The `@berry/cli` package is a launcher. Its platform binary (for example,
`@berry/cli-darwin-arm64`) is an optional dependency pinned to the same version.
If a mirror has the new launcher but not the matching platform package, the
package manager can finish upgrading the launcher while skipping the binary.
A previous binary may remain installed. Older launchers can silently run it;
launchers with version validation instead report a version mismatch.

Retry against the official registry using your existing package manager. For Bun:

```bash
bun remove -g @berry/cli && bun add -g @berry/cli@latest --registry=https://registry.npmjs.org
berry-bot --version
```

Removing the launcher first clears its dependency resolution; `--force` alone
can leave a previously skipped platform package out of Bun's lockfile. This does
not remove your Berry Bot settings or sessions. To stay on a specific release, replace
`latest` with that version. For npm, use
`npm install -g @berry/cli@latest --registry=https://registry.npmjs.org`.
If the command still reports an old version, check for another Berry Bot installation
earlier on `PATH`. Restart an already-running hub or runner after upgrading;
installing a new binary does not replace running processes.

## Other install options

<details>
<summary>npx (no install)</summary>

```bash
npx @berry/cli
```
</details>

<details>
<summary>Prebuilt binary</summary>

Download the latest release from [GitHub Releases](https://github.com/miuiadmin/berry-bot/releases).

```bash
xattr -d com.apple.quarantine ./berry-bot
chmod +x ./berry-bot
sudo mv ./berry-bot /usr/local/bin/
```
</details>

<details>
<summary>Build from source</summary>

Requires Bun 1.4.4.

```bash
git clone https://github.com/miuiadmin/berry-bot.git
cd berry-bot
bun install
bun build:single-exe

./cli/dist-exe/<target>/berry-bot
```

`<target>` is the Bun build target (e.g., `bun-linux-x64`, `bun-darwin-arm64`); it defaults to the host platform and architecture.
</details>

## Hub setup

The hub can be deployed on:

- **Local desktop** (default) - Run on your development machine
- **Remote host** - Deploy the hub on a VPS, cloud host, or any machine with network access

### Default: Public Relay (recommended)

```bash
berry-bot hub
```

The terminal displays a URL and QR code. Scan to access from anywhere.

`berry-bot server` remains supported as an alias.

- **End-to-end encrypted** with WireGuard + TLS
- No configuration needed
- Works behind NAT, firewalls, and any network

For relay key management, TCP fallback, and self-hosted tunnel alternatives, see [Deployment](./deployment.md#relay-tunnel-details).

### Local Only

```bash
berry-bot hub
# or
berry-bot hub --no-relay
```

The hub listens on `http://localhost:3006` by default. Use `--host` and
`--port` to change the bind address and port:

```bash
berry-bot hub --host 0.0.0.0 --port 8080
```

They set `BERRY_LISTEN_HOST` / `BERRY_LISTEN_PORT`. Like those variables, they
are saved to `settings.json` when `listenHost` / `listenPort` is not set
there yet, so later runs keep them; edit `settings.json` to change a saved
value. Binding to `0.0.0.0` exposes the hub to your network; restrict access
with a firewall.

On first run, Berry Bot:

1. Creates `~/.berry-bot/`
2. Generates a secure access token
3. Prints the token and saves it to `~/.berry-bot/settings.json`

Open the web app and sign in with that token. After the first sign-in you can
add a passkey so you no longer need the token in the browser or app; see
[Authentication](./authentication.md).

<details>
<summary>Config files</summary>

```
~/.berry-bot/
├── settings.json      # Main configuration
├── berry.db           # SQLite database (hub)
├── runner.state.json  # Runner process state
└── logs/             # Log files
```
</details>

### Common settings

Configuration priority is **environment variable > `settings.json` >
default**. The hub saves environment values it sees to `settings.json` the
first time. The most common settings:

| Variable | `settings.json` | Default | Purpose |
|----------|-----------------|---------|---------|
| `CLI_API_TOKEN` | `cliApiToken` | Auto-generated | Access token |
| `BERRY_API_URL` | `apiUrl` | `http://localhost:3006` | Hub URL used by the CLI and runner |
| `BERRY_LISTEN_HOST` | `listenHost` | `127.0.0.1` | Hub bind address |
| `BERRY_LISTEN_PORT` | `listenPort` | `3006` | Hub port |
| `BERRY_PUBLIC_URL` | `publicUrl` | – | Public HTTPS origin; required for passkeys and Telegram |
| `CORS_ORIGINS` | `corsOrigins` | From `publicUrl` | Allowed web origins |
| `BERRY_HOME` | – | `~/.berry-bot` | Data directory |

See the [Configuration reference](./configuration.md) for every variable,
including notifications, voice, generated titles, upload limits and agent
paths.

<details>
<summary>settings.json example</summary>

```json
{
  "$schema": "https://raw.githubusercontent.com/miuiadmin/berry-bot/main/docs/public/schemas/settings.schema.json",
  "listenHost": "0.0.0.0",
  "listenPort": 3006,
  "publicUrl": "https://your-domain.com",
  "extraHeaders": {
    "Cookie": "CF_Authorization=..."
  }
}
```

`extraHeaders` (`BERRY_EXTRA_HEADERS_JSON`) is never saved from the
environment, so access credentials are not persisted unexpectedly.

JSON Schema: [settings.schema.json](https://raw.githubusercontent.com/miuiadmin/berry-bot/main/docs/public/schemas/settings.schema.json)
</details>

## CLI setup

If the hub is not on localhost, set these before running `berry-bot`:

```bash
export BERRY_API_URL="http://your-hub:3006"
export CLI_API_TOKEN="your-token-here"
export BERRY_EXTRA_HEADERS_JSON='{"Cookie":"CF_Authorization=..."}'
```

Or use interactive login:

```bash
berry-bot auth login
```

Authentication commands:

```bash
berry-bot auth status
berry-bot auth login
berry-bot auth logout
```

See [Authentication](./authentication.md) for all sign-in methods and the
[CLI reference](./cli-reference.md) for every command.

Each machine gets a unique ID stored in `~/.berry-bot/settings.json`. This allows:

- Multiple machines to connect to one hub
- Remote session spawning on specific machines
- Machine health monitoring

### Diagnostics

Run `berry-bot doctor` for a full diagnostics report: configuration, runner status, logs, and relevant environment info.

```bash
berry-bot doctor          # Diagnostics report
berry-bot doctor clean    # Kill runaway berry-bot processes
```

## Runner setup

Run a background service for remote session spawning:

```bash
berry-bot runner start
berry-bot runner status
berry-bot runner logs
berry-bot runner stop
```

With the runner running:

- Your machine appears in the "Machines" list
- You can spawn sessions remotely from the web app
- Sessions persist even when the terminal is closed

#### Split hub + remote runner (peer discovery)

When the hub runs on one host and the runner on another, agents inside runner-spawned sessions should discover peers via MCP **`list_peers`** (same hub credentials as the session CLI). Prefer that over shelling `berry-bot ping-peer --list`.

```
[Hub host]  berry-bot hub          ← sessions DB + /api/sessions
     ▲
     │ BERRY_API_URL + CLI_API_TOKEN
     │
[Runner host]  berry-bot runner start  → spawns session CLIs
                     │
                     ▼
              agent session  → MCP list_peers / inspect_peer / ping_peer / spawn_peer
```

On the runner host, configure the **same** hub URL and token the hub uses:

```bash
export BERRY_API_URL="http://your-hub:3006"   # or Tailscale / public URL
export CLI_API_TOKEN="your-token-here"
# or: berry-bot auth login   # saves the token; still set BERRY_API_URL for a remote hub
berry-bot runner start
```

Session CLI may export an **explicit** non-default `BERRY_API_URL` (from env or settings) into child env so shell helpers hit the same remote hub. It does **not** mirror `CLI_API_TOKEN` into wrapped agents (settings/prompt-backed secrets stay out of agent env; a fresh `berry-bot` re-reads `~/.berry-bot/settings.json`, and systemd/env tokens already inherit). Prefer MCP `list_peers` inside a session. Web terminal PTYs still strip hub secrets. If `--list` fails with an auth/URL error, the message points at `berry-bot auth login` and the configured hub URL.

##### Disabling peer tools

Hub owners can hide the peer tools hub-wide from the web UI: **Settings → General → Peer session tools → Disable peer session tools**. The preference is persisted on the hub, rides the session-creation / session-fetch responses, and applies to **new sessions on every runner** (running sessions keep their tool set until they end). No hub or runner restart is needed.

For a per-runner hard override, set `BERRY_DISABLE_PEER_TOOLS=1` (also `true`/`yes`) in the runner environment (systemd unit, launchd plist, or runner guard script) to stop wrapped agents from browsing, messaging, or spawning other Berry Bot sessions — for example when one agent digging through the session list and pinging peers pollutes other sessions' contexts. Resolution order: any non-empty env value decides for that runner (`0` / `false` / `off` / `no` → tools available; any other value, including typos, → disabled, so a kill switch fails safe); when the env is unset or empty, the hub toggle decides; default is tools available. Env wins over the hub value, so a pinned runner can always keep or kill the tools regardless of the web setting.

In every disabled case the switch is not advertised-then-refused: the `list_peers` / `inspect_peer` / `ping_peer` / `spawn_peer` MCP tools are not registered on the session MCP server and not passed to `--allowedTools` / `--tools`, the peer steer block is dropped from agent system prompts (a pasted `/sessions/<id>` citation only reminds the agent it is a hub path, not a local file), and the peer core refuses with an explicit `disabled` error as defense in depth — so `berry-bot ping-peer` / `berry-bot inspect-peer` / `berry-bot spawn-peer` from inside a wrapped agent shell fails loudly too. The hub toggle never reaches an operator's interactive terminal (it only applies to bootstrapped agent sessions), so terminal `berry-bot ping-peer` keeps working there unless the env is exported globally.

Additional runner commands:

```bash
berry-bot runner list                      # List active sessions
berry-bot runner stop-session <sessionId>  # Stop a single session managed by the runner
```

Use `--workspace-root <path>` to restrict which directories the runner can browse and spawn sessions in. Repeat the flag to allow multiple directories; supports `~` expansion:

```bash
berry-bot runner start --workspace-root ~/projects --workspace-root ~/work
```

Without `--workspace-root`, directory browsing and spawning both accept paths
anywhere the runner's OS account can access. The iOS directory picker starts
at the home directory and can navigate above it. Configuring roots restricts
both browsing and spawning to those roots, including symlink targets.

For running the hub and runner as persistent background services (pm2, launchd, systemd), see [Deployment](./deployment.md). Supervised installs should set `BERRY_RUNNER_SUPERVISED=1` on the runner process (systemd `Environment=` / pm2 `--env`) so the web **Restart** control can safely stop-runner knowing the supervisor will cold-start it.

### Multi-machine hubs

You can run **one hub** and **runners on many machines** (each machine installs its own CLI). When you upgrade the hub, upgrade the Berry Bot CLI on every machine that parents sessions. After the CLI binary on disk changes, that machine’s runner normally **self-restarts** via version handoff (unless `BERRY_DISABLE_VERSION_HANDOFF=1`). Until a runner reports the capabilities the hub requires, the web UI shows a **Runner out of date** banner (minimizable / snoozeable) with the host name and upgrade steps. The banner’s per-host **Restart** is only an escape hatch when handoff is stuck or disabled — the hub never downloads or installs packages on remotes.

## Security notes

- Keep tokens secret; see [Rotating the access token](./authentication.md#rotating-the-access-token) for what rotation revokes
- Use HTTPS for public access
- Restrict CORS origins in production

<details>
<summary>Firewall example (ufw)</summary>

```bash
ufw allow from 192.168.1.0/24 to any port 3006
```
</details>
