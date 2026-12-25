# Berry Bot CLI

Choose a supported coding agent from your terminal and control its sessions remotely through the Berry Bot hub. See the [supported agents](../docs/guide/agents.md).

Install `@berry/cli` to get the `berry-bot` workbench command. The independent Berry agent still runs as `berry`; use `berry-bot berry` to start it through the workbench.

### Upgrading

`BERRY_*` settings take precedence over legacy `HAPI_*` values at startup. Without an explicit `BERRY_HOME`, the CLI and hub use `~/.berry-bot` or, if only `~/.hapi` exists, continue using that directory in place. Set `BERRY_HOME` explicitly if both exist and you need the older history. The MCP server ID `hapi`, tool prefix `mcp__berry__`, and persisted protocol fields remain unchanged for existing integrations.

## What it does

- Starts Claude Code sessions and registers them with berry-hub.
- Starts Codex mode for OpenAI-based sessions.
- Starts Cursor Agent mode for Cursor CLI sessions.
- Starts Grok Build locally or via ACP for remote sessions.
- Starts OpenCode mode via ACP and its plugin hook system.
- Starts DeepSeek Harness through an external ACP stdio server.
- Provides an MCP stdio bridge for external tools.
- Manages a background runner for long-running sessions.
- Includes diagnostics and auth helpers.

## Typical flow

1. Start the hub and set env vars (see ../hub/README.md).
2. Set the same CLI_API_TOKEN on this machine or run `berry-bot auth login`.
3. Run `berry-bot` to choose an agent, or `berry-bot <agent>` to start one directly.
4. Use the web app or Telegram Mini App to monitor and control.

## Commands

### Session commands

- `berry-bot` - Choose an agent interactively. Unavailable agents are shown with a reason and cannot be selected.
- `berry-bot claude` - Start a Claude Code session (passes through Claude CLI flags).
- `berry-bot codex` - Start Codex mode. See `src/codex/runCodex.ts`.
- `berry-bot codex resume <native-thread-id>` - Resume a Codex conversation by its native thread ID. For a Berry Bot session ID, use `berry-bot resume <id>`.
- `berry-bot codex-desktop setup [--restart]` - Opt in once on macOS to sync loaded ChatGPT Codex conversations with Berry Bot automatically. `berry-bot codex-desktop remove [--restart]` stops that sync without stopping the daemon.
- `berry-bot attach <native-thread-id> --socket /absolute/private/engine.sock` - Experimental macOS foreground bridge to an already-loaded external Codex thread. Independent of owned `berry-bot codex`; no server launch, native config injection or automatic Runner discovery. `--list` lists eligible loaded threads; `--new-view` explicitly replaces a history-rewrite-frozen projection.
- `berry-bot detach <berry-bot-session-id>` - Disconnect an attached worker only; leave the external server, turn and native queue intact. See [external bridge limits and acceptance status](../docs/guide/codex-shared-sessions.md#experimental-external-desktop-bridge-macos).
- `berry-bot cursor` - Start Cursor Agent mode. See `src/cursor/runCursor.ts`.
  Supports `berry-bot cursor resume <chatId>`, `berry-bot cursor --continue`, `--mode plan|ask`, `--yolo`, `--model`.
  Local and remote modes supported; new remote sessions use `agent acp`. Pre-ACP sessions retain the legacy `agent -p` stream-json resume path.
- `berry-bot grok` - Start Grok Build mode. See `src/grok/runGrok.ts`.
- `berry-bot copilot` - Start GitHub Copilot mode.
- `berry-bot kimi` - Start Kimi mode.
- `berry-bot agy` - Start Antigravity mode (remote-only).
- `berry-bot pi` - Start Pi mode (remote-only).
- `berry-bot opencode` - Start OpenCode mode via ACP. See `src/opencode/runOpencode.ts`.
  Note: OpenCode supports local and remote modes; local mode streams via OpenCode plugins.
- `berry-bot dsh` - Start DeepSeek Harness through ACP. See `src/dsh/runDsh.ts`.
  DSH is remote-only and its ACP server must be configured separately.
- `berry-bot resume [sessionId]` - List resumable sessions for this machine or resume one locally.
- `berry-bot ping-peer <session-id-prefix> <message>` - Message another session. Inactive targets are refused (exit 5) unless `--wake` resumes them first. Prefer this or MCP `ping_peer` / `list_peers` over reinventing JWT+curl. Also `--message-file` / `--list [--all]` (active sessions with machine and cwd; `--all` includes inactive; rows mark `[waiting]` = a pending permission or question, `[background]` = declared background tasks). `--receipt hub|caller` chooses where the reply is awaited (see below).
- `berry-bot spawn-peer --dir PATH --name TITLE --message-file -` - Spawn a session and deliver a required first message. Optional `--machine ID|hostname` targets another runner (resolved via GET /api/machines); `--dir` must exist on the target, and `--session-type worktree` requires it to be a git repository. Machine spawn HTTP 200 is not a working peer; this command fails if the remit does not land. Prefer MCP `spawn_peer`. `--receipt hub|caller` as for ping-peer; `--item N [--bot ID]` attaches the new session to a bot ledger item as its worker.
- `berry-bot peer-answer <session-id-prefix> <requestId> --approve | --deny` or, for a question, `[--option <text|n>]… [--text "…"] [--question <n>]` / `[--answer <n>=<text|n>]…` / `--deny` - Answer another session's pending request on its behalf. A permission prompt takes exactly `--approve` or `--deny`. A structured question (`AskUserQuestion`, `ask_user_question`, `CursorAskQuestion`, `request_user_input`) is canceled with `--deny` or answered completely: one question with `--option` (exact option text or 1-based number; never passed through as free text) / `--text`, several with one `--answer <n>=…` per question; a missing question is refused and nothing is sent. Find the id with `berry-bot inspect-peer` (pending requests) or look for rows marked `[waiting]` in `berry-bot ping-peer --list` / `list_peers` output.
- `berry-bot item add|set|ask|comment|list|show|done|cancel` - A bot's ledger of deliverables and decisions (hub `bot_items`): `add <title> [--detail] [--worker <sessionId>]`, `set <n> [--status …] [--worker <sessionId>|none] [--snooze-until <time>|none]`, `ask <n> --question "…" [--option "…" …] [--recommended N]` (puts the item to the owner; their comment comes back as a new message), `list [--all]`, `show <n>`, `done <n>`, `cancel <n>`. `<n>` is the number (as printed, `#12`, or plain `12`) or the item id; `none` detaches the worker / clears the snooze; `--` ends the flags for a title that starts with `-`. The bot is `BERRY_BOT_ID`, else `--bot <id>`. Same implementation as MCP `bot_item`. Exit codes as for `berry-bot task`.
- `berry-bot task add --every 2h --text "…" [--start-at …] [--max-runs N] | add --at "…" --text "…" | add --queue --every 30m --text "…" --text "…" | list | pause|resume|delete <taskId>` - Schedules for a session, run by the hub (it resumes the session when due): a repeating prompt, a one-shot at a given time (`--at`, listed as "once", removed once its prompt was taken), or a queue of prompts. The session is `BERRY_SESSION_ID`, else `--session <id>` (inside a bot's session `--session` must be this session — a bot schedules only itself, `--session <other>` is refused with exit 5 and nothing is sent; outside a bot session any session is allowed). The output names the next run. Same implementation as MCP `bot_task`. A bare date (`2026-11-28`) means local midnight. Exit codes (also `berry-bot item`, `berry-bot peer-answer`): 2 bad arguments or peer tools disabled, 3 auth, 4 no such task / session, 5 refused by the hub, 1 other.
- `berry-bot usage [--since 24h|7d|<ISO>|<ms>] [--until …] [--json]` - When agents were working across every machine on the hub, from `GET /api/activity`. `--json` prints one `berry.activity.v1` report for other tools (time trackers); errors go to stderr with exit codes 2 (arguments), 3 (no token or refused), 4 (hub too old), 1 (other).
- `berry-bot inspect-peer <session-id-or-prefix>` - Read-only peer metadata + recent message text (no resume). Prefer this or MCP `inspect_peer` when a user cites `[title](/sessions/<id>)` or Copy-reference `See session "…" (/sessions/<id>) for context`. `/sessions/<id>` is a hub path, not a local file. Optional `--limit`.
- `berry-bot set-mode <session-id-or-prefix> <mode>` - Change the permission mode of an existing session, like the web permission picker. Active sessions switch immediately; inactive ones use it on next resume. An invalid mode prints the modes allowed for that agent.
- `berry-bot job set|update|clear|list|run` - Attach long-running outliving work to a session so the list UI shows progress while the agent is idle (`miuiadmin/berry-bot#1404`). Prefer `"$BERRY_SESSION_ID"`. Heartbeat via `update` (or `run`); honest `--remaining` or `--done`/`--total` (omit counts if unknown — never invent a percent). Late-attach clock fix: `set --started-at <epoch-ms>` or clear+set. See `docs/guide/session-jobs.md` and `berry-bot job --help`.

Peer messages default to `auto`: use the target's live capabilities and turn
state to steer an active, eligible turn; otherwise queue. Inactive peers require explicit `wake: true`; awakened peers enter the ordinary queue. This applies to every steering-supported
flavor: remote Claude, Pi, Codex, OpenCode, Antigravity on agy acp, and Cursor ACP.
Unsupported agents and legacy Cursor sessions queue instead. Prefer auto for routine collaboration
when queueing is an acceptable fallback.

Use explicit `queue` for non-urgent updates that can wait. Use `steer` for
important, time-sensitive findings the peer needs to know now, not after its
current turn: a correction that invalidates its assumptions, a blocker, or a
result that changes its next action. State why it matters now and what the peer
should adjust.
Explicit steer rejects unsupported agents, idle targets, and inactive targets
before sending. It does not abort the current turn or guarantee an immediate
response. MCP `ping_peer` accepts the same optional
`deliveryMode: "auto" | "queue" | "steer"` field. Auto is a peer-sender policy;
ordinary web/native chat delivery is unchanged.

Peer messages never wake an inactive session by default: `ping_peer` refuses
with `inactive` and sends nothing. Pass MCP `wake: true` (CLI `--wake`) only
when the user asked or the handed-off work requires that peer to act. Agents
should message only peers tied to their task (a cited session, their Parent,
peers they spawned or were handed off to), `inspect_peer` an unfamiliar peer's
machine, cwd, and recent work before messaging it, and never broadcast.
`list_peers` returns active sessions only unless `includeInactive: true`.

```bash
berry-bot ping-peer <session-id> 'The dependency is ready' --delivery-mode auto
berry-bot ping-peer <session-id> 'Run the next check' --delivery-mode queue
berry-bot ping-peer <session-id> 'Use the corrected input path' --delivery-mode steer
```

Every submission retains one `ping-peer-` localId. Auto first stores an ordinary
queued message, then tries the existing queued-message Steer action when the
live target is eligible. A steer rejection or unconfirmed steer response retains
that same accepted message without resending or retrying the action. The
receipt and progress output say whether steering was not attempted, rejected by
the Hub, or not confirmed with delivery unresolved. An
`accepted` receipt proves Hub acceptance, not whether the message remains queued
or has already been consumed. Actual runtime acknowledgements determine delivery.

Steer success reports `steered`, or `invoked` when consumption won the race.
Explicit steer still reports an error if steering cannot be confirmed after
acceptance, including the original localId. Initial send failures or ACK loss
are never converted into successful auto fallback. Inspect the target before
retrying an unconfirmed send; do not automatically resend the prompt.

The picker lists agents alphabetically by command name. Use Up/Down and Enter
to choose; Esc or Ctrl-C cancels. It appears on every bare invocation, even
when only one agent is available. No default agent or selection is saved.

Scripts and non-interactive shells must specify an agent. Old implicit-Claude
commands such as `berry-bot --yolo`, `berry-bot --resume`, and `berry-bot "prompt"` now report
an error; use `berry-bot claude --yolo`, `berry-bot claude --resume`, or
`berry-bot claude "prompt"` instead.

`berry-bot --help`, `berry-bot -h`, and `berry-bot help` show only Berry Bot's help, without starting
a session or requiring an installed agent. `berry-bot --version` / `berry-bot -v` show
Berry Bot's version. Flags after an agent name are handled by that agent's existing
integration; supported flags vary by agent. Berry Bot does not translate or append
agent help text.

### Resume a remote session locally

```bash
berry-bot resume
berry-bot resume <session-id>
```

`berry-bot resume` lists resumable sessions for the current machine. `berry-bot resume <session-id>` hands off an active remote session and opens the same Berry Bot session in the local terminal.

For Codex, the terminal and Web stay usable at the same time. Closing the
original terminal stops a terminal-started run, but its history remains
resumable. Sessions started from the Web run under the Runner; closing a
terminal attached later does not stop them. **End session** archives the
selected conversation. See [Codex usage and limits](../docs/guide/codex-shared-sessions.md)
for details.

### Answer local Claude prompts from Berry Bot

In a local Claude session started by `berry-bot claude`, main-session `AskUserQuestion`
questions and tool permission prompts can also be answered from the web app.
The terminal dialog stays usable; answering does not restart Claude or switch
the session to remote mode. Claude arbitrates terminal/web races, and Berry Bot
records the native result rather than assuming the web response won.

The bridge uses Claude's `PermissionRequest` hook, not a blocking
`PreToolUse` approval gate. An unanswered remote request expires after one
hour; expiration, disconnection, or bridge failure leaves the native prompt
available. Local answers/cancellation, session changes, and mode switches
withdraw stale web controls. Cancellation detection may wait for the next
transcript scan.

Verified with Claude Code **2.1.221**. Background subagents, `ExitPlanMode`,
and requests that cannot be unambiguously matched to a native tool call remain
terminal-only. Earlier Claude versions have not been verified.

### Authentication

- `berry-bot auth status` - Show authentication configuration and token source.
- `berry-bot auth login` - Interactively enter and save CLI_API_TOKEN.
- `berry-bot auth logout` - Clear saved credentials.

See `src/commands/auth.ts`.

### Runner management

- `berry-bot runner start` - Replace any existing runner and start a detached process with the supplied flags/environment.
- `berry-bot runner stop` - Stop runner gracefully; agent sessions stay alive.
- `berry-bot runner start-sync` - Run in the foreground (for a process supervisor).
- `berry-bot runner status` - Show runner diagnostics.
- `berry-bot runner list` - List active sessions managed by runner.
- `berry-bot runner stop-session <sessionId>` - Terminate specific session.
- `berry-bot runner logs` - Print path to latest runner log file.

Both `start` and `start-sync` accept repeatable `--workspace-root <path>` (or `--workspace-root=<path>`). When set:

- The web `/browse` page surfaces scoped file trees rooted at those paths.
- The runner refuses `list-directory` and `spawn-session` requests for paths outside the configured roots.
- The runner can serve read-only file, Git, and ripgrep requests for inactive
  sessions through its machine-scoped `workspace-file-access` capability.
- `~` and `~/foo` are expanded.

Omitting the flag keeps manual session spawning unrestricted and leaves the
web `/browse` feature disabled. Machine directory lookups used by session
autocomplete and native pickers are still available, but are limited to the
runner's home directory.

See `src/runner/run.ts`.

### Diagnostics

- `berry-bot doctor` - Show full diagnostics (version, runner status, logs, processes).
- `berry-bot doctor clean` - Kill runaway Berry Bot processes.

See `src/ui/doctor.ts`.

### Other

- `berry-bot mcp` - Start MCP stdio bridge. See `src/codex/happyMcpStdioBridge.ts`.
- `berry-bot hub` - Start the bundled hub (single binary workflow).
- `berry-bot server` - Alias for `berry-bot hub`.

### Codex round timing

Completed live Codex turns persist their duration in the message stream, so Web
and PWA response details keep the same Round duration after refresh or a cached
tail reload. Local transcript timing uses the original start and completion
timestamps; imported history and turns without an observed live start do not
receive a new duration.

### Codex model catalog

To use an existing static Codex model catalog, set
`BERRY_CODEX_MODEL_CATALOG_JSON` on the CLI/runner machine to an absolute path
or `~/...`. Berry Bot passes it as `-c model_catalog_json=...` to standalone and
shared app-servers, including resumed sessions. This explicit Berry Bot setting
has precedence over Codex configuration files; an explicit launch
`-c 'model_catalog_json="/path/to/catalog.json"'` takes precedence over Berry Bot.

When unset, Berry Bot adds no catalog override and Codex uses its normal configuration
and discovery. You can also configure `model_catalog_json` directly in Codex's
`config.toml`. Berry Bot does not inspect, generate, refresh or copy catalogs or
credentials, and does not start extra processes to prepare them. Codex validates
catalog contents during its normal startup and reports invalid files itself.
Use a complete catalog appropriate for the current provider/account and update
it when availability changes; a static catalog bypasses native discovery.

Paths support macOS, Linux and Windows, including spaces. Restart the runner
after changing its environment; existing servers use the new setting after
they are safely stopped and resumed. Inference traffic is unaffected.

### Codex MCP servers

Codex sessions keep the MCP servers configured in the user's Codex
`config.toml`. Berry Bot adds its own `berry-bot` bridge without replacing other user
servers. When a runner spawn supplies a Codex auth token, it copies only
`config.toml` into a temporary `CODEX_HOME` and writes the supplied `auth.json`,
preserving MCP settings without copying unrelated authentication state.
Without a supplied token, Codex uses the runner's normal Codex home/auth.
The `hapi` server name is reserved by Berry Bot.

On Windows, known package-manager shims (`uvx`, `npx`, `npm`, `pnpm`, `yarn`,
`bunx`, and `.cmd`/`.bat` commands) use a short-lived Berry Bot stdio compatibility
proxy before reaching the configured MCP server. The proxy keeps the original
command and arguments in a session-temporary file and forwards MCP JSON-RPC
bytes without putting environment-variable values into arguments or that file.
Secret and network variables still need to be listed in the MCP entry's
`env_vars` (or supplied through `env`); Berry Bot does not forward the whole host
environment automatically.

## Configuration

See `src/configuration.ts` for all options.

DeepSeek Harness ACP uses the official `dsh` CLI with `--profile acp` by default
(the ACP profile ships with `@deepseek-ai/dsh` since 0.2.0). Override the
executable or its arguments without shell parsing:

```bash
export BERRY_DSH_ACP_COMMAND=dsh-acp-demo
export BERRY_DSH_ACP_CONFIG=/path/to/deepseek-harness/examples/acp-agent/cordis.yml
berry-bot dsh
```

`BERRY_DSH_ACP_CONFIG` maps to `--config` for the configured server. Without
`BERRY_DSH_ACP_COMMAND` it instead applies to the official CLI, which has no
`--config` flag — the path is passed as a `--patch` overlay on top of
`--profile acp`.

For a source checkout, use JSON arguments:

```bash
export BERRY_DSH_ACP_COMMAND=pnpm
export BERRY_DSH_ACP_ARGS_JSON='["--dir", "/path/to/deepseek-harness", "run", "demo:acp"]'
```

The DSH ACP profile restores native context through `session/resume` when
advertised (durable on-disk sessions; the Hub history remains the transcript
source), and a stale stored id falls back to a fresh session with a visible
notice. Model catalogs are exposed through `ListDshModels` and selected per
turn via `session/set_config_option` (reasoning effort likewise rides the
`thought_level` config option). MCP servers are injected at session/new —
Berry Bot mounts its berry-bot MCP bridge there, including `ask_user_question` for
DSH's automation-only profile. Permission policy is enforced Berry Bot-side
through the shared ACP permission bridge: launch with `--permission-mode` or
`--yolo` (pinned into the child env as the `DSH_PERMISSION_MODE` sandbox
preset at spawn), switch mid-session from the web UI, and `berry-bot resume`
re-applies the stored permission mode and model.

### Required

- `CLI_API_TOKEN` - Shared secret; must match the hub. Can be set via env or `~/.berry-bot/settings.json` (env wins).

### Optional

- `BERRY_API_URL` - Hub base URL (default: http://localhost:3006; also configurable as `apiUrl` in settings).
- `BERRY_HOME` - Config/data directory (default: ~/.berry-bot).
- `BERRY_EXPERIMENTAL` - Enable experimental features (true/1/yes).
- `BERRY_AGENT_ACP_COMMAND` / `BERRY_AGENT_ACP_ARGS_JSON` - Override the independent Berry agent command and its JSON argument array (default: `berry acp`).
- `BERRY_EXTRA_HEADERS_JSON` - JSON object of extra headers to send on CLI → hub requests, e.g. `{"Cookie":"CF_Authorization=..."}`. Can also be set as the `extraHeaders` object in `~/.berry-bot/settings.json` (environment variable wins).
- `BERRY_CLAUDE_PATH` - Path to a specific `claude` executable.
- `BERRY_DSH_ACP_COMMAND` - ACP server executable for `berry-bot dsh` (default: `dsh` with `--profile acp`).
- `BERRY_DSH_ACP_CONFIG` - Optional config path for the configured DSH ACP server (`--config` with `BERRY_DSH_ACP_COMMAND`, `--patch` overlay on the default official CLI).
- `BERRY_DSH_ACP_ARGS_JSON` - Optional JSON array of ACP server arguments.
- `BERRY_DSH_STREAM_BRIDGE` - DSH live-stream sidecar bridge toggle (`0` disables, `1` forces). Defaults on for the official `dsh --profile acp` CLI: streams reasoning/text before the committed ACP message and surfaces model-retry, context-compaction and long tool-call generation notices.
- `BERRY_HTTP_MCP_URL` - Default MCP target for `berry-bot mcp`.

### Runner

- `BERRY_RUNNER_HEARTBEAT_INTERVAL` - Heartbeat interval in ms (default: 60000).
- `BERRY_RUNNER_HTTP_TIMEOUT` - HTTP timeout for runner control in ms (default: 10000).
- `BERRY_RUNNER_WEBHOOK_TIMEOUT_MS` - Session-start webhook timeout in ms (default: 15000); raise for slow agent startup/resume.
- `BERRY_DISABLE_VERSION_HANDOFF` - Set to `1` to disable automatic runner replacement on CLI binary changes.
- `BERRY_RUNNER_SUPERVISED` - Set to `1` only when a supervisor restarts the runner after exit; enables the web Restart control's supervised path.

### Worktree (set by runner)

- `BERRY_WORKTREE_BASE_PATH` - Base repository path.
- `BERRY_WORKTREE_BRANCH` - Current branch name.
- `BERRY_WORKTREE_NAME` - Worktree name.
- `BERRY_WORKTREE_PATH` - Full worktree path.
- `BERRY_WORKTREE_CREATED_AT` - Creation timestamp (ms).

### Set for the wrapped agent

- `BERRY_SESSION_ID` - The current Berry Bot session ID, available inside agent shells. Use it in scripts that target the current conversation without listing sessions.
- `BERRY_BOT_ID` / `BERRY_BOT_NAME` - Set only when the hub marks this session as a bot's home chat (`botId` on the bootstrap row). Shell helpers (`berry-bot item`, `berry-bot task`, `berry-bot spawn-peer --item`, `--receipt` defaults) act for that bot; an ordinary session (including a worker opened from the bot's shell) clears any inherited value.
- An explicitly configured `BERRY_API_URL` is also made available to agent shells. Berry Bot does not copy settings-backed `CLI_API_TOKEN` secrets into the agent environment; credentials already present in the parent environment may still be inherited. Web Terminal PTYs (session Terminal button) strip hub secrets and agent-context markers (`BERRY_AGENT_CONTEXT`, `CURSOR_AGENT`, …) and set `BERRY_USER_TERMINAL=1` so operator tools treat that shell as human-facing.

For peer discovery and messaging, use the session's MCP `list_peers`,
`inspect_peer`, and `ping_peer` tools, or the corresponding CLI commands.
To create a new peer with work attached, use MCP `spawn_peer` or `berry-bot spawn-peer`.
The first message is required and verified in the transcript before success;
machine-spawn HTTP 200 alone does not prove the task was delivered. In-session
spawns add a Parent `[title](/sessions/<uuid>)` citation so parent renames do not
change its identity.
With `waitForReply` on `ping_peer` or `spawn_peer`, the peer's reply is posted
back into the calling session when the peer's turn ends (Pi peers are not
supported). The caller's CLI process does the polling, so if that process exits
first, the reply is not posted back; it stays in the peer session.
`replyVia: "hub"` (CLI `--receipt hub`) instead registers a receipt
(`POST /api/sessions/:childId/receipts`): the hub posts the reply into the
calling session when the peer's turn ends, wakes it if needed, works for every
agent flavor and survives a runner restart. It is the default in a bot's home
chat (`BERRY_BOT_ID`); everywhere else nothing is posted unless asked. If the
hub cannot register the receipt, MCP falls back to the in-process watch and
says so; a shell command only reports it (it cannot keep a watcher alive).
`replyVia: "caller"` (`--receipt caller`) is the in-process watch and overrides
`waitForReply`; from a shell it blocks until the reply is posted (up to 6h).
Bots: a session the hub marks as a bot's home chat also gets MCP `bot_item` /
`bot_task` (ledger and schedules; shell twins `berry-bot item` / `berry-bot task`), and
workers it opens with `spawn_peer` carry a short worker contract (report
results; ask before irreversible actions). Only Claude Code is
supported as a bot's brain today: the hub refuses other flavors when a bot is
created, and the other flavors' shared engines drop `BERRY_BOT_ID` from their
environment, so their shell helpers never act for a bot.
On a remote runner host, configure the matching hub URL and token so shell
commands reach the same hub (`berry-bot auth login` saves the token).

For example, this source-checkout helper displays an image in the current
session when MCP is unavailable:

```bash
bun scripts/tooling/berry-bot-display-image.mjs /absolute/path/to/image.png "optional title"
```

## Session lifecycle invariants

- Runner waits up to 30 seconds for Codex startup (15 seconds for other agents),
  overridable with `BERRY_RUNNER_WEBHOOK_TIMEOUT_MS`. A Codex startup deadline
  returns an unconfirmed result and keeps its process tracked; a late webhook
  completes the same session. Wait for that row or explicitly stop it rather
  than creating duplicates. Process exit and explicit stop still clean up the
  child. The Hub gives Codex spawn RPCs 60 seconds for preflight plus startup.
- On macOS, when the spawner's responsible process goes away with it (a runner
  started by launchd, directly or through the npm launcher `bin/berry-bot.cjs`,
  which passes `BERRY_LAUNCHER_PID`), every detached `spawnHappyCLI` child
  (sessions, runner handoff, runner start) is started with
  `BERRY_DISCLAIM_RESPONSIBILITY=<spawner pid>`. In a direct child of that pid,
  the entry hook clears the variable and re-executes the same executable in
  place so the child becomes its own responsible process; the pid, stdio and
  cwd are unchanged. Without this, a session kept alive across a runner restart
  loses LAN access for every new process in its tree (macOS Local Network
  check, `EHOSTUNREACH`) once the old runner is gone. Spawners started from
  Terminal or SSH keep the inherited responsibility (and its implicit LAN
  allowance). Binaries without the hook ignore the variable; any failure in the
  hook falls back to a plain exec or to continuing in-process, and is logged.
  Implementation: `src/runtime/disclaimExec.ts`, `src/runtime/responsibility.ts`.

When changing agent bootstrap, handoff, or shared-session plumbing:

- One conversation keeps one Berry Bot session id. `BERRY_SESSION_ID` is exported into the agent process at bootstrap and cannot change afterwards, so a resume must pick the Berry Bot session *before* the agent starts. Terminal `berry-bot claude --resume <id>` / `--continue` look up the owning session (`GET /cli/sessions/resume-target-by-agent`, which also matches rotated-away ids in `claudeSessionIdHistory`) and reopen it with `--existing-session-id`, handing an active remote session over first, asking the hub to clear a hub-authored archive on an inactive one (`POST /cli/sessions/:id/prepare-local-resume`; bootstrap still refuses hub-archived rows), and refusing one already controlled by another terminal; bare `--resume` uses the `berry-bot resume` picker filtered to Claude. `--fork-session` and conversations unknown to Berry Bot start a new session. Implementation: `src/claude/resumeIdentity.ts`, `src/commands/resume.ts` (`prepareLocalResume`).
- Hub agent-id dedup remains the safety net for older CLIs and races. Every merge that deletes a row writes a `session_redirects` entry, so a merged-away id keeps resolving to the survivor for callers that rebind to the returned id: CLI REST always, web `/api` requests via the `x-berry-follow-session-redirects: 1` opt-in (native clients omit it and get the plain 404). Sockets and job ownership use the strict lookup.
- Handoff-capable integrations use `local` (terminal) and `remote` (web-controlled) ownership modes. Codex instead supports concurrent clients without ownership switching; see [Codex shared sessions](../docs/guide/codex-shared-sessions.md).
- Ordinary wrappers export `BERRY_SESSION_ID` after bootstrap. Shared Codex uses a per-root MCP bridge and `shell_environment_policy.set.BERRY_SESSION_ID`; never put one root's ID into the shared app-server environment. Implementation: `src/codex/shared/root.ts`, `src/codex/shared/runtime.ts`.
- Gemini remains a historical wire flavor, not a launchable integration. Use the [supported-agent guide](../docs/guide/agents.md) for the launchable set.

## Storage

Data is stored in `~/.berry-bot/` (or `$BERRY_HOME`):

- `settings.json` - User settings (machineId, token, onboarding flag). See `src/persistence.ts`.
- `runner.state.json` - Runner state (pid, port, version, heartbeat).
- `logs/` - Log files.

## Requirements

- Install and authenticate the agent you want to use. Claude CLI (`claude` on PATH) is required only for `berry-bot claude`.
- Cursor Agent CLI installed (`agent` on PATH) for `berry-bot cursor`. Install: `curl https://cursor.com/install -fsS | bash` (macOS/Linux), `irm 'https://cursor.com/install?win32=true' | iex` (Windows).
- Grok Build CLI installed (`grok` on PATH) for `berry-bot grok`. Authenticate with `grok login --device-auth` on headless runner machines, or set `XAI_API_KEY`.
- OpenCode CLI installed (`opencode` on PATH).
- Bun 1.4.4 for building from source.

## Build from source

From the repo root:

```bash
bun install
bun run build:cli                 # Type-check the CLI; no executable output
bun run --cwd cli build:exe       # Host-platform executable in cli/dist-exe/<target>/
```

For an all-in-one binary that also embeds the web app:

```bash
bun run build:single-exe
```

## Large Codex thread recovery

Cold resumes and established internal subscriptions exclude inline turns; Berry Bot
reads history separately. The initial root subscription retains the existing
response behavior so empty native threads can initialize their history source.
This does not truncate the native rollout or reduce the context restored by Codex.

For exceptionally large threads, set `BERRY_CODEX_LAZY_HISTORY_IDS` to a
comma-separated list of native Codex thread IDs in the Runner environment before
starting the Runner. Only these roots replay their newest turn when reading
paginated history and skip child history replay. Other threads retain full replay;
legacy native threads without paginated history still use the full-history path.
Descendant discovery and subscriptions to loaded children are retained, including
after reconnect, so pending questions and live child events can still reach Berry Bot.

This option favors recovery latency over Hub history completeness. It does not
implement UI-driven pagination or asynchronous backfill. Older turns and child
traces missing from the Hub may remain missing after reconnect; messages with an
uncertain delivery state may need manual inspection if their acceptance evidence
is in an older turn. Native rollout files remain intact. Historical fork checks
still read complete history when the message-to-turn mapping is already known;
older messages without that mapping cannot be forked through the Hub. A single
turn can still be large, so this is a turn limit rather than a byte limit.

## Source structure

- `src/api/` - Hub communication (Socket.IO + REST).
- `src/claude/` - Claude Code integration.
- `src/codex/` - Codex mode integration.
- `src/cursor/` - Cursor Agent integration.
- `src/grok/` - Grok Build native TUI + ACP integration.
- `src/agent/` - Shared support for ACP-compatible agents.
- `src/opencode/` - OpenCode ACP + hook integration.
- `src/runner/` - Background service.
- `src/commands/` - CLI command handlers.
- `src/ui/` - User interface and diagnostics.
- `src/modules/` - Tool implementations (ripgrep, difftastic, git).

## Releasing

From the repository root, `bun run release-all <version>` updates the CLI package,
shared app version, iOS `MARKETING_VERSION` (app and notification extension, all
configurations), and Android's default `versionName`, then commits, tags `v<version>`,
and pushes. It requires a clean working tree on `main`. Use `--dry-run` to preview
without changing files. iOS `CURRENT_PROJECT_VERSION` remains managed separately; Android's
`versionCode` is the git commit count, and its `-PberryVersionName` override is preserved.

The pushed tag triggers `.github/workflows/release.yml`, which builds all binaries,
runs `bun run --cwd cli publish-npm`, and creates the GitHub Release. npm publishing
uses [Trusted Publishing](https://docs.npmjs.com/trusted-publishers) (OIDC), so no npm
token is involved; each `@berry/cli*` package must list `miuiadmin/berry-bot` /
`release.yml` as its trusted publisher on npmjs.com. The main npm package is
published only once every platform version is visible in the public npm registry.
The visibility check waits up to 30 minutes by default; set the repository Actions
variable `NPM_PUBLISH_WAIT_TIMEOUT_SECONDS` to override it. If it times out, wait
until the listed versions are visible and re-run the same workflow. Already
published packages are skipped.

`setup-bun` reads the build version from the root `package.json`'s `packageManager`.
Keep local release builds on that version too. Bun 1.4.0 produces invalid
darwin-arm64 signatures that macOS 27 rejects with `SIGKILL`; Bun 1.4.4 includes
the [upstream signing fix](https://github.com/oven-sh/bun/pull/39837).

## Related docs

- `../hub/README.md`
- `../web/README.md`
