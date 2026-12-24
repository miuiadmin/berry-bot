---
description: "Every environment variable and settings.json key Berry Bot reads, grouped by hub, CLI, runner and agent, with defaults taken from the code."
---

# Configuration Reference

Every environment variable and `settings.json` key that Berry Bot reads, grouped by
the process that reads it. For a quick start, the defaults are enough; see
[Installation](./installation.md) for the common setup and
[Authentication](./authentication.md) for tokens and passkeys.

## How configuration is resolved

Berry Bot keeps its state in one directory, `~/.berry-bot` by default (override with
`BERRY_HOME`). The hub and the CLI on the same machine share
`settings.json` in that directory. For existing installs, `BERRY_HOME` takes
precedence over the legacy `HAPI_HOME`; if neither is set and `~/.berry-bot`
does not exist, an existing `~/.hapi` directory is reused. Without `DB_PATH`,
the hub reuses `berry.db` when that directory has no `berry.db`.

```
~/.berry-bot/
├── settings.json        # Configuration (hub + CLI)
├── berry.db              # SQLite database (hub)
├── jwt-secret.json      # Web/native JWT signing key (hub)
├── owner-id.json        # Hub owner id (hub)
├── model-relay-tokens.json  # Hashes of the session tokens of the model catalog (hub)
├── model-call-audit.jsonl   # Record of the calls that went through the hub's model-call entry (hub)
├── runner.state.json    # Runner process state
└── logs/                # Log files
```

Priority is **environment variable > `settings.json` > default**.

- **Hub settings** with a `settings.json` key in the tables below are saved to
  `settings.json` the first time the hub sees them in the environment, if the
  key is not already present. Later environment changes still win at runtime,
  but the saved value stays in the file.
- **CLI settings** (`apiUrl`, `extraHeaders`) are never saved from the
  environment. `cliApiToken` is saved by `berry-bot auth login` or the first-run
  prompt.
- Changes take effect on the next start of the process that reads them.
  Restart the hub or runner (`berry-bot runner start` replaces a running runner)
  after editing.

Editors that support JSON Schema can validate the file:

```json
{
  "$schema": "https://raw.githubusercontent.com/miuiadmin/berry-bot/main/docs/public/schemas/settings.schema.json",
  "listenHost": "0.0.0.0",
  "publicUrl": "https://hub.example.com"
}
```

**What is listed here.** This page covers variables an operator can
reasonably set. It omits variables that Berry Bot sets for its own child processes
(runner handoff and launcher PIDs, `BERRY_INVOKED_CWD`, hook ports/tokens,
`BERRY_DISCLAIM_*`, `BERRY_CLI_EXECUTABLE`, `BERRY_BUN_EXEC`, tunnel-client
`TUNWG_*`), test-only variables, and the native variables of each agent
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG`, provider API keys, …),
which Berry Bot passes through to the agent unchanged.

## Hub

Read by `berry-bot hub` (alias `berry-bot server`).

### Network and identity

| Variable | `settings.json` | Default | Description |
|----------|-----------------|---------|-------------|
| `BERRY_HOME` | – | `~/.berry-bot` | Data directory. A leading `~` is expanded. |
| `DB_PATH` | – | `$BERRY_HOME/berry.db` | SQLite database path. |
| `CLI_API_TOKEN` | `cliApiToken` | Generated on first run | Base access token. Must not contain `:`; the hub refuses to start otherwise. See [Authentication](./authentication.md#access-token). |
| `BERRY_LISTEN_HOST` | `listenHost` | `127.0.0.1` | HTTP bind address. Also set by `berry-bot hub --host`. |
| `BERRY_LISTEN_PORT` | `listenPort` | `3006` | HTTP port. Also set by `berry-bot hub --port`. |
| `BERRY_PUBLIC_URL` | `publicUrl` | `http://localhost:<port>` | Public URL of the hub. Must be the canonical HTTPS origin (no path) for [passkeys](./authentication.md#passkeys); also used by the Telegram Mini App and to derive default CORS origins. |
| `CORS_ORIGINS` | `corsOrigins` | Origin of `publicUrl` | Comma-separated allowed origins, or `*`. A separately hosted web app needs its exact origin here for passkey callbacks. |
| `BERRY_PASSKEY_NATIVE_ORIGINS` | – | – | Extra trusted Android app origins for native passkeys, comma-separated, each `android:apk-key-hash:<hash>`. Only needed for custom-signed Android builds; any other form stops the hub from starting. |

### Relay tunnel


| Variable | `settings.json` | Default | Description |
|----------|-----------------|---------|-------------|
| `BERRY_RELAY_API` | – | `relay.hapi.run` | Relay API domain. |
| `BERRY_RELAY_AUTH` | `relayAuthKey` | Issued by the relay | Relay key override. The issued key is stored as `relayAuthKey` automatically; set the variable only when an operator gave you a key. |
| `BERRY_RELAY_FORCE_TCP` | – | `false` | `true` or `1` forces TCP when UDP is blocked. |
| `BERRY_OFFICIAL_WEB_URL` | – | `https://app.hapi.run` | Web app origin added to CORS when the relay is enabled. |

### Notifications

See [Notifications](./notifications.md) for setup.

| Variable | `settings.json` | Default | Description |
|----------|-----------------|---------|-------------|
| `TELEGRAM_BOT_TOKEN` | `telegramBotToken` | – | Telegram bot token. Enables the bot, Mini App sign-in and Telegram notifications. |
| `TELEGRAM_NOTIFICATION` | `telegramNotification` | `true` | Enable Telegram notifications. In the environment, any value other than `true` disables. |
| `SERVERCHAN_SENDKEY` | `serverChanSendKey` | – | ServerChan (Server酱) SendKey. |
| `SERVERCHAN_NOTIFICATION` | `serverChanNotification` | `true` | Enable ServerChan notifications. In the environment, any value other than `true` disables. |
| `SERVERCHAN_BACKGROUND_ONLY` | `serverChanBackgroundOnly` | `false` | Only send when no visible Berry Bot client is connected in the namespace. |
| `VAPID_SUBJECT` | – | `mailto:admin@hapi.run` | Web Push contact. VAPID keys are generated into `vapidKeys`. |
| `BERRY_ANDROID_PUSH` | `androidPushMode` | `auto` | `auto` (direct FCM when `fcmServiceAccountPath` is set, otherwise the push relay), `relay`, `fcm`, or `off`. Unknown values disable Android push. |
| `FCM_SERVICE_ACCOUNT_PATH` | `fcmServiceAccountPath` | – | Firebase service-account JSON for private builds of the Android app. |
| `BERRY_IOS_PUSH` | `iosPushMode` | `relay` | `relay`, `apns` (direct), or `off`. |
| `APNS_KEY_P8_PATH`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID` | `apnsKeyP8Path`, `apnsKeyId`, `apnsTeamId`, `apnsBundleId` | – | Required for `BERRY_IOS_PUSH=apns`; iOS push is disabled if any is missing. |
| `APNS_ENV` | `apnsEnv` | `production` | `production` or `sandbox` for direct APNs. |
| `BERRY_NOTIFY_DEBUG` | – | – | `1` logs push delivery decisions. |
| `BERRY_MODEL_RELAY_ALERTS` | – | on | `0`, `off`, `false` or `no` stops the hub from sending alerts about calls through its model-call entry (many failing at once; a machine online without its connection for relaying). The summary line on its console stays. See [Model catalog](#model-catalog). |

### Session restarts and idle recycles

Both are switches a hub can be restarted with; neither has a `settings.json`
counterpart, because what they stop is a process being ended.

| Variable | Default | Description |
|----------|---------|-------------|
| `BERRY_SESSION_RESTART` | on | `off` refuses both a single session's restart (`POST /api/sessions/:id/restart`, 503 `restart_disabled`) and a run of many (`POST /api/maintenance/sessions/restart-all`). Any other value leaves it on. A change is read when the hub process starts. Drop-in: [`deploy/systemd/berry-hub.service.d/30-session-restart.conf`](https://github.com/miuiadmin/berry-bot/blob/main/deploy/systemd/berry-hub.service.d/30-session-restart.conf). |
| `BERRY_DSH_IDLE_RECYCLE` | on | `off` stops the background sweep that opens a long-idle `dsh` session again in a process of the build installed now. Separate from the switch above on purpose: an incident usually wants both, and the sweep runs without anyone asking. |

Neither switch stops a restart that is already under way: what is in flight
finishes, and nothing new starts. The endpoints themselves, and what a restart
answers, are in [Sessions — lifecycle](../api/client-contract/rest.md#sessions--lifecycle).

### Voice and dictation

Provider keys can also be entered in the web app under **Settings → Voice**,
which stores them in `providerCredentials`. A variable set when the hub starts
wins and cannot be edited from Settings. See
[Voice Assistant](./voice-assistant.md).

| Variable | Default | Description |
|----------|---------|-------------|
| `ELEVENLABS_API_KEY` | – | ElevenLabs voice assistant and dictation. |
| `ELEVENLABS_AGENT_ID` | Created automatically | Use an existing ElevenLabs agent. |
| `ELEVENLABS_VOICE_AGENT_MAP` | – | JSON object mapping voice ids to ElevenLabs agent ids. |
| `ELEVENLABS_MAX_DURATION_SECONDS` | `1800` | Maximum length of one conversation, 60–7200. Also editable in Settings (`elevenLabsMaxDurationSeconds`) when the variable is unset. |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | – | Gemini Live voice assistant. |
| `GEMINI_API_BASE` | Google default | Gemini API base URL handed to the web client. |
| `GEMINI_LIVE_WS_URL` | Google default | Upstream Live WebSocket URL used by the hub's Gemini proxy. |
| `DASHSCOPE_API_KEY` / `QWEN_API_KEY` | – | Qwen Realtime voice assistant. |
| `QWEN_REALTIME_WS_URL` | DashScope default | Upstream Qwen Realtime WebSocket URL used by the hub's proxy. |
| `VOICE_BACKEND` | First configured backend | Preferred assistant: `elevenlabs`, `gemini-live`, or `qwen-realtime`. |
| `OPENAI_API_KEY` | – | OpenAI dictation. |
| `DEEPGRAM_API_KEY` | – | Deepgram dictation. |
| `GROQ_API_KEY` | – | Groq dictation. |
| `TRANSCRIPTION_BASE_URL`, `TRANSCRIPTION_MODEL`, `TRANSCRIPTION_API_KEY` | – | OpenAI-compatible or local transcription endpoint, model, and optional bearer token. |

### Generated session titles

All three `BERRY_TITLE_PROVIDER_*` connection variables are required to enable
the **Generate** action in the session rename dialog. The key is never sent
to the browser. Each request sends recent visible conversation text (up to
200 messages, bounded in size) to the configured provider.

With a provider configured, the hub also makes one best-effort automatic
request after the first completed turn when the session has no name or
summary yet. Failures are ignored and the attempt is remembered across
restarts; **Generate** stays available to retry. A manual or agent-set title
that arrives meanwhile takes precedence. Without a provider, titles behave as
before.

| Variable | Default | Description |
|----------|---------|-------------|
| `BERRY_TITLE_PROVIDER_BASE_URL` | – | OpenAI-compatible Chat Completions base URL. |
| `BERRY_TITLE_PROVIDER_API_KEY` | – | API key for that provider. |
| `BERRY_TITLE_PROVIDER_MODEL` | – | Model id, preferably a small one. |
| `BERRY_TITLE_PROVIDER_MAX_TOKENS` | `64` | Completion-token budget per title; raise for reasoning models. |
| `BERRY_TITLE_PROVIDER_TIMEOUT_MS` | `10000` | Request timeout. |
| `BERRY_TITLE_SUGGESTION_RATE_LIMIT` | `5` | Suggestions per session per window. |
| `BERRY_TITLE_SUGGESTION_RATE_WINDOW_MS` | `600000` | Rate-limit window. |

### Translating input to English

When a translation provider is configured, the hub can translate each prompt
you send from the web app, native apps, or Telegram before the agent sees it.
Your chat shows what you typed, and you can tap **Translated** to see the
English that was sent.

- **For every session:** the hub owner can turn on **Settings → General →
  Translate my messages to English by default**. Every session you have not
  set yourself follows this setting.
- **For one session:** tap the **EN** chip above the web composer, or use
  **Translate my messages to English** in the session **⋮** menu. A
  per-session choice always overrides the default, in both directions.

While a translated message is being sent, its bubble shows **Translating…**.
If the provider fails, the bubble shows **Not translated** and the agent
receives your original text.

- Every message is translated, whatever its language. The only messages
  skipped are slash commands (`/compact`, ...), messages made up only of
  code or mentions, and messages over 8,000 characters.
- Code blocks, inline code, URLs, and `@path` mentions are sent to the agent
  unchanged.
- If the provider fails, times out, or garbles the protected spans, the
  original text is sent instead. Translation never blocks a prompt.
- Each translated prompt is sent to the configured provider.

The `BERRY_TRANSLATION_PROVIDER_*` connection variables are optional. If they
are unset, the hub uses the `BERRY_TITLE_PROVIDER_*` connection.

| Variable | Default | Description |
|----------|---------|-------------|
| `BERRY_TRANSLATION_PROVIDER_BASE_URL` | title provider | OpenAI-compatible Chat Completions base URL. |
| `BERRY_TRANSLATION_PROVIDER_API_KEY` | title provider | API key for that provider. |
| `BERRY_TRANSLATION_PROVIDER_MODEL` | title provider | Model id. |
| `BERRY_TRANSLATION_PROVIDER_TIMEOUT_MS` | `15000` | Request timeout before falling back to the original text. |

### Sessions, uploads and terminals

| Variable | Default | Description |
|----------|---------|-------------|
| `BERRY_SESSION_IDLE_TIMEOUT_MS` | `43200000` (12 h) | A session that sends only keep-alives for this long, with no visible work or pending request, is shown as idle. `0` disables. |
| `BERRY_MAX_UPLOAD_BYTES` | `536870912` (512 MiB) | Maximum size of one uploaded file; capped at 10 GiB. The machine that receives the file checks the same variable, so set it on the hub and the CLI/runner. |
| `BERRY_SCRATCHLIST_MAX_ATTACHMENT_BYTES_PER_FILE` | `10485760` (10 MiB) | Scratchlist attachment limit per file. |
| `BERRY_SCRATCHLIST_MAX_ATTACHMENTS_PER_ENTRY` | `4` | Attachments per scratchlist entry. |
| `BERRY_SCRATCHLIST_MAX_ATTACHMENT_BYTES_PER_ENTRY` | `20971520` (20 MiB) | Total attachment size per entry. |
| `BERRY_SCRATCHLIST_MAX_ATTACHMENT_BYTES_PER_SESSION` | `104857600` (100 MiB) | Total attachment size per session. |
| `BERRY_SCRATCHLIST_ALLOWED_ATTACHMENT_MIMES` | JPEG, PNG, GIF, WebP, SVG, PDF, plain text | Comma-separated MIME allowlist. |
| `BERRY_TERMINAL_IDLE_TIMEOUT_MS` | `900000` (15 min) | Close idle web terminals. Read by both the hub and the CLI/runner that hosts the terminal. |
| `BERRY_TERMINAL_MAX_TERMINALS` | `4` | Maximum concurrent web terminals. Read by both the hub and the CLI/runner. |
| `BERRY_CURSOR_LEGACY_AUTO_MIGRATE` | On | `0`, `false`, `no` or `off` stops the hub from migrating legacy Cursor sessions to ACP when they are resumed. |
| `BERRY_HOSTNAME` | OS host name | Host name the hub treats as its own when deciding whether a legacy Cursor session is local. |

### Codex Desktop integration

Only needed for the Codex Desktop session import and restart actions.

| Variable | Default | Description |
|----------|---------|-------------|
| `BERRY_CODEX_COMMAND` | `codex` on `PATH` | Codex launcher used to detect an installation. |
| `BERRY_CODEX_APP_PATH` | `/Applications/Codex.app`, `~/Applications/Codex.app` | Codex Desktop app path on macOS. |
| `BERRY_CODEX_SCRIPT_ROOT` | Hub working directory | Directory containing helper scripts. |
| `BERRY_CODEX_RESTART_SCRIPT` | `Restart-CodexDesktop.ps1` in the script root | PowerShell restart script. |
| `BERRY_CODEX_WORKSPACE` | Script directory | Workspace for script logs and direct import. |
| `BERRY_CODEX_SCRIPT_TIMEOUT_MS` | `60000` | Script timeout. |
| `BERRY_PWSH_PATH` | `pwsh`, then `powershell.exe` | PowerShell executable. |

### Hub-managed settings

These keys have no environment variable. Change them from the web app's
Settings page; the hub writes them to `settings.json`.

| Key | Default | Description |
|-----|---------|-------------|
| `peerSpawnDefaults` | `{ "agent": "claude", "permissionMode": "yolo", "models": { "claude": "sonnet" } }` | Defaults for `spawn_peer` and `berry-bot spawn-peer`. Each field is optional. |
| `sessionSummaryContract` | `false` | Ask supported agents to end turns with an `AGENT_NOTIFY_SUMMARY` line used by notifications. |
| `sessionSummaryInChat` | `false` | Show that summary line as a compact row in chat instead of hiding it. |
| `autoBridgeTransientModelErrors` | `false` | After a transient model error, Cursor sessions automatically queue one retry. |
| `providerCredentials` | – | Voice and dictation keys saved from Settings. |
| `elevenLabsMaxDurationSeconds` | `1800` | See `ELEVENLABS_MAX_DURATION_SECONDS`. |
| `vapidKeys` | Generated | Web Push keys. Do not edit. |
| `modelCatalog` | – | The hub's model catalog — the gateways, the models each offers and which of them are ticked — written as machines are read on **Settings → Models**; absent until the first runner that can be read has been read. Holds no key. See below. |
| `modelCatalogDisabled` | – | Set when the owner switches the model catalog off. It then stays off until a machine is read again from the page. See below. |
| `modelCatalogUsed` | – | Set when the catalog is first built or switched off, and never cleared by the hub. Once it is set, the older hub-wide configuration (`agentModelConfig`) is not pushed again — not while the catalog is off either. See below. |
| `modelCatalogUnreadable`, `modelCatalogUnreadableSeen` | – | A catalog that could not be read, set aside as it was (one entry per occurrence), and whether the owner acknowledged it on the page. Until they do, the hub writes no new catalog. See below. |
| `agentModelConfig` | – | Left over from an earlier version that pushed one agent configuration to every machine; its page is gone. Not pushed once the catalog has been used. See below. |

### Model catalog

**Settings → Models** keeps one list of models for every machine (hub owner
only). After the upgrade nothing has to be set up: when a runner connects,
the hub reads which gateways and models that machine uses for Claude Code and
DSH, tries from that machine the gateways it holds a key for, and reads the
models each gateway offers. What the machines report is folded into one
catalog, kept under `modelCatalog` in the hub's `settings.json`: the gateways
(an address each), the models each offers, which of them are ticked for the
pickers, and — from the machine records — which machines hold a key for which
gateway. The hub has the catalog in memory before it takes its first
connection, so nothing depends on which runner speaks first.

**Keys stay on their machines.** No key is in the catalog and none passes
through the hub: a key stays on the machine that owns it, in that machine's
own configuration and in its runner's memory. The configuration files you
already have (`~/.claude/settings.json`, `~/.dsh/`) are read to learn what
the machine uses, never changed, and nothing there has to be undone
afterwards.


**How a session reaches a gateway.** Every session berry-bot starts is given a
launch plan when its wrapper process starts — over the wrapper's standard
input, never in an environment variable, so that no other process can read it.
The wrapper runs a small proxy on a loopback address and starts the agent
with that address and a token of its own; the agent is never told a gateway's
address or key.

- **A gateway whose key is on the same machine** is called by the proxy
  directly, with that key.
- **A gateway whose key is on another machine** is called through the hub's
  entry, `/cli/model-call/<agent>/<gateway id>/<the gateway's own path>`, with
  a session token in the header the agent's protocol keeps a key in. The hub
  hands the call to the runner of a machine that holds the key; that runner
  makes the call with its own key, and the answer streams back the same way.
  The session holds the entry's address and the session token, nothing else.


**What the hub keeps.** Two files in its data directory; neither holds a key,
a token, or anything that was said.

| File | Holds | Kept |
|------|-------|------|
| `model-relay-tokens.json` | The hash of each session token, the gateways it is good for, when it was issued and last used — so a restart of the hub does not cut live sessions. | Rewritten on every change. |
| `model-call-audit.jsonl` | One row per call through the entry, and per refusal of one that carried a valid token: which session, which machine asked, which machine answered, which gateway and model, how it ended, the gateway's HTTP status, a reason code, bytes and time. Shown as **Recent calls** on the settings page. | 7 days; trimmed when the hub starts and every 6 hours. |

A session token is issued with the session's plan, is good only for the
gateways named in that plan, and is refused by the entry when it is missing,
wrong, expired or withdrawn. It is withdrawn when the session's process ends,
and when the session is archived, deleted, or the catalog is switched off. A
session nobody uses for 12 hours loses its token; when a message arrives for
it later, the hub issues a new one, with a new plan, before the message is
sent, so a long-lived session does not have to be reopened (for Claude Code
this restarts the agent once, as a model change does). The entry tells its
refusals apart by a reason code and rate-limits inside the hub — per token
and per source address — answering 429 over the limit; a reverse proxy in
front of the hub may add a limit of its own.

**What works, and what does not.**

- **The picker in a conversation** shows the same list on every machine,
  grouped by gateway, the machine's own gateway first. A model the machine
  cannot reach stays in the list, greyed out, with the reason. Picking a model
  switches to it; DSH switches without a restart, Claude Code restarts with
  the conversation resumed, as it does for every model change. Should the hub
  entry a session was given become unreachable, the session's proxy goes on to
  the hub's fallback URLs (`BERRY_API_FALLBACK_URLS`) for its next calls.
- **Shown models**: only the models the machines run on today are shown at
  first. Everything else a gateway lists is kept in **Settings → Models**,
  where ticking a model adds it to the pickers; "Show more models…" at the
  end of a picker opens the same list.
- **Greyed out** means one of: the machine holding the gateway's key is not
  online; it is online but its berry-bot is too old to make the call for others;
  no machine holds a key for the gateway; the gateway refused the key, or
  could not be reached, when last tried from a machine that holds one; or the
  gateway no longer lists a model you ticked yourself. Picking one is refused
  — for a session being started as for a live one — and the page says why:
  the hub answers `409` with `code: "model_unavailable"` and a `reasonCode`.
- **Starting a session** on a model of a gateway that is out of reach right
  now is refused, so it is not started at all. **Reopening** a session, or a
  scheduled job waking one, that last ran on such a gateway does not fail: it
  runs on the model with the same name on its own machine's gateway, or else
  on the machine's default model, and says so — the conversation shows a
  notice, the hub logs a line, and the session's metadata holds
  `modelFallback` (from which model and gateway, to which, when, why) — until
  its model is switched.
- **A gateway that moves or goes away while sessions run**: the hub hands the
  running sessions on it a new plan. A session whose process cannot take one
  keeps its old plan and is marked (`modelPlanStale`); the page says the
  change takes effect after the session is reopened.
- **Runners too old** to make calls for other machines are not read: their
  machines are left exactly as they were, and their gateways stay greyed out
  on the other machines until the runner is updated.
- **Sessions that were started before the upgrade**, and **sessions resumed
  from a terminal** (`berry-bot resume`, which starts without the hub's plan), can
  use only their own machine's gateway: picking another machine's gateway is
  refused and the page says to reopen the session. `berry-bot resume` warns before
  it starts such a session and asks to continue; `--yolo` answers yes.
- Machines whose agent the hub cannot read (for example a Claude Code login
  that is not a key) are left exactly as they were.
- The catalog covers the hub's own namespace and the agents Claude Code and
  DSH. One address is one gateway, however it is spelled (upper or lower
  case, a default port, `localhost` against `127.0.0.1`). A gateway on a
  loopback address (`127.0.0.1`, `localhost` — something running on the
  machine itself) is that machine's as well as that address's: two machines
  with a gateway on the same loopback address have two gateways. Other
  machines use it as any gateway whose key is elsewhere — through the hub's
  entry, by the runner of the machine that reported it, while that machine
  is online; only the check that it is reachable is made from that machine
  alone.
- To switch it off, use **Disable** on the page. New sessions then run on
  what each machine has itself. **Sessions that are using another machine's
  gateway are cut off**: every session token is withdrawn at once, a turn
  under way on such a gateway is interrupted, and each further turn fails
  until the session is switched to a model of its own machine or reopened.
  Nothing on the machines has to be undone. It stays off — a runner that
  restarts does not bring the list back — until you read a machine again
  (**Read again** on the page), which rebuilds the list; the ticks you set by
  hand are not kept.

**Keeping the list current** (all on **Settings → Models**; a refusal is
`409` with a `code` and says why):

- **Change a gateway's address** when it moves; its id, models and ticks
  stay. Another gateway at that address already: `gateway-exists`. A name
  another gateway has: `name-taken`.
- **Delete a gateway** once no machine holds its key; while one does it is
  refused (`gateway-in-use`) and the hub says which machines.
- **Delete a model**; while machines still run it, it is refused
  (`model-in-use`), as it would come back at the next read.
- **Read a gateway's model list again**: models it no longer lists are taken
  out of the catalog, except those you ticked yourself, which stay and are
  marked as not listed.
- **Machines**: each row says when it was last read and whether that failed
  (with a code), and whether its connection for calls from other machines is
  up — a machine can be online by its heartbeat and still not relay. A
  machine the hub no longer lists can be forgotten.
- **A catalog that cannot be read** is set aside under `modelCatalogUnreadable`
  and nothing is written in its place until you acknowledge it on the page.
  A hub that could not take the keys of an earlier version out of its catalog
  offers none until that is seen to; the page says so.

**When calls fail.** Each row of the record of calls has a `reasonCode` and
the gateway's HTTP `status`; a gateway's 4xx or 5xx is an error, not a
success. Refused before anything was sent: `token-expired`,
`gateway-not-given`, `gateway-unknown`, `body-too-large`, `holder-offline`,
`holder-relay-disconnected`, `holder-not-connected`. Begun and failed:
`gateway-<status>`, `runner-not-admitted`, `runner-no-key`,
`runner-ack-timeout`, `gateway-unreachable`, `gateway-unreachable-timeout`,
`gateway-unreachable-tls`, `gateway-first-byte-timeout`,
`gateway-stream-idle-timeout`, `holder-went-away`, `holder-frame-dropped`,
`hub-time-limit`, `catalog-switched-off`, `runner-error`. Cancelled:
`cancelled`. Calls without a valid token (`no-token`, `token-unknown`) and
calls turned away by the rate limit (`rate-limited-session`,
`rate-limited-address`) have no row; the page shows their counts.

The hub puts one line about the entry on its console every 15 minutes, and —
through the channels under [Notifications](./notifications.md) (Telegram,
ServerChan) — tells you when 20 or more calls through the entry fail or are
refused within 10 minutes, or when a machine that holds keys has been online
for 5 minutes without its connection for relaying. The same alert goes out
at most every 30 minutes; `BERRY_MODEL_RELAY_ALERTS` turns the sending off
(the line on the console stays).

**Changing a key.** Change it where its machine keeps it: Claude Code's
settings, or DSH's configuration or credentials file. The runner notices that
the file changed and reads it again, and the next call it makes for a session
elsewhere uses the new key. A key that comes from the runner's environment
needs the runner to be restarted (`berry-bot runner start` replaces a running
runner). Sessions on that machine itself read their configuration when they
start, as they always did.


**The older hub-wide configuration.** An earlier version had a page that
pushed one agent configuration from the hub to every runner and wrote it into
each machine's own files (kept under `agentModelConfig`). That page is gone.
Once the catalog has been used, that configuration is not pushed again — not
while the catalog is switched off either — and what it wrote on a machine
stays there. To get rid of it, remove `agentModelConfig` from the hub's
`settings.json` by hand (back the file up first). Its files on a machine are
under `~/.berry-bot/agent-model-config/`: what it applied (`state.json`), the DSH
patch it wrote (`dsh-overlay.yml`), and the copies it kept of Claude Code's
settings file before it first wrote it (`backups/claude/`).


## CLI

Read by `berry-bot`, `berry-bot <agent>`, and the other client commands on every
machine that connects to a hub.

| Variable | `settings.json` | Default | Description |
|----------|-----------------|---------|-------------|
| `BERRY_API_URL` | `apiUrl` | `http://localhost:3006` | Hub URL. Settings also accepts the legacy key `serverUrl`. |
| `CLI_API_TOKEN` | `cliApiToken` | Prompted on first interactive run | Access token, optionally with `:<namespace>`. Saved by `berry-bot auth login`. Non-interactive runs fail if it is missing. |
| `BERRY_EXTRA_HEADERS_JSON` | `extraHeaders` | – | JSON object of extra headers for CLI → hub HTTP and WebSocket requests, for example an access-proxy cookie. |
| `BERRY_HOME` | – | `~/.berry-bot` | Data directory. Use one per namespace when a machine serves several. |
| `BERRY_API_FALLBACK_URLS` | – | – | Comma-separated alternative URLs for the **same** hub (for example LAN and tunnel addresses). The machine connection moves to the next URL after repeated connect failures — three in a row, or three connections that dropped within a minute of connecting inside five minutes — and, while on a fallback, probes the primary's `/health` every three minutes and returns to it after two healthy answers in a row. The runner publishes the URL it is on in `~/.berry-bot/active-hub-entry.json`; the sessions it started follow it. |
| `BERRY_API_FAILOVER_AFTER` | – | `3` | Consecutive connect failures before rotating to the next URL. |
| `BERRY_HOSTNAME` | – | OS host name | Host name reported for the machine and its sessions. |
| `BERRY_HTTP_MCP_URL` | – | – | Target for `berry-bot mcp` when `--url` is not given. |
| `BERRY_WAIT_ACTIVE_SECS` | – | `60` | Default `--wait` for `berry-bot spawn-peer`. |
| `BERRY_SESSION_SUMMARY_CONTRACT` | – | Hub setting | Overrides `sessionSummaryContract` for sessions started by this process. `0`, `false`, `off` or `no` disables; any other non-empty value enables. |
| `BERRY_DISABLE_PEER_TOOLS` | – | – | `1`, `true` or `yes` removes the peer tools (`list_peers`, `inspect_peer`, `ping_peer`, `spawn_peer`) from wrapped agents and makes the peer CLI commands fail. Usually set on the runner. See [Installation](./installation.md#disabling-peer-tools-on-a-runner). |
| `BERRY_TERMINAL_SHELL` | PowerShell 7, Windows PowerShell, then `cmd.exe` | Windows only: shell for web terminals. On macOS and Linux, web terminals use `$SHELL`, falling back to `/bin/zsh` (macOS) or `/bin/bash`. |
| `BERRY_EXPERIMENTAL` | – | – | Reserved flag (`true`, `1`, `yes`); no current feature depends on it. |
| `DEBUG` | – | – | Any value enables verbose logs and stack traces. |

`BERRY_MAX_UPLOAD_BYTES`, `BERRY_TERMINAL_IDLE_TIMEOUT_MS` and
`BERRY_TERMINAL_MAX_TERMINALS` are also read here; see the
[hub table](#sessions-uploads-and-terminals).

Other `settings.json` keys written by the CLI:

| Key | Description |
|-----|-------------|
| `machineId`, `machineIdConfirmedByServer` | Machine identity, created on first connection. Cleared by `berry-bot auth logout`. Do not edit. |
| `runnerAutoStartWhenRunningHappy` | Legacy key; no longer read. |

## Runner

Read by `berry-bot runner start` / `start-sync`. The runner also reads every
[CLI variable](#cli). Its spawned sessions inherit its environment, so set
agent variables on the runner too. `berry-bot runner start` replaces a running
runner so new values take effect.

| Variable | Default | Description |
|----------|---------|-------------|
| `BERRY_RUNNER_SUPERVISED` | – | Exactly `1` tells the hub that a supervisor (systemd, launchd, pm2) restarts the runner after it exits, enabling the web **Restart** control. Set only when that is true. |
| `BERRY_DISABLE_VERSION_HANDOFF` | – | Exactly `1` disables automatic runner replacement when the installed CLI binary changes. Use when a supervisor manages upgrades. |
| `BERRY_RUNNER_HEARTBEAT_INTERVAL` | `60000` | Heartbeat interval in ms (version checks, dead-session pruning). |
| `BERRY_RUNNER_HTTP_TIMEOUT` | `10000` | Timeout in ms for local runner control requests. |
| `BERRY_RUNNER_WEBHOOK_TIMEOUT_MS` | `15000` (Codex: `30000`) | How long a spawn waits for the new session to report in. Raise for slow agent startup. |

## Agent-specific

Set these on the machine that runs the agent: your shell for terminal
sessions, the runner for remote spawns.

| Variable | Agent | Default | Description |
|----------|-------|---------|-------------|
| `BERRY_CLAUDE_PATH` | Claude Code | `claude` on `PATH` | Path to the `claude` executable. |
| `CLAUDE_REMOTE_RESPAWN_BACKOFF_MS` | Claude Code | `1000` | Delay before respawning a failed remote-mode Claude process. |
| `BERRY_CODEX_APP_SERVER_BIN` | Codex | `codex` | Command used to start `codex app-server` for remote sessions. |
| `BERRY_CODEX_MODEL_CATALOG_JSON` | Codex | – | Absolute path (or `~/…`) to a static Codex model catalog, passed as `-c model_catalog_json=…`. |
| `BERRY_CODEX_LAZY_HISTORY_IDS` | Codex | – | Comma-separated native thread ids that load only their newest turn. For exceptionally large threads; set on the runner. |
| `COPILOT_CLI_PATH` | GitHub Copilot | `copilot` | Path to the Copilot CLI. |
| `CURSOR_LEGACY_TRANSIENT_BACKOFF_MS` | Cursor (legacy) | `2000` | Delay before retrying after a transient Cursor Agent error. |
| `BERRY_DSH_ACP_COMMAND` | DeepSeek Harness | `dsh` (with `--profile acp`) | ACP server executable. |
| `BERRY_DSH_ACP_ARGS_JSON` | DeepSeek Harness | – | JSON array of ACP server arguments. |
| `BERRY_DSH_ACP_CONFIG` | DeepSeek Harness | – | Absolute config path for the ACP server. |

See [Supported Agents](./agents.md) for installing and authenticating each
agent.

## Set by Berry Bot inside sessions

Berry Bot exports these into agent processes. Read them from scripts; do not set
them yourself.

| Variable | Description |
|----------|-------------|
| `BERRY_SESSION_ID` | The current Berry Bot session id, for example for [`berry-bot job`](./session-jobs.md). |
| `BERRY_API_URL` | Exported only when a non-default hub URL is configured. `CLI_API_TOKEN` from `settings.json` is not copied into agent environments. |
| `BERRY_WORKTREE_BASE_PATH`, `BERRY_WORKTREE_BRANCH`, `BERRY_WORKTREE_NAME`, `BERRY_WORKTREE_PATH`, `BERRY_WORKTREE_CREATED_AT` | Set for sessions created as a worktree. |
