---
description: "Coding agents supported by Berry Bot (Claude Code, Codex, Cursor, Grok Build, OpenCode, Kimi, Copilot, Antigravity, Pi, DeepSeek Harness) and which features each supports."
---

# Supported Agents

Berry Bot is a wrapper around AI coding agents. One CLI (`berry-bot <agent>`) starts any supported agent locally and exposes the same session for remote control from the web app, PWA, and Telegram — with permission prompts, message queueing, and seamless handoff between terminal and phone.

Run `berry-bot` without arguments to choose an agent interactively. The picker shows
all supported agents alphabetically by command name; missing or misconfigured
agents are disabled with a reason. Scripts must use `berry-bot <agent> [options]`.
`berry-bot --help` shows Berry Bot's own help. Options after an agent name belong to that
agent's integration; their supported syntax varies by agent.

## Support matrix

| Agent | Command | Integration | Local | Remote | Permission modes | Resume |
|-------|---------|-------------|:-----:|:------:|------------------|:------:|
| Claude Code | `berry-bot claude` | Terminal wrapper (local) + `claude` in stream-json mode (remote) | ✓ | ✓ | `default` `acceptEdits` `auto` `bypassPermissions` `plan` | ✓ |
| Codex | `berry-bot codex` | Native terminal + `codex app-server` (Codex 0.154.0+) | ✓ | ✓ | `default` `read-only` `autoReview` `yolo` (+ `plan` collaboration mode) | ✓ |
| Cursor Agent | `berry-bot cursor` | ACP (`agent acp`); legacy stream-json resume | ✓ | ✓ | `default` `plan` `ask` `debug` `autoReview` `yolo` | ✓ |
| Grok Build | `berry-bot grok` | ACP (`grok agent stdio`) | ✓ | ✓ | `default` `auto` `plan` `bypassPermissions` | ✓ |
| GitHub Copilot | `berry-bot copilot` | ACP (`copilot --acp --stdio`) | ✓ | ✓ | `default` `read-only` `safe-yolo` `yolo` | ✓ |
| Kimi | `berry-bot kimi` | ACP (`kimi acp`) | ✓ | ✓ | `default` `read-only` `safe-yolo` `yolo` | ✓ |
| OpenCode | `berry-bot opencode` | ACP (`opencode acp`) | ✓ | ✓ | `default` `plan` `yolo` | ✓ |
| DeepSeek Harness | `berry-bot dsh` | ACP (`dsh --profile acp` or configured server) | — | ✓ | `default` `read-only` `safe-yolo` `yolo` | ✓ |
| Hermes | `berry-bot hermes` | ACP (`hermes acp`) | — | ✓ | `default` `safe-yolo` `yolo` | ✓ |
| Berry Agent | `berry-bot berry` | ACP (`berry acp`) | — | ✓ | `default` `read-only` `safe-yolo` `yolo` | ✓ |
| ZCode | `berry-bot zcode` | ACP via community bridge (`zcode-acp-server` driving the ZCode app CLI) | — | ✓ | `default` `read-only` `safe-yolo` `yolo` | ✓ |
| Antigravity (agy) | `berry-bot agy` | ACP (`agy acp`, agy 1.5.0+); persistent stream-json for older agy | — | ✓ | `request-review` `acceptEdits` `plan` `always-proceed` | ✓ |
| Pi | `berry-bot pi` | `pi --mode rpc` (JSON-line RPC over stdio) | — | ✓ | none (always auto-approve) | ✓ |
| Gemini CLI | — | **Removed** — Google sunset the consumer Gemini CLI (2026-06-18) | — | — | — | — |

Gemini is no longer launchable: `berry-bot gemini` is kept as a tombstone command that prints a clear error, and existing Gemini sessions remain viewable in the web UI but cannot be resumed.

### Feature support

Steer, effort and history controls apply to sessions under remote control. The web UI shows a control only when the running session supports it; "probed" means Berry Bot checks the installed agent build at runtime and hides the control on builds without it.

| Agent | Steer | Effort switch | Fork / rewind | Branch | Import local history |
|-------|:-----:|:-------------:|:-------------:|:------:|:--------------------:|
| Claude Code | ✓ | ✓ | Fork current point | ✓ | ✓ |
| Codex | ✓ | ✓ (reasoning effort) | Fork (no rewind) | ✓ | ✓ |
| Cursor Agent | ✓ (ACP sessions) | — | — | — | — |
| Grok Build | — | ✓ | Probed | — | — |
| GitHub Copilot | — | ✓ | — | — | — |
| Kimi | — | ✓ | — | — | — |
| OpenCode | ✓ | ✓ (reasoning effort) | Probed (OpenCode v2) | — | ✓ |
| DeepSeek Harness | — | ✓ (reasoning effort) | — | — | ✓ |
| Antigravity | ✓ (ACP sessions) | ✓ | — | — | — |
| Pi | ✓ | ✓ | Probed | — | ✓ |

- **Steer** delivers a queued message into the running turn instead of waiting for it to end. See [Composer](./composer.md).
- **Fork / rewind** use the agent's native history; **Branch** starts a new Claude Code or Codex session from a Claude Code or Codex conversation's visible history, optionally switching agents. See [Conversation history](./conversation-history.md).
- **Import local history** brings sessions started outside Berry Bot into the session list. See [Import local sessions](./import-local-sessions.md).

Source: `STEERING_SUPPORTED_FLAVORS` in `shared/src/modes.ts`, `shared/src/flavors.ts`, and the per-agent history capabilities in `shared/src/conversationHistory.ts`.

## Common concepts

### ACP

Most remote integrations speak the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) over stdio through a shared Berry Bot backend. ACP gives remote sessions bidirectional permission approval, plan/todo updates, question UI, model catalogs, and session resume via `session/load`. Cursor, Grok, Copilot, Kimi, OpenCode, Antigravity, DeepSeek Harness, Hermes, and Berry Agent remote sessions all run over ACP. DSH's official ACP server is automation-focused and currently supports committed assistant output, cancellation, one-shot permissions, native session resume via `session/resume`, per-turn model switching through `session/set_config_option`, and — since 0.2.2 — client MCP server mounts at `session/new`, which Berry Bot uses to bridge its own MCP tools into DSH sessions; it does not provide live tool/reasoning telemetry. Legacy or incompatible DSH ACP servers fall back to a fresh session when native resume is unavailable. Hermes' ACP adapter similarly resumes through `session/resume` (replaying its transcript, which Berry Bot suppresses in favor of its own Hub history) and exposes models as `category: "model"` config options applied with `session/set_config_option`. Berry Agent's ACP face exposes its SQLite session catalog through `session/list` and `session/resume` without transcript replay, and surfaces models the same config-option way.

### Permission modes

Permission modes are per-agent — each flavor exposes its own set (see the matrix above). Set the mode at launch with `--permission-mode <mode>` or a shortcut flag (`--yolo`, `--plan`, `--auto-review`, depending on the agent), and switch it mid-session from the web UI or with `berry-bot set-mode <session-id-or-prefix> <mode>` (active sessions switch immediately; inactive ones use it on their next resume). Semantics vary per agent; see the per-agent sections below.

### Local and remote mode

Work **locally** in the terminal or **remotely** from web/phone, keeping the same conversation when you hand off. The support matrix shows which interfaces each agent offers; DSH, Hermes, Berry Agent, Pi, and Antigravity accept input only through Berry Bot's remote interface.

- **Remote → local:** continue in the terminal. If it shows the remote-control screen, press double-space to return to local input.
- **Local → remote:** send a message from the web UI or phone; Berry Bot handles the handoff.

See [Seamless Handoff](./how-it-works.md#seamless-handoff) for details.

### Resuming sessions

```bash
berry-bot resume                # Interactive picker of resumable sessions on this machine
berry-bot resume <session-id>   # Resume a specific Berry Bot session
```

`berry-bot resume` reopens the conversation on this machine, including active sessions you were using from your phone. Gemini cannot be resumed. DSH resume depends on the configured ACP server: current DSH ACP profiles restore the native session, while a fresh-session-only server starts a new session with a status message. Pi and Antigravity resume with input still controlled from Berry Bot rather than the terminal. Hermes resume restores the native gateway session through `session/resume`; the history replay it emits is suppressed because the Hub transcript is the UI source. Berry Agent resume restores the native SQLite session through `session/resume`.

### Displaying images

Berry Bot supports two image delivery methods: Markdown images embedded in conversation text and the `display_image` tool.

#### Client support

| Client | Local workspace Markdown images | HTTP(S) Markdown images |
|--------|---------------------------------|-------------------------|
| Web/PWA | Loaded through the authenticated session file API | Loaded directly by the browser |
| Native iOS | Placeholder rows or alternative text; no image loading | Placeholder rows or alternative text, with links where applicable; no inline image loading |
| Native Android | Loaded inline through the hub's authenticated session file API, and openable in the image viewer | Loaded inline directly by the app, and openable in the image viewer |

The native clients can display images delivered through `display_image`. Those generated-image messages use a separate rendering path from Markdown images.

On Android, a Markdown image it cannot render — a denied scheme, a `data:` URL, or a load that failed — falls back to the link or the alternative text instead of leaving a broken image.

#### Local Markdown images in Web/PWA

Use standard Markdown image syntax:

```markdown
![Screenshot](screenshots/result.png)
```

For paths containing spaces, enclose the path in angle brackets:

```markdown
![Screenshot](<screenshots/my result.png>)
```

Local Markdown images must meet these requirements:

- The file exists within the current session's configured working directory. Relative paths resolve from that directory, not from the browser URL or a shell command's temporary working directory.
- The file is no larger than 10 MiB (10,485,760 bytes).
- The file has a supported image extension and can be decoded by the browser.
- The normalized path remains within the session workspace. Out-of-workspace paths and `file:`, `data:`, or `blob:` URLs are not supported.

Recognized extensions are APNG, AVIF, BMP, GIF, ICO, JPEG, JPG, PNG, SVG, TIF, TIFF, and WebP. Recognizing an extension does not guarantee browser decoding; for example, Chromium does not normally display TIFF images. PNG, JPEG, GIF, and WebP are recommended for broad browser compatibility.

Local images are read through the authenticated session file API. The referenced file and the session file-reading connection must remain available. A Markdown reference does not create a permanent attachment.

Reachable HTTP(S) images load directly in the browser. The 10 MiB session-file limit applies to local images, not remote image URLs.

In Web/PWA, successfully loaded Markdown images can be clicked, tapped, or opened from the keyboard to launch the same zoomable fullscreen viewer used by `display_image`. Images keep their inline presentation and `no-referrer` behavior. Loading and failed-image fallbacks do not open a viewer.

#### Using display_image

Use the available Berry Bot `display_image` tool with an absolute filesystem path when:

- The image needs to be viewable in both Web/PWA and native clients.
- The image is outside the session workspace.
- Markdown image delivery is unsuitable, or the user prefers a separate image card.

The MCP tool accepts supported image content up to 25 MiB. Its supported formats differ from Markdown/browser rendering, so a file unsupported by one method is not necessarily supported by the other.

The MCP `display_image` tool presents the image to the user; it does not provide image input to the model for inspection or analysis. Pi's separate `berry_display_image` extension tool also returns image bytes to the model context.

Neither Markdown references nor the current generated-image delivery path guarantee permanent image storage.

#### Choosing a delivery method

Follow an explicit user or workspace preference when supported and permitted. Without a stated preference, use the available `display_image` tool.

For a Web/PWA-only workflow, users can record a preference in their agent's workspace instruction file, such as `AGENTS.md`:

> I use Berry Bot Web/PWA only. Prefer Markdown for local images that meet Berry Bot's workspace, size, and format requirements. Otherwise, use the available `display_image` tool when the file meets that tool's requirements.

Normally show each image once. Do not deliver the same image through both Markdown and a display tool, or redisplay a user-provided image, unless requested.

Check each method's own requirements before using it. Do not switch delivery methods to bypass denied file access or tool approval.


### Mathematical formulas in Berry Bot Markdown

Berry Bot renders LaTeX-style mathematics through KaTeX. When generating or revising Markdown intended for display in Berry Bot, follow these rules exactly:

- Use `\( ... \)` for inline mathematics.
- Use `\[ ... \]` for standalone display mathematics.
- Do not use single-dollar delimiters such as `$x^2$`. Single-dollar math is disabled to prevent currency values such as `$200` from being misinterpreted as formulas.
- `$$ ... $$` remains supported for compatibility, but `\[ ... \]` is preferred for display mathematics.
- Do not put formulas inside inline code, fenced code blocks, or other code content.
- Use only LaTeX commands supported by KaTeX. TikZ is not supported.
- Do not use bare `[ ... ]` as math delimiters.

Before sending a response, check every mathematical expression for the correct delimiters. Rewrite any mathematical `$...$` expression as `\(...\)` or `\[...\]`; preserve ordinary currency text such as `$200` as plain text.

## Cursor Agent

Berry Bot supports [Cursor Agent CLI](https://cursor.com/docs/cli/using) for running Cursor's AI coding agent with remote control via web and phone.

When Cursor resumes mid-idle (for example after a Shell `notify_on_output` wake) and emits ACP activity, Berry Bot bumps session thinking over the normal `session-alive` keepalive so the list does not stay stuck idle. See [FAQ](./faq.md#why-did-my-session-look-idle-when-the-agent-woke-itself).

### Prerequisites

Install Cursor Agent CLI:

- **macOS/Linux:** `curl https://cursor.com/install -fsS | bash`
- **Windows:** `irm 'https://cursor.com/install?win32=true' | iex`

Verify installation:

```bash
agent --version
```

### Usage

```bash
berry-bot cursor                    # Start Cursor Agent session
berry-bot cursor resume <chatId>    # Resume a specific chat
berry-bot cursor --continue         # Resume the most recent chat
berry-bot cursor --plan             # Start in Plan mode (shortcut)
berry-bot cursor --mode plan        # Start in Plan mode
berry-bot cursor --mode ask         # Start in Ask mode
berry-bot cursor --auto-review      # Start with Auto (Smart Auto)
berry-bot cursor --yolo             # Bypass approval prompts (--force)
berry-bot cursor --model <model>    # Specify model
berry-bot cursor --cursor-worktree              # Cursor-native worktree (auto-named)
berry-bot cursor --cursor-worktree feature-x    # Cursor-native worktree (named)
berry-bot cursor --cursor-add-dir ../shared     # Extra workspace root (repeatable)
```

Single-file ACP edits can display the before/after diff even when Cursor delivers it separately from the file path.

### Permission modes

| Mode | Description |
|------|-------------|
| `default` | Standard agent behavior |
| `plan` | Plan mode - design approach before coding |
| `ask` | Ask mode - explore code without edits |
| `debug` | Debug mode - hypotheses + instrumentation |
| `autoReview` | Auto (Smart Auto) - allowlist/sandbox/classifier instead of full YOLO |
| `yolo` | Bypass approval prompts |

Set mode via `--plan` / `--mode` / `--permission-mode` / `--auto-review`, or change from the web UI during a session.

Cursor ACP questions accept the options offered by the agent. Skip leaves the question unanswered; abort cancels it. To provide text outside the listed options, send it as an ordinary chat message (it queues while the question is pending), then choose **Skip** to unblock the turn. The agent receives the text as a follow-up message when the queue drains. Completed question cards retain the selected options.

### Cursor-native worktree & multi-root

- New Session **Worktree** for Cursor uses Cursor's `--worktree` (`~/.cursor/worktrees/<repo>/<name>`), not Berry Bot's sibling-directory worktree.
- Exception: if the spawn `directory` is **already** a linked git worktree (Berry Bot feature worktree, `driver/`, etc.), the runner does **not** pass `--cursor-worktree` — nesting hangs ACP initialize ([#1085](https://github.com/tiann/hapi/issues/1085)). Use the directory as cwd instead.
- Mid-session: send `/worktree`, `/apply-worktree`, `/delete-worktree`, or `/add-dir <path>` (isolated pass-through).
- CLI: `berry-bot cursor --cursor-worktree feature-x --cursor-add-dir ../shared`
- ACP ignores Cursor's plain-text `Using worktree: …` stdout banner so remote `sessionType: worktree` can initialize (fixed in [#1085](https://github.com/tiann/hapi/issues/1085)). Other non-JSON ACP stdout remains a fatal protocol error.

### Slash pass-through (remote)

These commands are isolated in the queue and forwarded to the agent (ACP prompt or legacy `-p`):

`/compress` `/summarize` `/compact` `/model` `/multitask` `/best-of-n` `/worktree` `/apply-worktree` `/delete-worktree` `/add-dir` `/context` `/fork` `/auto-review`

Interactive TUI-only commands (`/config`, `/mcp`, `/sandbox`, `/btw`, `/rewind`, …) are not supported remotely.

### Modes

- **Local mode** - Run `berry-bot cursor` from terminal. Full interactive experience.
- **Remote mode** - Spawn from web/phone when no terminal. New Cursor sessions use `agent acp` with Berry Bot permission approval, plan/question UI, and richer tool updates. Legacy sessions created before the ACP migration may still resume via the old `agent -p` stream-json path temporarily.

### Model errors

Cursor sometimes reports a transient model error inside a turn instead of failing it. Berry Bot detects these, shows a banner in the chat and an indicator in the session list, and sends a notification. **Bridge & retry** re-sends your last message as a one-shot recovery prompt; a new message from you always takes precedence. The hub owner can opt in to automatic retry (off by default).

### Limitations

- **Multitask UI** - `/multitask` is slash-driven; Berry Bot does not yet provide an Agents Window-style fleet pane. Subagent `cursor/task` notifications show as CursorTask cards when the agent emits them.
- **Legacy sessions** - Cursor sessions created before the ACP migration can still resume temporarily via stream-json. Start a new Cursor session to get ACP permissions, plans, todos, and question support.
- **Session resume** - ACP sessions resume through `session/load`. Old stream-json `session_id` values are not loadable via ACP; those sessions keep using the legacy path until you start fresh.

#### Legacy stream-json safety: AskQuestion behavior

New cursor remote sessions go through ACP, which handles `AskQuestion` via the bidirectional `cursor/ask_question` extension method and is immune to the issue below. The intercept described here exists only for legacy sessions that resume via the older `agent -p` stream-json launcher.

When running cursor-agent under `--print --output-format stream-json`, the cursor-agent CLI returns a synthetic `Questions skipped by the user, continue with the information you already have` response for the `AskQuestion` tool because there is no IDE surface to render the question. The agent's underlying model can interpret this as legitimate user consent and act on it.

Berry Bot's legacy event converter intercepts this synthetic response and rewrites it to an explicit `no_input_surface` error (`status: failed`), so downstream consumers (web UI, Telegram, log readers) surface the fabrication as an error instead of silently passing through fabricated consent. The intercept scans the raw `tool_call` payload for the literal marker text and is scoped to `AskQuestion`-shaped (and converter-fallback `name=unknown`) calls; legitimate read/write/function tools are not affected.

The intercept drains naturally with the legacy session population - resumed pre-ACP sessions are the only path that still hits this code.

Tracking issue: [tiann/hapi#784](https://github.com/tiann/hapi/issues/784).

## Grok Build

Berry Bot can run the official Grok Build CLI locally and control the same coding session remotely from the Web/PWA.

### Install

Install Grok Build using the official installer:

::: code-group

```bash [macOS / Linux / WSL]
curl -fsSL https://x.ai/cli/install.sh | bash
```

```powershell [Windows PowerShell]
irm https://x.ai/cli/install.ps1 | iex
```

:::

Verify the installation:

```bash
grok version
```

### Authenticate

Berry Bot reuses the Grok CLI's local authentication. On a headless runner machine, authenticate once with device-code login:

```bash
grok login --device-auth
```

Alternatively, configure an xAI API key in the runner environment:

```bash
export XAI_API_KEY="xai-..."
```

Do not place API keys in Berry Bot configuration files, logs, or a repository.

### Start a session

Start the native Grok Build TUI:

```bash
berry-bot grok
```

Start with explicit launch settings:

```bash
berry-bot grok --model grok-4.5 --effort low --permission-mode default
berry-bot grok --yolo    # Shortcut for --permission-mode bypassPermissions
```

Sessions created from a Berry Bot runner start in remote mode automatically. Terminal-created sessions start in the native Grok TUI and can switch to remote control without parsing terminal output.

### Permission modes

Grok exposes four permission modes:

- `default` — tool requests are shown in Berry Bot for approval or denial.
- `auto` — Grok's own Auto mode: Berry Bot forwards Grok's `/auto` command to the session. Auto depends on account and CLI-build availability — if Grok does not advertise the `/auto` command, Berry Bot falls back to `default` and posts a notice in the session.
- `plan` — Berry Bot asks Grok to plan only and rejects tool execution requests.
- `bypassPermissions` — tool requests are automatically approved for the session (`--yolo` shortcut).

Use `bypassPermissions` only in a trusted workspace.

### Resume and handoff

Remote mode uses Grok's ACP stdio agent (`grok agent stdio`). Berry Bot stores the native Grok session ID and uses it for:

- ACP `session/load` after a restart.
- `grok --resume <session-id>` when switching back to the native TUI.
- `berry-bot resume <berry-session-id>` from a terminal.

For a new local session, Berry Bot supplies a UUID with `grok --session-id`, so the session can be resumed without scraping the fullscreen TUI.

### Fork and rewind

When the Grok CLI build advertises them, Berry Bot uses Grok's ACP extension methods to fork the conversation (current point or from an earlier message, via `_x.ai/session/fork`) and to rewind the conversation to an earlier prompt (via `_x.ai/rewind/*`). Capabilities are probed per session, so older builds simply hide these controls.

### Model and effort controls

The Create page discovers Grok's ACP model catalog and the reasoning-effort choices advertised for each model. Remote sessions can switch both model and effort between turns; Berry Bot applies them through ACP `session/set_model` and `session/set_mode`. From the terminal, pick them at launch with `--model <model>` and `--effort <level>`.

Berry Bot also exposes Grok's common slash commands, discovers skills from `.grok/skills`, `~/.grok/skills`, and shared `.agents/skills`, and asks Grok to set a concise Berry Bot session title after the first normal prompt.

### Current limitations

- OAuth/device-code login must be completed outside the Berry Bot Web UI.
- Grok subscription, credit, and model availability are controlled by xAI.

If a remote session reports authentication failure, run `grok login --device-auth` on the runner machine and retry.

## DeepSeek Harness

`berry-bot dsh` uses the shared ACP transport and keeps DSH's runtime outside Berry Bot. The
default entrypoint is the official `dsh` CLI with `--profile acp` (the ACP profile
ships with `@deepseek-ai/dsh` since 0.2.0). Configure a different ACP server or a
source checkout with `BERRY_DSH_ACP_COMMAND`, `BERRY_DSH_ACP_CONFIG`, or the JSON
argument array `BERRY_DSH_ACP_ARGS_JSON`. `BERRY_DSH_ACP_CONFIG` passes a `--config`
path to the server named by `BERRY_DSH_ACP_COMMAND`; on the default official CLI
(which has no `--config` flag) it is applied as a `--patch` overlay on top of
`--profile acp`.

```bash
npm install -g @deepseek-ai/dsh@0.2.0-rc.2
berry-bot dsh
```

### Interactive questions

With the official `dsh --profile acp` launch, DSH asks through the existing Berry Bot
question card and waits in the same turn until you answer, skip, or stop. This
uses DSH's native question tool rather than a timed MCP tool call. There is no
new Hub setting or change to your DSH profile. The installed DSH must provide
`@deepseek-ai/dsh-tool-ask-user` and the native question service (verified with
`0.2.2-rc.5`). A custom ACP command keeps its existing behavior; if it wraps the
official CLI and forwards `--patch`, opt in with `BERRY_DSH_NATIVE_QUESTIONS=1`.
Set `BERRY_DSH_NATIVE_QUESTIONS=0` to disable the integration.

The standalone legacy demo is still published as `@deepseek-ai/dsh-acp-demo`; use
it through an explicit override and an exact version such as `0.1.0-rc.7` rather
than npm's stale `latest` tag:

```bash
npm install -g @deepseek-ai/dsh-acp-demo@0.1.0-rc.7
```

The demo package has not tracked recent DSH releases; resume support here was
validated against `@deepseek-ai/dsh` 0.2.0-rc.2 launched with `dsh --profile
acp` (via `BERRY_DSH_ACP_COMMAND=dsh` and
`BERRY_DSH_ACP_ARGS_JSON='["--profile","acp"]'`).

A published package still needs a DSH Cordis composition/config. A source
checkout can be launched directly:

```bash
export BERRY_DSH_ACP_COMMAND=pnpm
export BERRY_DSH_ACP_ARGS_JSON='["--dir", "/path/to/deepseek-harness", "run", "demo:acp"]'
berry-bot dsh
```

Reasoning effort is switched through DSH's `reasoning_effort` ACP config option.
The levels come from the model catalog (`GET /api/sessions/:id/dsh-models` →
`effortOptions`, per model in the machine catalog as `reasoningEfforts`): `off`,
`low`, `high` and `max` on the stock DeepSeek adapter, which always declares a default
effort, so there is no "Default" level to pick. A session that was never given a
level shows the one DSH actually runs with, and the level is re-asserted after a
model switch (DSH itself resets it to the new model's default).

Existing DSH sessions can be imported from `~/.dsh/sessions/` (see
[Import local sessions](./import-local-sessions.md)).

DSH sessions are remote-only. Berry Bot resumes DSH sessions through their native
ACP session ids (`session/resume`); sessions without a native id report resume
as unavailable rather than falling back to a fresh shell. Aborting a running
turn (pause) closes the ACP session — the next message resumes the same durable
session, so the conversation history survives the pause (a fresh session is
only opened when the stored id no longer resumes). Berry Bot does not inject
MCP servers or expose an effort picker because the official ACP contract
leaves those surfaces to the DSH composition; the model picker lists what the
ACP server advertises. Permission policy is controlled Berry Bot-side through the
shared ACP permission bridge: pick a launch mode (`--permission-mode`, or
`--yolo`) and switch mid-session from the web UI — resuming re-applies the
stored mode and model. One-shot permission requests auto-approve under
yolo-style modes and escalate to the standard Berry Bot permission card otherwise.

Berry Bot's `$` skill menu for DSH sessions reads the same skill roots DSH's own
skill filesystem uses: `$DSH_HOME/skills` (`~/.dsh/skills` by default), the
project's `.dsh/skills`, and the shared `~/.agents/skills` / `.agents/skills`
directories. The MCP bridge Berry Bot mounts at session creation carries the
`skill_lookup` tool, so a skill named in the prompt resolves through those
same roots for DSH sessions too, exactly like the other ACP flavors.

## Hermes

`berry-bot hermes` uses the shared ACP transport with the `hermes` CLI's `acp`
subcommand (`hermes acp`). The Hermes ACP adapter connects to (and, when
absent, automatically starts) the local Hermes gateway daemon, so a normal
Hermes installation on the runner machine is the only prerequisite. Configure a
different entrypoint with `BERRY_HERMES_ACP_COMMAND` or a JSON argument array
with `BERRY_HERMES_ACP_ARGS_JSON`; an overridden command receives no default
arguments.

Hermes sessions are remote-only. Berry Bot stores the native Hermes gateway session
id and restores it with `session/resume` after a restart or archive; the
adapter replays the session transcript on resume and Berry Bot suppresses that
replay, keeping its own Hub message history as the source for the chat UI.
Model selection is available: the gateway's model catalog is exposed through
the session RPC `ListHermesModels` (ids are opaque `provider:model` strings)
and applied per turn with ACP `session/set_config_option`. Effort pickers are
not exposed in v1; Hermes' `thought_level` config option can wire one up later.

Berry Bot permission modes map onto Hermes's edit-approval axis: `default` keeps
Hermes asking, `safe-yolo` maps to `accept_edits`, and `yolo` maps to
`dont_ask`. Dangerous-command and sensitive-path approvals always surface as
ACP `session/request_permission`; the Berry Bot permission bridge auto-approves
them according to the selected mode (`yolo` approves for the session,
`safe-yolo` one turn at a time). Hermes has no read-only mode, so none is
offered. Session titles are generated by the Hub, matching other ACP flavors
without a native rename tool.

Berry Bot's `$` skill menu for Hermes sessions reads the same skill roots Hermes
itself uses: `$HERMES_HOME/skills` (`~/.hermes/skills` by default), the
project's `.hermes/skills`, and the shared `~/.agents/skills` / `.agents/skills`
directories. Berry Bot bridges its MCP server into Hermes sessions: the bridge is
mounted on both `session/new` and `session/resume`, and every respawned
`hermes acp` child remounts the same server list. Through it, `ask_user_question`
surfaces as the interactive question card on every Berry Bot client (Hermes's
automation-only ACP profile has no native ask-user tool), `skill_lookup`
resolves named skills from those same roots, and the peer tools ride along
behind the peer-tools toggle. Slash commands are routed by the Hermes gateway
rather than read from files.

## Berry Agent

`berry-bot berry` uses the shared ACP transport with the `berry` CLI's `acp`
subcommand (`berry acp`). The Berry CLI (berry-agent, Node.js ≥ 24) carries its
own plugin runtime, so a normal berry-agent installation on the runner machine
is the only prerequisite. Configure a different entrypoint with
`BERRY_AGENT_ACP_COMMAND` or a JSON argument array with
`BERRY_AGENT_ACP_ARGS_JSON`; an overridden command receives no default
arguments.

Berry sessions are remote-only. Berry Bot stores the native Berry session id (Berry
persists sessions in its own SQLite store) and restores it with
`session/resume` after a restart or archive; the Hub message history remains
the source for the chat UI. Model selection happens at spawn time only: the
`--model` flag (or the stored per-session preference) is replayed as the
`BERRY_AGENT_MODEL` environment variable for the berry-agent process. Berry's
ACP face has no config-option surface, so there is no in-session model picker
and no `ListBerryModels` catalog RPC. Effort pickers are not exposed.

Berry Bot permission modes map onto Berry's sandbox axis: `default` maps to the
workspace-write sandbox, `read-only` maps to Berry's read-only sandbox,
`safe-yolo` maps to `accept_edits`, and `yolo` maps to `dont_ask` (danger).
Tool approvals always surface as ACP `session/request_permission`; the Berry Bot
permission bridge auto-approves them according to the selected mode (`yolo`
approves for the session, `safe-yolo` one turn at a time). Session titles are
generated by the Hub, matching other ACP flavors without a native rename tool.

Berry Bot's `$` skill menu for Berry sessions reads the same skill roots berry-agent
itself uses: `$BERRY_AGENT_DATA_DIR/skills` (`~/.berry-agent/skills` by
default) and the shared `~/.agents/skills` / `.agents/skills` directories (the
project layer is the shared `.agents/skills`). Berry Bot's MCP bridge (including
the `ask_user_question` tool and skill lookup) is seeded into each session's
isolated data directory through Berry's plugin face — an `enabled.yaml`
`core:mcp` row pointing at the Berry Bot MCP server with a 600s tool timeout —
because Berry's ACP face rejects non-empty `mcpServers` mounts. Ask-user
prompts surface through the shared permission card pipeline and are exempt
from `yolo` auto-approval, so questions always reach the operator.

## ZCode

`berry-bot zcode` drives Zhipu's GLM Coding Plan agent (the ZCode desktop app's
bundled CLI) through the community `zcode-acp-server` ACP bridge
(`npm install -g zcode-acp-server`, Node.js >= 22). The bridge is spawned as a
bare command with two env overlays: `ZCODE_BIN` pointing at the app's bundled
CLI (`/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs` on macOS,
overridable) and `ZCODE_ACP_MODE` carrying the mapped permission mode.
Prerequisites: the ZCode desktop app must be **installed** (the CLI and its
provider table live inside the app bundle) and you must have logged in once
interactively — credentials persist under `~/.zcode/v2`, and the app does not
need to keep running.

ZCode sessions are remote-only. Berry Bot permission modes map onto the bridge's
mode axis: `default` maps to `build`, `read-only` to `plan`, `safe-yolo` to
`guarded`, and `yolo` to `yolo`; the mapping is applied at spawn and
re-asserted at runtime and after respawns. Native sessions resume through ACP
`session/resume` (the bridge hands out lazy session ids that stay stable
across bridge restarts; Berry Bot stores the id as `zcodeSessionId`). Model
selection uses the config-options rail: the `model` config option reports
opaque `providerId\\modelId` values which Berry Bot lists through the
`listZcodeModels` session RPC and applies verbatim via
`session/set_config_option`. AskUserQuestion prompts degrade to per-question
`request_permission` popups (the bridge client does not advertise
elicitation); Berry Bot detects this shape, renders it as the question-card
pipeline, and exempts it from `yolo` auto-approval. Abort goes through the
standard `session/cancel` notification. Effort is not configurable (thought
level variants are per-model inside ZCode).

## Other agents

- **Claude Code** (`berry-bot claude`) — local sessions wrap the native TUI; remote sessions run the `claude` CLI with stream-json input/output. In remote sessions you can **Steer** a queued message into the running turn (Claude folds it in at the next tool boundary) and change the effort level without restarting Claude. [Claude Code docs](https://docs.anthropic.com/en/docs/claude-code)
- **Codex** (`berry-bot codex`) — OpenAI's Codex CLI, with terminal/Web control and a dedicated `plan` mode. See [Codex shared sessions](./codex-shared-sessions.md) for resume, terminal-exit behavior, and launch options. [openai/codex](https://github.com/openai/codex)

  The composer remembers and toggles **fast mode** (Codex's fast service tier) for remote sessions. Remote sessions also load the MCP servers configured in your Codex config alongside Berry Bot's own tools. To use a custom model catalog, set `BERRY_CODEX_MODEL_CATALOG_JSON` to an absolute path (or `~/…`); Berry Bot passes it to Codex as `model_catalog_json` unless you already pass that setting with `-c`.
- **GitHub Copilot** (`berry-bot copilot`) — Copilot CLI over ACP (`copilot --acp --stdio`). Remote sessions can pick a reasoning effort in the composer when the active model offers one; Berry Bot applies it before the next turn through ACP `session/set_config_option`. [GitHub Copilot](https://github.com/features/copilot)
- **Kimi** (`berry-bot kimi`) — Moonshot AI's Kimi CLI over ACP (`kimi acp`). Remote sessions can pick a thinking level in the composer when the active model offers one; Berry Bot applies it before the next turn through ACP `session/set_config_option`. [MoonshotAI/kimi-cli](https://github.com/MoonshotAI/kimi-cli)
- **OpenCode** (`berry-bot opencode`) — the open-source OpenCode agent over ACP (`opencode acp`). Remote sessions support **Steer**; on OpenCode v2, steered messages are delivered at the next step boundary, and Berry Bot can fork and rewind the conversation through OpenCode's native history. Remote sessions on Windows with OpenCode v2 support `/compact` and show upstream retry status in the chat. Local OpenCode sessions can be imported into Berry Bot ([Import local sessions](./import-local-sessions.md)). [opencode.ai](https://opencode.ai)
- **Antigravity** (`berry-bot agy`) — Google's Antigravity CLI (`agy`) over ACP
  (`agy acp`, added in agy 1.5.0). Berry Bot checks `agy --version` when the
  session starts; older agy releases, an agy whose version cannot be read,
  and an `agy acp` that fails to start keep the previous persistent
  stream-json integration (no approval prompts in
  Berry Bot: tools without an allow-rule in agy's `settings.json` are auto-denied).

  **Experimental:** Berry Bot makes agy usable, but Antigravity/agy itself has
  protocol and runtime limitations that can affect reliability and usability.
  These limitations are in agy, not Berry Bot; we do not recommend agy for routine
  work when a more reliable agent is available.

  On ACP, one `agy acp` process serves the whole session. The agy conversation
  id is the ACP session id, so a session continues the same conversation
  through `session/resume` without replaying history, whichever integration
  started it. If the agy process dies, the next message restarts it and
  resumes the conversation; a prompt agy never started is restored to the
  composer. Stop sends `session/cancel`, which also ends open tool calls; a
  prompt stopped before agy answered anything also goes back to the composer.

  On ACP, **Steer** a queued message to add it to the running turn instead of
  waiting for the turn to end. Berry Bot sends it as another `session/prompt`; agy
  finishes any tool call already running, then continues the same turn with
  the new message. The turn's usage includes the steered part.

  Permission modes map to agy's session modes. `request-review` is agy's
  `default` mode, which asks only as agy's own `toolPermission` setting
  (`~/.gemini/antigravity-cli/settings.json`) says; on ACP its approval
  requests show in Berry Bot. With `toolPermission: always-proceed`, agy runs
  commands and edits without asking, so Berry Bot shows no approval prompts; set
  it to `request-review` in agy to approve each command and edit from Berry Bot.
  Berry Bot cannot override this per session. `acceptEdits` is agy's
  `accept-edits` mode, which also runs edits without asking, and `plan` is
  agy's `plan` mode, which writes a plan instead of running commands or
  edits. `always-proceed` approves every request automatically, including
  one a PreToolUse hook marks `force_ask` (agy does not tell Berry Bot a request
  came from a hook). On ACP, mode changes apply to the next message without
  restarting agy. Conversation titles come from agy when available; otherwise
  Berry Bot uses a cleaned first-prompt preview. On ACP each response's
  details show the turn's token usage.

  Remote-only — there is no local terminal input path or PTY/TUI wrapper. MCP
  servers are loaded natively from `~/.gemini/config/mcp_config.json` or
  workspace `.agents/mcp_config.json`, and over ACP Berry Bot attaches its own
  narrowed MCP bridge exposing self-session tools (`change_title`, `session_job`,
  `skill_lookup`). System prompt instructions (`_meta.antigravity.systemPrompt.append`),
  inline image prompts (`promptCapabilities.image` with `@path` fallback), and
  Antigravity manifest/plugin skill discovery are applied automatically when supported.
  [Google Antigravity](https://antigravity.google)

  On ACP, Berry Bot offers agy's own slash commands in the `/` menu, including
  `/swarm`. `/swarm board` (optionally `/swarm board #channel`) shows the
  swarm's members and board posts in the chat. Each response's details show
  the round's turn count, and running background commands stay visible while
  agy keeps working on them.

  On ACP, agy's questions (`ask_question`) appear as the question card; the
  choice goes back as agy's answer, and no permission mode answers a question
  for you.

  In the web model picker, models with multiple effort variants appear once,
  with a separate effort selector showing the levels in the machine's catalog.
  For example, choose **Gemini 4 Argon** and **High**, or launch with
  `berry-bot agy --model gemini-4-argon --effort high`. Models with only one listed
  variant keep their original name and have no effort selector. Model and effort
  changes apply to subsequently sent messages; queued messages keep their settings.

- **Pi** (`berry-bot pi`) — the Pi coding agent running as `pi --mode rpc` (JSON-line RPC over piped stdio); remote-control only, no local TUI input path. [earendil-works/pi](https://github.com/earendil-works/pi)

  Berry Bot translates a subset of Pi's TUI slash commands to native Pi RPC calls, so they work from the web chat as well:

  - `/compact [instructions]` — manually compact context with optional custom summary instructions (runs Pi's `compact` RPC; the summary is rendered as a dedicated block in the chat with the token delta in its header).
  - `/session` — show session stats (messages, tokens, cost, context usage).
  - `/model [modelId]` — show the current model and available models, or switch with `/model <modelId>`.
  - `/help` — list the commands supported from Berry Bot.

  Pi's extension commands and prompt templates (discovered via `get_commands`) keep working from the `/` menu, and skills are available through `$skill-name` like other ACP flavors. Other Pi TUI builtins (e.g. `/tree`, `/export`, `/reload`) cannot run over RPC; typing them in web shows an explicit "terminal-only" notice instead of silently forwarding the text to the model.

  Pi sessions include a `berry_display_image` tool for showing local PNG, JPEG, GIF, or WebP images up to 25 MiB in the chat. Images returned by Pi tools render inline even when the selected model has no vision support. The display tool also returns image bytes to Pi's model context.

  On Pi versions with built-in MCP support (0.99+), Berry Bot also exposes its peer-session tools through Pi: `list_peers`, `inspect_peer`, `ping_peer`, and `spawn_peer`. Calls that read another session, send to it, or spawn a session require confirmation in the Berry Bot UI. `BERRY_DISABLE_PEER_TOOLS=1` hides the tools and keeps the disabled citation guidance in the system prompt.

## Related

- [How it Works](./how-it-works.md) - Architecture and data flow
- [Quick Start](./quick-start.md) - Install Berry Bot and start your first session
