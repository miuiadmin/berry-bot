# berry-runner

> 术语：**Berry Agent**（产品名）= `berry-runner`（crate / 二进制名，原 Runner）；对端 `hub` = **Berry Core**（`berry-hub`）。术语与总览见 [`../../docs/architecture.md`](../../docs/architecture.md)。

Runner daemon: connects to a Berry hub over WebSocket and executes prompt turns
with a local agent adapter, streaming unified `BerryEvent`s back to the hub.

## Security hardening & environment

Server-side env vars (never derived from hub/client command parameters):

| env var | default | behaviour |
|---|---|---|
| `BERRY_RUNNER_TERMINAL_SHELL` | unset (`$SHELL`, then `/bin/sh`; `cmd.exe` on Windows) | Shell program for `terminal.open`. The client-supplied `terminal.open.shell` is **always ignored** (logged as ignored when present); the effective shell is `BERRY_RUNNER_TERMINAL_SHELL` -> `$SHELL` -> `/bin/sh`. An unspawnable configured shell reports `runner.terminal_error` (the runner does not panic). |
| `BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS` | unset (no root restriction) | Colon-separated list of allowed root directories, canonicalized at connection setup. Terminal `cwd` (client `params.cwd`, else runner config cwd, else process cwd) is canonicalized and must exist as a directory; when this env var is set it must also be under one of the canonical roots, otherwise the runner emits `runner.terminal_error` (`cwd not allowed`) and spawns nothing. The same roots bound client-supplied agent prompt `cwd` (`hub.command.prompt.cwd`): a disallowed/non-canonicalizable prompt cwd emits `error.occurred`, ends the turn failed and returns a `failed` receipt without spawning the adapter. If the env var is set but no configured root is a valid directory the policy is fail-closed (denies all cwds). |
| `BERRY_RUNNER_OUTBOUND_QUEUE` | `1024` | Capacity (frames) of the single bounded runner->hub outbound queue shared by prompt events, receipts and terminal frames. Invalid/zero values fall back to 1024. When full: terminal reader threads block in `blocking_send` (PTY backpressure, bounded memory), prompt events/receipts await capacity asynchronously, and non-critical terminal error/input-rejection frames from the async hub loop are dropped with a warning (never blocking the event loop). |
| `BERRY_RUNNER_STATE_DIR` (`--state-dir`) | unset = disabled | Local state directory for **H-08 session persistence** (native session ids, cwd, model/effort, modes, goal, last `sourceSeq`) and **H-16 child-process records**. Unset disables all disk persistence (default behaviour and tests are unchanged). See "Local state, offline spool & watchdogs" below. |
| `BERRY_RUNNER_STATE_TTL_MS` | `2592000000` (30 days), `0` = never expire | Session state expiry: startup cleanup removes state files older than this (and corrupt/leftover temp files). |
| `BERRY_RUNNER_SPOOL_DIR` (`--spool-dir`) | `<state_dir>/spool`, else disabled | **H-09 offline event spool** directory (`events.jsonl`). Unset and no state dir = spool disabled. |
| `BERRY_RUNNER_SPOOL_MAX_EVENTS` | `5000` | Max events kept in the spool (oldest dropped first; dropped count logged on replay). Invalid/zero falls back to 5000. |
| `BERRY_RUNNER_SPOOL_MAX_BYTES` | `67108864` (64 MiB) | Approximate byte cap of the spool (oldest dropped first). |
| `BERRY_RUNNER_MAX_CONCURRENT_TURNS` (`--max-concurrent-turns`) | `8` | **H-16 global concurrent turn limit** across sessions; advertised to the hub as `capabilities.maxConcurrentTurns`, so the hub admits at most this many turns per machine and leaves further prompts in its durable queue (`machine_capacity`). `0` = unlimited (no capacity advertised). |
| `BERRY_RUNNER_TURN_TIMEOUT_MS` (`--turn-timeout-ms`) | `0` (disabled) | Per-turn timeout watchdog: cancels the adapter child, emits `error.occurred{kind:"timeout",code:"turn_timeout"}`, `turn.ended{outcome:"failed",stopReason:"timeout"}` and a `failed` receipt with `error.code = "turn_timeout"`. |
| `BERRY_RUNNER_TURN_STALL_MS` (`--turn-stall-ms`) | `180000` (on) | Turn stall watch: when the adapter emits no event for this long, a line is kept in the conversation (`notice{code:"turn.stalled", inTranscript:true}`), then one every five minutes, six times at most; `0` turns it off. A turn waiting on the person (a permission, a question) is not silent. It never cancels the turn. |
| `BERRY_RUNNER_REAP_ORPHAN_CHILDREN` | unset = enabled | `0`/`false` disables terminating live agent children left by a dead runner on startup (dead records are still removed). |
| `BERRY_RUNNER_MODEL` (`--model`) | unset | **H-12 default model override** for turns; a per-session override in state or `session_config` wins. |
| `BERRY_IMPORTER_BIN` | unset | `berry-runner import` target binary (also `--importer-bin`, sibling `berry-importer`, or `PATH`). |

Additional runner-side hardening (2026-12 security audit):

- **M-04 session-bound brokers**: `PermissionBroker` / `QuestionBroker` are keyed by `(session_id, request_id)`. `hub.command.respond_permission` / `hub.command.respond_question` resolve using the command's `session_id` + `request_id`; a decision addressed to another session is ignored (logged, returns `false`) and leaves the waiter pending. The generation token still guards timeout/cancel cleanup and is scoped to the same key.
- **M-06 non-blocking terminal input**: each PTY has a dedicated std writer thread fed by a bounded `sync_channel` (`INPUT_QUEUE_CAPACITY = 64` chunks, 64 KiB chunks max = <= 4 MiB pending per terminal). `hub.command.terminal_input` only `try_send`s; a full queue drops the chunk with a warning + `runner.terminal_error{message:"terminal input queue full"}` (a disconnected writer reports `"terminal input unavailable"`). `resize` still uses the `MasterPty` handle inside the manager; closing/forgetting a terminal drops the queue sender so the writer thread exits and drops its PTY write handle.
- **M-07 bounded outbound queue**: see `BERRY_RUNNER_OUTBOUND_QUEUE` above. `TurnRunner::run_prompt_with_emitter` lets the hub path await queue capacity per event; `TurnRunner::run_prompt` (sync closure) is unchanged for tests/embedding.
- **L-13 panic hardening**: production code uses `util::lock_or_recover` (poison recovery) for every `std::sync::Mutex`; spawn paths no longer `expect()` on piped stdio (a missing handle emits `error.occurred` and returns an `AdapterOutcome::failed`), and `extract_error_text` / `ensure_stream` avoid `unwrap`/`expect`. Production `.unwrap()`/`.expect()`/`panic!()` count in `src/*.rs` (excluding `#[cfg(test)]` and test bins) is zero.

## Hub commands (protocol §12 · B6h)

In addition to prompt/cancel/respond_permission/respond_question/terminal_*,
the runner handles the three B6h hub→runner commands in `src/commands.rs` +
`src/ws.rs`:

| method | validation | runner behavior (applies on the next turn) | receipt |
|---|---|---|---|
| `hub.command.session_config` | `sessionId` 1–64 chars; at least one of `permissionMode` / `interactionMode`; canonical mode vocabulary (`shared/src/modes.ts`) and adapter flavor permission allowlist (`shared/src/flavors.ts`) | Records per-session modes in runner memory (`TurnRunner::runtime`); an absent axis keeps the other unchanged. Spawn-per-turn adapters apply the snapshot on the **next** turn — a command received mid-turn is accepted and waits for that next turn. **ACP / flavors**: after `session/new` (and before `session/prompt`) sends `session/set_mode {sessionId, modeId}`; flavor mappings `zcode` (`default`→`build`, `read-only`→`plan`, `safe-yolo`→`guarded`, `yolo`→`yolo`) and `cursor` (`plan`/`ask`/`debug`→same, `default`/`autoReview`/`yolo`→`agent`), other flavors pass the mode id verbatim; if `session/new` advertises `modes.availableModes`, only an offered mode is attempted; a `-32601`/error/timeout is logged and does **not** fail the turn. **Claude**: passes `--permission-mode <default\|acceptEdits\|plan\|bypassPermissions>` (`permissionMode: default` + `interactionMode: plan` → `plan`; an operator `--permission-mode` in extra args wins; `auto` and other unmapped modes are recorded + logged only). **Codex**: `permissionMode` maps to `thread/start.sandbox` + `turn/start.sandboxPolicy` (`default`/`autoReview`→`workspace-write`/`workspaceWrite`, `read-only`→`read-only`/`readOnly`, `yolo`→`danger-full-access`/`dangerFullAccess`; `approvalPolicy` stays the MCP-elicitation-only granular policy because the runner has no Codex permission bridge); `interactionMode: "plan"` maps to `turn/start.collaborationMode {mode:"plan", settings:{model, developer_instructions:null}}` using the model resolved by `thread/start`. **Pi**: no mode surface — recorded + logged only. | `applied` (recorded; limitations logged) / `rejected` (`invalid_permission_mode`, `invalid_interaction_mode`, `invalid_params`) |
| `hub.command.goal` | `command` ∈ `set`/`show`/`clear`/`pause`/`resume`; `set` needs objective 1–4000 chars; `tokenBudget >= 0` | Tracks the local goal state machine (set conflicts with active/paused, pause needs active, resume needs paused, clear needs a goal). The **hub owns** the canonical `goal.command` + `goal.updated`/`goal.cleared` events for dispatched commands (§12.2), so the runner never re-emits them; provider-initiated goal events (`thread/goal/updated|cleared`, ACP goal updates, ...) still flow through as authoritative and update the tracked state. Codex replays the tracked active/paused goal via `thread/goal/set {threadId, objective, status, tokenBudget?}` on the next turn (best effort: method-not-found/feature-disabled is logged, the goal stays tracked locally). | `applied` / `rejected` (`goal_conflict`, `goal_not_found`, `invalid_params`) |
| `hub.command.plan_response` | `planId` non-empty; `decision` `approve`/`reject`; feedback ≤ 4000 chars | Records the decision and checks it against the last plan observed from adapter events (`stale_plan` / `plan_not_proposed` / `plan_resolved` → rejected; when no plan was tracked, e.g. after a reconnect, the hub-validated decision is accepted). `approve` relaxes `plan` mode (`permissionMode` / `interactionMode` `plan`→`default`) and emits `session.mode.changed` (runner event, `nativeItemId: "plan-response:<commandId>"`) so the hub's session columns stay in sync (§12.1); `reject` keeps plan mode and carries non-empty feedback into the next prompt once (`[The previous plan was rejected by the user. Feedback: ...]`). The **hub owns** `plan.updated{status:"approved"\|"rejected"}`, so the runner never emits `plan.updated` for a decision (later model-produced plans/todos are emitted normally). | `applied` / `rejected` (`stale_plan`, `plan_not_proposed`, `plan_resolved`, `invalid_params`) |

Invalid or unparseable frames are still answered with a `rejected`
`runner.command.receipt` (state `rejected` + `RpcError{code,message}`) whenever a
usable `commandId` can be extracted from the raw params; a commandId that is
missing/blank/too long cannot be correlated and is only logged. Receipts never
carry a `note` field (`RunnerCommandReceipt{commandId,state,error}`), so recording
limitations are reported via receipt state/error and `tracing` warnings.

Limitations (honest capabilities):
- Every adapter spawns a fresh child process per turn: no mode/goal/plan change
  is pushed into an already-running turn. A mid-turn `session_config` /
  `plan_response` takes effect on the next turn.
- `plan_response` approve does not auto-send a continuation prompt (the hub does
  not queue one on approve); it only relaxes plan mode for the next prompt.
- `goal` commands `pause`/`resume`/`clear` are rejected locally when the runner
  has not observed the goal (after a runner reconnect the in-memory tracker is
  empty until the next command/provider goal event).
- Claude `permissionMode: auto` has no `--permission-mode` mapping and is
  recorded+logged only (the Claude CLI mapping covers `default`, `acceptEdits`,
  `plan`, `bypassPermissions`).

## Agent specs (`--agent` / `BERRY_AGENT_SPEC`)

| spec | adapter | notes |
|---|---|---|
| `acp:<cmd> [args...]` | `AcpAdapter` | ACP JSON-RPC 2.0 over stdio |
| `mock:<path> [args...]` | `AcpAdapter` | alias of `acp:` (used by tests) |
| `claude` | `ClaudeAdapter` | `claude -p ... --output-format stream-json`; `BERRY_CLAUDE_PATH` overrides binary |
| `codex` | `CodexAdapter` | spawns `$BERRY_CODEX_APP_SERVER_BIN` (default `codex`) `app-server` |
| `codex:<cmd> [args...]` | `CodexAdapter` | spawns `<cmd> app-server [args...]` (an explicit leading `app-server` is not duplicated) |
| `codex [args...]` | `CodexAdapter` | default binary + extra args |
| `pi` | `PiAdapter` | spawns `$BERRY_PI_PATH` / `$BERRY_PI_COMMAND` (default `pi`) `--mode rpc` |
| `pi:<cmd> [args...]` | `PiAdapter` | spawns `<cmd> --mode rpc [args...]` (an explicit `--mode` is not duplicated; e.g. `--session <id>` passes through) |
| `pi [args...]` | `PiAdapter` | default binary + extra args (still appends `--mode rpc` unless `--mode` is supplied) |
| `<flavor>` | `AcpAdapter` | declarative ACP flavor (see [Flavors](#acp-flavors-srcflavorsrs)); `name()`/`source.agent` = the flavor key |
| `<flavor>:<cmd> [args...]` | `AcpAdapter` | full argv override (default args dropped) + the flavor's env; `source.agent` = the flavor key |
| `<flavor> [extra args...]` | `AcpAdapter` | flavor default argv + extra args appended |

`runner.hello.capabilities.agents` advertises `["acp", "claude", "codex", "pi"]`
followed by every flavor key:
`["acp", "claude", "codex", "pi", "agy", "copilot", "cursor", "dsh", "grok", "hermes", "kimi", "opencode", "zcode"]`.

## ACP flavors (`src/flavors.rs`)

Declarative table of the legacy TS ACP launchers (M3 B8c / Parity H-07 base
slice). Every flavor is served by the generic `AcpAdapter`; the table only
contributes default argv and env. Commands/args/env are taken from the legacy
sources (`cli/src/<flavor>/{run*,utils/*Backend}.ts`, `agentLaunchCommand.ts`)
and have **not** been verified against real installed binaries yet.

| key | label | default argv | env | notes |
|---|---|---|---|---|
| `agy` | Antigravity | `agy acp` | `GEMINI_FORCE_FILE_STORAGE=true`; removes `SSH_CLIENT`, `SSH_CONNECTION`, `SSH_TTY` | legacy `agy/utils/agyAcpBackend.ts`: forces file-storage OAuth and strips SSH session markers |
| `copilot` | Copilot | `copilot --acp --stdio` | — | legacy `copilot/utils/copilotBackend.ts`; TS also appends `--mode <agentMode>` for non-interactive modes and honors `COPILOT_CLI_PATH` |
| `cursor` | Cursor | `agent acp` | — | legacy `cursor/utils/cursorAcpBackend.ts`; TS may prepend `--auto-review`, `--worktree [name]`, `--add-dir <dir>`, `--model <id>` |
| `dsh` | DeepSeek Harness | `dsh --profile acp` | — | legacy `dsh/utils/dshBackend.ts`; TS may add `--patch <file>` and sets `DSH_PERMISSION_MODE` / bridge env at spawn (not ported yet); honors `BERRY_DSH_ACP_COMMAND` |
| `grok` | Grok Build | `grok --cwd . agent stdio` | — | legacy `grok/utils/grokBackend.ts`: top-level `--cwd <cwd>` before `agent`, optional `--model` / `--reasoning-effort`; `.` = turn cwd (child spawned in it); `XAI_API_KEY` inherited |
| `hermes` | Hermes | `hermes acp` | — | legacy `hermes/utils/hermesBackend.ts`; honors `BERRY_HERMES_ACP_COMMAND` |
| `kimi` | Kimi | `kimi acp` | — | legacy `kimi/utils/kimiBackend.ts`; model selection goes over ACP, not `KIMI_MODEL` |
| `opencode` | OpenCode | `opencode acp` | — | legacy `opencode/utils/opencodeBackend.ts`: v2 `opencode acp` (cwd from spawn); v1 needs `--cwd <cwd> --port <p> --hostname 127.0.0.1` |
| `zcode` | ZCode | `zcode-acp-server` | `ZCODE_BIN=/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs` | legacy `zcode/utils/zcodeBackend.ts`: bare executable, no args; `ZCODE_BIN` default only when unset; per-session `ZCODE_ACP_MODE` not ported yet; honors `BERRY_ZCODE_ACP_COMMAND` |

Env rules: a variable already present in the parent environment is never
overridden by a flavor default (operator env wins, mirroring the TS overlays);
`env_remove` entries are always stripped from the child. `ZCODE_ACP_MODE` /
`DSH_PERMISSION_MODE` spawn-time permission overlays and the legacy binary
override env vars (`BERRY_DSH_ACP_COMMAND`, `BERRY_HERMES_ACP_COMMAND`,
`BERRY_ZCODE_ACP_COMMAND`, `COPILOT_CLI_PATH`) are not wired into the runner
yet.

Examples: `--agent dsh`, `--agent dsh:/opt/dsh/bin/dsh --profile acp`,
`--agent cursor`, `--agent opencode:/usr/local/bin/opencode acp`. Raw
`acp:` / `mock:` specs keep `name() == "acp"`; flavor specs report the flavor
key (so `event.source.agent` / `source.backend` is e.g. `dsh`).

## Codex app-server adapter (`src/codex.rs`)

Wire format: JSONL jsonrpc-lite over stdin/stdout (same shape as the legacy
`cli/src/codex/codexAppServerClient.ts`; frames are sent **without** a `jsonrpc`
member and incoming frames with or without it are accepted). One child process
is spawned per turn (`kill_on_drop`), like the ACP adapter.

Request flow:

1. `initialize {clientInfo:{name:"berry-bot-codex-client",...}, capabilities:{experimentalApi:true}}`
   → response → notification `initialized`
2. `thread/start {cwd, approvalPolicy:{granular:{sandbox_approval:false,rules:false,skill_approval:false,request_permissions:false,mcp_elicitations:true}}}`
   → `thread.id` (and optional `model`). The granular policy still auto-rejects
   command/sandbox approvals (there is no Codex permission bridge) while letting
   MCP elicitations reach the question bridge instead of being auto-declined.
3. `turn/start {threadId, cwd, input:[{type:"text", text: prompt}]}`
4. cancel (`ctx.cancel`) → `turn/interrupt {threadId, turnId}` (turn id comes
   from `turn/start` response or the `turn/started` notification), then waits
   up to 1s for the interrupted `turn/completed`; the child is always killed
5. short-lived `thread/start`/`turn/start` ids are per child; threads are not
   resumed across turns (each turn gets a fresh app-server thread)

Server→client requests:

- `item/tool/requestUserInput` and `mcpServer/elicitation/request` go through
  the shared `QuestionBroker` (same flow as the ACP adapter): emit
  `question.requested{question: QuestionRecord{requestId: "q-<JSON-RPC id>",
  sessionId, turnId, toolCallId?, prompt, fields?}}`, await
  `hub.command.respond_question` (matched by `requestId`), the turn cancel
  token, or the question timeout (default 300s, env
  `BERRY_RUNNER_QUESTION_TIMEOUT_MS`, or `CodexAdapter::with_question_timeout`),
  then emit `question.resolved` / `question.cancelled{reason}` and answer the
  child. Waiters are spawned so the stdout reader never blocks.
  - `item/tool/requestUserInput` (`itemId`, `questions:[{id, header, question,
    isOther?, isSecret?, options?:[{label, description}]}]`, `isBlocking`) maps
    to `fields = {isBlocking?, questions:[{id, prompt, header?, question?,
    isOther?, isSecret?, options:[{id, label, description?}]}]}` (web-next
    Cursor `{questions:[...]}` shape; `prompt` = first `question`, options
    `id` = `label`). Accepted result: `{answers: {<questionId>:
    {answers: [<string>, ...]}}}` (accepts bare array/string/`{answers:{...}}`
    client maps). Declined/timeout/cancelled/unavailable result:
    `{answers: {}}` — the protocol has no decline variant, so the schema-valid
    empty answers map is sent.
  - `mcpServer/elicitation/request` maps `requestedSchema` directly to `fields`
    (or a URL-confirmation `{questions:[...], url}` for `mode:"url"`); accepted
    result: `{action:"accept", content}` (`content` coerced per schema:
    string/boolean/number/integer/array, `user_note: ` note suffix); declined:
    `{action:"decline", content:null}`; timeout/cancelled/unavailable:
    `{action:"cancel", content:null}`.
- Any other reverse request (approvals, `item/tool/call`, ...) is answered with
  JSON-RPC error `-32601` — the runner has no Codex permission bridge yet.

### Notifications mapped (`parse_codex_notification`)

| notification | adapter events |
|---|---|
| `item/agentMessage/delta` | `message.delta` (char offsets; consecutive duplicate deltas dropped) |
| `item/completed` (`agentMessage`) | `message.settled` (prefers item text, else accumulated delta text) |
| `item/reasoning/textDelta`, `item/reasoning/summaryTextDelta` | `thinking.delta` |
| `item/completed` (`reasoning`) | `thinking.settled` (item text/summary_text, else accumulated) |
| `item/started` (`commandExecution`) | `tool.started` (`kind: execute`, `name: command_execution`, `input: {command, cwd}`) |
| `item/commandExecution/outputDelta` | `tool.output` (accumulated `output`) |
| `item/completed` (`commandExecution`) | `tool.completed` / `tool.failed` (`exitCode`, `output`, `error`) |
| `item/started` / `item/completed` (`fileChange`) | `tool.started` / `tool.completed` / `tool.failed` (`kind: edit`, `changes: FileChange[]`) |
| `item/started` / `item/completed` (`mcpToolCall`) | `tool.started` / `tool.completed` / `tool.failed` (`kind: other`, `name: mcp__<server>__<tool>`) |
| `turn/plan/updated`, `item/completed` (`plan` / `todo*`) | `plan.updated` (`todo_list` entries or `proposed_plan` markdown) |
| `thread/tokenUsage/updated` (+ `turn/…`, `usage/updated`) | `usage.updated` (prefers `last` over `total`; `last_token_usage` / `last` / snake+camel keys) |
| `turn/started` | none (TurnRunner already emits `turn.started`); records native turn id |
| `turn/completed` | none; sets outcome `completed` / `failed` / `cancelled` (failed also emits `error.occurred`) |
| `error` (non-retryable) | `error.occurred` (`kind: provider_error`, `code: codexErrorInfo`) + terminal failure; `willRetry:true` ignored |
| `turn/diff/updated` | `artifact.diff` |
| `account/rateLimits/updated` | `usage.rate_limit` |
| `item/started` / `item/completed` (`contextCompaction`), `thread/compacted` | `context.compaction.started` / `context.compaction.completed` |
| `thread/status/changed` (`systemError`) | `error.occurred` |
| `item/reasoning/summaryPartAdded` | ignored (no section-break event) |
| `codex/event/*` wrapped legacy events | subset: `item_started/completed`, `agent_message_delta`, `reasoning_content_delta`, `exec_command_output_delta`, `error`, `plan_update`, `task_started`, `task_complete`, `turn_aborted`, `task_failed`, `context_compacted` |
| anything else | ignored (debug log, no panic) |

Open message/thinking streams are settled at turn end with
`flush_codex_streams` (messages first, then thinking).

Test binaries: `berry-test-mock-codex` (`--delay-ms`, `--interrupt-marker`,
`--question`, plus scenario flags `--goal`, `--background`, `--subagent`,
`--compaction`, `--retry`) implements the subset of the protocol above used by
`tests/codex_adapter.rs`, `tests/event_parity.rs` and
`tests/hub_integration.rs`. `--question` sends a server→client
`item/tool/requestUserInput` request (id `q-req-1`, `itemId` `tool-q`, question
`choice`/`Pick one` with options `A`/`B`) after the first completed agent
message, logs the received response to stderr, and emits the answer summary as
a second agent message item (`msg-q-1`, e.g.
`answer:{"choice":{"answers":["A"]}}` / `answer:{}` / `answer:error:...`).

## Pi adapter (`src/pi.rs`)

Wire format: flat JSONL over stdin/stdout (legacy `cli/src/pi/types.ts`,
`runPi.ts`, `loop.ts`, `piTransport.ts`). Commands are
`{id, type, ...fields}`; Pi responses are
`{type:"response", id, command, success, data?, error?}` correlated by the
stringified `id`; events are flat `{type, ...}` objects (no JSON-RPC
`method`/`jsonrpc` envelope). One child process is spawned per turn
(`kill_on_drop`), like ACP/Codex.

Launch: `<bin> --mode rpc [extra args...]`. The legacy `--extension
<berry-extension.ts>` argument is **not** passed (the runner bundles no Berry
Pi extension); session resume is an explicit `--session <id>` arg, and the
working directory comes from the process cwd (`TurnContext.cwd`). The default
binary is `$BERRY_PI_PATH` > `$BERRY_PI_COMMAND` > `pi` (the legacy
`getAgentLaunchCommand('pi')` default is `pi`).

Request flow:

1. `{id, type:"get_state"}` → response (startup health check; `data.model.id`
   is captured for usage attribution). A spawn failure / `get_state` failure
   or timeout fails the turn with `error.occurred`.
2. `{id, type:"prompt", message}` (legacy Pi prompt fields are only `message`
   and optional `images`/`streamingBehavior`; no session/cwd fields).
3. stream events until terminal: `agent_end` (unless `willRetry:true`),
   `agent_settled`, an `error` event, or a `message_end`/`turn_end` with
   `stopReason:"error"`.
4. cancel (`ctx.cancel`) → `{id, type:"abort"}`, waits up to 1s for the
   cancelled terminal, settles accumulated text/thinking streams, outcome
   `cancelled`; the child is always killed.
5. open streams are settled at turn end with `flush_pi_streams` (messages
   first, then thinking), which is idempotent.

### Events mapped (`parse_pi_event`)

| Pi event | adapter events |
|---|---|
| `message_update` (`assistantMessageEvent.type` `text_delta` / `thinking_delta`, `contentIndex`) | `message.delta` / `thinking.delta` (Unicode-scalar cumulative offsets; stream id `pi-<turn>-m<seq>-<text\|thinking>-<index>`) |
| `message_update` / `message_end` / `turn_end` carrying `message.content` blocks (`text`, `thinking`/`reasoning`), when deltas were missing | emits only the missing suffix as `*.delta` (fallback for content-block-only fixtures) |
| `message_end`, `turn_end`, `agent_end` | `message.settled` / `thinking.settled` for open streams (once per stream; `message_start` also flushes an open stream and starts message `seq+1`) |
| `tool_execution_start` (`toolCallId`, `toolName`, `args`) | `tool.started` (`call_id`/`native_call_id` = `toolCallId`, `name`/`native_name` = `toolName`, `input` = `args`, `status: in_progress`) |
| `tool_execution_update` (`partialResult`) | `tool.updated` (`progress` = `partialResult`) |
| `tool_execution_end` (`result`, `isError`) | `tool.completed` / `tool.failed` (`status`, `output` = joined text of structured `{content:[{type:"text"}]}` else raw `result`, `exit_code` from `result.exitCode`/`details.exitCode`, `error` when `isError`) |
| `message_end` / `turn_end` `message.usage`, or `turn_end.usage` | `usage.updated` (`input`→`inputTokens`, `output`→`outputTokens`, `cacheRead`→`cacheReadTokens`, `cacheWrite`→`cacheCreationTokens`, `totalTokens`→`totalTokens`/`contextTokens`; `cost` has no unified field and is ignored; identical consecutive usage from `message_end`+`turn_end` deduped; all-zero skipped) |
| `compaction_start` / `auto_compaction_start` | `context.compaction.started` (`trigger` = reason, default `threshold`; duplicate starts ignored) |
| `compaction_end` / `auto_compaction_end` (only with a matching start) | `context.compaction.completed` (`tokens_after` from `estimatedTokensAfter`) or `context.compaction.failed` (`errorMessage`) |
| `error` (non-retryable) / `message_update.assistantMessageEvent.type == "error"` / `message.stopReason == "error"` | `error.occurred` (`kind: provider_error`, once across `message_end`+`turn_end`) + terminal outcome `failed` (partial streams settle first); `stopReason == "aborted"` is `cancelled`, never an error |
| `turn_end` | records `message.stopReason` and usage; **not** terminal (Pi emits one per tool-loop iteration) |
| `agent_end` (`willRetry:true` ignored) / `agent_settled` | terminal; outcome `completed` unless a failure/cancel already claimed it |
| `session_info_changed` (`name`) | `session.title.changed` |
| `plan_update` / `todo_update` / `plan_updated` / `todos_updated` (`plan`/`todos`/`entries`/`items`/`steps`) | `plan.updated` (`kind: todo_list`) |
| `message_start`, `turn_start`, `agent_start`, `response`, `keep_alive`, `extension_ui_request`, `entry_appended` | ignored (response is consumed by the RPC id correlator) |
| anything else | ignored (debug log, no panic) |

Tool kind mapping: bash→execute, read→read, edit/write→edit,
grep/find/ls→search, fetch/web→fetch, anything else→other (case-insensitive).

Mapped additionally (B6d, D-04..D-12): `auto_retry_start` / `auto_retry_end` →
`error.retry` / `error.resolved` (or `notice` on final failure);
`summarization_retry_*` → `notice`; `extension_ui_request{method:"notify"}` →
`notice`; `compaction_end` carries `summary` (`context.compaction.summary`),
`aborted:true` maps to `context.compaction.failed`; goal/subagent/workflow/
background tool calls (`create_goal`/`get_goal`/`update_goal`, `task`/`agent`,
`workflow`, `run_in_background`) project onto the matching unified events.

Not mapped yet: Pi extension UI requests other than `notify` (no
permission/question bridge), tool-result image blocks (`artifact.image`),
`get_session_stats` context-window enrichment, and `entry_appended` history
sync. `plan_update` with an empty list is still ignored (no `plan.removed`).

Test binary: `berry-test-mock-pi` (`--delay-ms`, `--abort-marker`, plus
scenario flags `--retry`, `--notice`, `--compaction`, `--goal`, `--subagent`,
`--background`) implements the subset of the protocol above used by
`tests/pi_adapter.rs`, `tests/event_parity.rs` and `tests/hub_integration.rs`.

## Unified event projections (B6d: D-04..D-12 · H-03)

Runner adapters normalize provider events into the `BerryEvent` payloads
defined in `berry-protocol` (`crates/berry-runner/src/{goal,workflow,background,subagent,compaction,diag}.rs`).
Every projection is a pure function over provider JSON fixtures (unit tested
in-module and again through `tests/event_parity.rs` + fake-hub
`tests/hub_integration.rs`).

| Event family | Claude (`src/claude.rs`) | Codex (`src/codex.rs`) | Pi (`src/pi.rs`) | ACP / flavors (`src/acp.rs`) |
|---|---|---|---|---|
| **goal** (`goal.updated` / `goal.cleared`) | `active_goal` frame → `goal.updated` (`origin: synthesized`, `confidence: weak`; `tokens_at_start` never written to `tokens_used`; `last_reason` → `blocked`; `set_at` → `time_used_seconds`/`created_at`; identical snapshots folded); `goal_status{met:true}` → immediate `goal.updated{status: complete}` + `goal.cleared{reason: goal_met}`; `active_goal` with `value:null` → `goal.cleared` | `thread/goal/updated` → `goal.updated` (`provider_native`/`strong`, same `GoalRecord`; identical folded; `goal:null` → cleared); `thread/goal/cleared` → `goal.cleared`; wrapped `codex/event/thread_goal_updated|cleared` | goal tool results (`create_goal`/`get_goal`/`update_goal`) via generic hook | DSH `create_goal`/`get_goal`/`update_goal` tool results (`goalTools.ts` envelopes, `phase` alias, `roundsStarted`→`iterations`, `maxGoalRounds`→`token_budget`; `tool_result`/`weak`); dialect `goal_update`/`goal_updated`/`goal` session updates (`provider_native`/`strong`); `goal_cleared`/`goal_clear` → `goal.cleared`; goal tool results also observed on any flavor |
| **plan** (`plan.updated` / `plan.removed`) | `TodoWrite` → `plan.updated` (`todo_list`, `claude-plan-<turn>`, empty todos → `plan.removed`); `ExitPlanMode` → `proposed_plan` markdown (input `plan` or preceding assistant text) | existing `turn/plan/updated` / `item/completed plan` (`todo_list` / `proposed_plan` + `status: proposed`); empty plan list → `plan.removed` | existing `plan_update`/`todo_update`/`plan_updated`/`todos_updated` → `todo_list`; empty list still ignored | ACP `sessionUpdate: plan` → `todo_list` (or `proposed_plan` when `markdown`/`content` present); empty entries → `plan.removed` |
| **workflow** (`workflow.started/updated/backgrounded/completed/failed/cancelled`) | workflow tool calls/results: script/meta parser → phases + agent labels; started (+ backgrounded when `run_in_background`), completed with return value, failed, cancelled; workflow agents mirrored as `subagent.*` with `workflowId` | — (Codex has no workflow tool concept) | workflow tool calls/results (same engine; start/completed/failed/cancelled) | DSH `workflow` tool (`meta.phases` / script `phase()` + `label:`/`phase:` scan, truncation markers stripped; completed / backgrounded job `workflow-<hex>` / `Error:`); `tool_call_update` progress → `workflow.updated`; backgrounded jobs also raise `background.started{kind:"workflow"}` and finish on completion/failure/cancellation; workflow agents mirrored as `subagent.*` |
| **background** (`background.started/updated/finished/snapshot/lost/attention`) | `system/background_tasks_changed` + role-wrapped snapshots → `background.snapshot` (folds identical); `task_started`/`task_progress`/`task_notification` → started/updated/finished/attention (`needs_user_action` separate from `awaited`); `Bash`/`Task`/`PowerShell` `run_in_background` → started, result `ID:` promotes task id; turn end unfinished → `background.lost` | `commandExecution` with `background`/`monitor` flag → started + finished on item completion; open command items at terminal `turn/completed` → adapter handoff `background.started` (`provenance: adapter_handoff`, `confidence: weak`); process exit → `background.lost` | `run_in_background` tool args → started, result `ID:` promotes, process exit → `background.lost` | tool rawInput `run_in_background`/`background` → started + result id promotion; open tools at turn end → adapter handoff `background.started` (kind `command`/semantic, `awaited`/`needs_user_action` explicit) then `background.lost` on child exit |
| **subagent** (`subagent.started/updated/completed/failed/cancelled`) | `Task`/`Agent` tool_use → started (description/prompt/subagent_type/model); tool_result → completed/failed; sidechain frames (`parent_tool_use_id`) are not streamed as main text and their tool events carry `source.agent_id = parent_tool_use_id` | `collabAgentToolCall` items (`spawn_agent`/`wait_agent`/`close_agent`/...) → started/updated/completed/failed/cancelled per `agentsStates`; `rawResponseItem/completed` V2 `spawn_agent` function_call → started, `function_call_output` → completed/failed; `subagent`/`agentRun` items | `task`/`agent`/`subagent` tool calls → started/completed/failed | ACP/flavor `task`/`agent`/`subagent`/`invoke_subagent`/`spawn_agent`/`cursor/task` (incl. free-text titles like `Run invoke_subagent`) → started/completed/failed/cancelled; workflow agents mirrored with `workflowId` |
| **compaction** (`context.compaction.started/summary/completed/failed`) | `system/status{status:"compacting"}` → started; `system/status{compact_result:"failed", compact_error}` → failed; `system/compact_boundary` → (started if missing) + summary if present + completed with `pre_tokens`/`post_tokens`; identical boundaries folded; dangling start fails at turn end | `item/started`/`item/completed contextCompaction` (summary, token deltas, failed status/error), `thread/compacted` (summary/tokens), wrapped `codex/event/context_compacted` | `compaction_start`/`auto_compaction_start` → started; `compaction_end`/`auto_compaction_end` → summary + completed / failed (`errorMessage`, `aborted` → failed "compaction canceled"); dangling start fails at turn end | custom `compaction_start`/`compaction_end` session updates (summary/tokens/failure) |
| **error / retry / notice** (`error.occurred/retry/resolved`, `usage.rate_limit`, `notice`) | `system/api_error` → `error.retry` (stable id `claude-api-error-<turn>`, `retryAttempt`/`maxRetries`, identical consecutive folded) or `error.occurred`; `rate_limit_event` → `usage.rate_limit` (`allowed` suppressed, identical folded); failed `result` → `error.occurred`; successful `result` → `error.resolved` for the folded retry | retryable `error`/wrapped `codex/event/error` (`willRetry:true`) → `error.retry` (folds identical; `attempt`/`maxAttempts`/`retryAfterMs` when present); `turn/completed` completed → `error.resolved`; non-retryable errors and `thread/status/changed systemError` → `error.occurred`; wrapped `codex/event/error` | `auto_retry_start` → `error.retry`; `auto_retry_end` success → `error.resolved`, failure → `notice`; `summarization_retry_*` → `notice`; `extension_ui_request{method:"notify"}` → `notice`; consecutive identical notices/retries folded | custom `error`/`session_error` → `error.occurred`; `notice` → `notice` (deduped); `rate_limit` → `usage.rate_limit` |

**Channel defaults** (`src/adapter.rs`): plan/workflow/subagent/compaction/
error/notice/background lifecycle events default to `transcript`;
`goal.*`, `background.snapshot` and `background.lost` default to `state`
(turn/session events unchanged; permission/question/`goal.command` remain
`control`).

**Claude tool-kind mapping (H-03)**: `Read`/`NotebookRead` → read,
`Edit`/`Write`/`NotebookEdit`/`MultiEdit` → edit, `Delete`/`Remove` → delete,
`Move`/`Rename` → move, `Bash`/`BashOutput`/`KillBash`/`KillShell`/`Shell`/
`PowerShell`/`Monitor` → execute, `Grep`/`Glob`/`LS` → search,
`WebFetch`/`WebSearch` → fetch, `Task`/`Agent` (and `Task:*`/`Agent:*`) →
subagent, everything else (including `TodoWrite`, `ExitPlanMode`, unknown
future tools) → other. Unknown line types / unknown system subtypes / unknown
content blocks are ignored without failing the turn.

**Mock scenario flags** (off by default; default mock output is unchanged):
- `berry-test-mock-agent` (ACP): `--goal`, `--workflow`, `--background`, `--handoff`, `--subagent`, `--plan-removed`, `--proposed-plan`, `--compaction`, `--notice`, `--error`, `--rate-limit`; also accepts `session/set_mode` (responds `{}` and emits `sessionUpdate: current_mode_update` with the requested `modeId`)
- `berry-test-mock-codex`: `--goal`, `--background`, `--subagent`, `--compaction`, `--retry`; plus `--goal-rpc` (accepts `thread/goal/set` and emits `thread/goal/updated`) and `--rpc-marker <path>` (appends `{method, params}` JSON lines for `thread/start`, `turn/start`, `thread/goal/set`)
- `berry-test-mock-pi`: `--retry`, `--notice`, `--compaction`, `--goal`, `--subagent`, `--background`

B6h command integration coverage lives in `tests/extended_commands.rs`
(fake hub + mock ACP/Codex); Claude `--permission-mode` mapping is covered in
`tests/claude_adapter.rs`, state machine / mapping unit tests in
`src/commands.rs` and `src/turn.rs` (`command_state_tests`).

**Known gaps** (tracked as remaining in the B6d report): `workflow.removed`
has no provider source yet; Claude `workflow_progress` SDK frames are not a
real Claude CLI frame today (workflow is handled through the workflow tool
call); Codex V2 raw spawn uses `call_id`/`task_name` as a best-effort
`agent_id` because the child thread id arrives out-of-band; ACP tool
open-handoff marks the tool as background but does not close the tool record
to `completed`; Pi empty `plan_update` still does not emit `plan.removed`.


## Local state, offline spool, concurrency & watchdogs (H-08/H-09/H-12/H-13/H-16/H-18)

### H-08 session persistence & native-session resume

Persistence is **opt-in**: set `BERRY_RUNNER_STATE_DIR` (or `--state-dir`).
When unset, nothing is read or written and behaviour matches earlier
releases. Layout (dirs `0700`, files `0600`, atomic `tmp` + `rename`):

```text
<state_dir>/sessions/<sanitized-session-id>-<sha256[..4]>.json   # SessionState
<state_dir>/children/<pid>.json                                  # spawned agent child (H-16)
```

`SessionState` (camelCase JSON, `version: 1`): `sessionId`,
`nativeSessionId`, `agent`, `cwd`, `model`, `reasoningEffort`,
`permissionMode`, `interactionMode`, `goal{objective,tokenBudget,status,updatedAt}`,
`lastSourceSeq`, `runnerPid`, `updatedAt`. Corrupt or mismatched files are
ignored (warn) and removed by startup cleanup (`BERRY_RUNNER_STATE_TTL_MS`).
`lastSourceSeq` continues `sourceSeq` monotonically across runner restarts.

Per-adapter resume on the next turn (a fresh runner process restores the
persisted native id from disk; within one runner process the id learned during
a turn is cached too):

| adapter | learned from | resume action | failure fallback |
|---|---|---|---|
| ACP / flavors | `session/new` `sessionId` | `session/load {sessionId, cwd, mcpServers}` when `agentCapabilities.loadSession === true` | warn, `session/new` |
| Claude | `system/init` `session_id` | `--resume <id>` (operator extra args carrying `--resume`/`-r`/`--continue`/`-c`/`--fork-session` win) | warn, retry once without `--resume` when the first attempt produced no output and exited non-zero |
| Codex | `thread/start` `thread.id` | `thread/resume {threadId, ...threadParams}` | warn, `thread/start` |
| Pi | `get_state` `sessionId` | `--session <id>` at spawn (operator spec `--session` wins) | (Pi reports errors through get_state/prompt) |

The learned native id is persisted on every change and stamped on every
subsequent `BerryEvent`: `source.nativeSessionId` (and included in the
deterministic `eventId` input). The ws layer also sends the reserved
`runner.session.state` notification `{sessionId, nativeSessionId}`.
**Protocol note:** `RunnerSessionStateParams` is not yet modelled in
`berry-protocol` and `runner.session.state` is documented as reserved; the
runner sends it as a notification (no id, no response expected).

### H-09 offline event spool

Enabled when `BERRY_RUNNER_SPOOL_DIR` (or `--spool-dir` / `<state_dir>/spool`)
is set. Every outbound `runner.event` is first appended as a JSON line to
`events.jsonl` (`0600`), then sent live as a `runner.event` notification. A
live event is removed from the spool only after the frame was written to the
WebSocket (`Outbox::confirm_frame`). While the connection is down, events
produced by cancelled/late turns stay in the spool.

After the next `runner.hello` is accepted, pending events are replayed in
batches of at most **256** (`RUNNER_EVENT_MAX_BATCH`) as `runner.event`
**requests** (`id: "spool-replay-<n>"`), awaiting the hub's response
(`{accepted, duplicates}` or an error). On response the batch is acknowledged
out of the spool (an error also drops that batch with a warn to avoid endless
retries); on send/timeout failure the batch stays spooled and is retried on the
next reconnect. Live delivery waits until replay drains the spool. The hub's
`(session_id, event_id)` idempotency makes crash-between-send-and-ack safe.
Spool entries are bounded by `BERRY_RUNNER_SPOOL_MAX_EVENTS` (default 5000) and
`BERRY_RUNNER_SPOOL_MAX_BYTES` (default 64 MiB), dropping oldest first;
unparseable lines and duplicate event ids are skipped on load and compacted on
open. On disconnect the runner detaches the outbox *before* cancelling active
turns and joins prompt tasks (2s grace) so late `turn.ended` events reach the
spool before the next reconnect.

### H-16 concurrency, cancellation, timeouts, orphan cleanup

- **Per-session**: at most one turn per session runs at a time (per-session
  async mutex). A newer `hub.command.prompt` for an active session cancels the
  previous turn's token first (`turn.ended{outcome:"cancelled"}`) and then
  starts; the previous receipt stays `applied`.
- **Global**: at most `BERRY_RUNNER_MAX_CONCURRENT_TURNS` (default 8; `0` =
  unlimited) turns run concurrently across sessions. Over-limit prompts wait
  FIFO for a semaphore permit (a cancel while queued stops waiting and runs an
  already-cancelled turn, which settles as cancelled). Different sessions run
  in parallel up to the limit.
- **Turn timeout** (`BERRY_RUNNER_TURN_TIMEOUT_MS`, default 0 = disabled):
  cancels the adapter child token, emits
  `error.occurred{kind:"timeout", code:"turn_timeout"}` then
  `turn.ended{outcome:"failed", stopReason:"timeout"}` and returns a `failed`
  receipt (`error.code = "turn_timeout"`). If the adapter does not stop within
  5s after the cancel, its task is aborted.
- **Turn stall** (`BERRY_RUNNER_TURN_STALL_MS`, on by default — three minutes,
  then every five, six times at most): keeps a line in the conversation when no
  adapter event arrives for the interval, `notice{severity:"warning",
  code:"turn.stalled", inTranscript:true, message:"<Agent> has sent nothing for
  N minutes and the turn is still open. …"}` — the old cli `TurnStallWatch`'s
  words. A permission or a question of the session pending means the turn waits
  on the person: nothing is said, and the silence is counted from their answer.
  It never cancels the turn (`turn_notices.rs`).
- **Turn end** (always on): a turn that ended on anything but a text reply —
  its last output a thinking block or a tool call — is said to have ended, and
  on what, as a line kept before `turn.ended`
  (`notice{severity:"info", code:"turn.ended_without_reply", inTranscript:true}`).
  Nothing is said when a text reply ended it, the agent produced nothing, the
  runner itself spoke after the agent's last output, the person stopped the
  turn, it failed, or it ended on a tool that waits for the person.
- **Child tracking / orphan reap**: every spawned agent child is recorded in
  `<state_dir>/children/<pid>.json` (`pid`, `sessionId`, `agent`, `turnId`,
  `runnerPid`, `startedAt`, `startMarker` from `ps -o lstart=`) and removed
  when the child exits. On runner startup (`run_forever`/`run_once`) records
  for dead pids are removed; a live pid whose start marker changed (pid reuse)
  is left alone and its record removed; a live child owned by a dead runner
  whose marker still matches is terminated (`SIGTERM`, then `SIGKILL` after
  ~500ms). `BERRY_RUNNER_REAP_ORPHAN_CHILDREN=0` disables the kill step.
- Heartbeats and `runner.hello` wait are both interruptible by shutdown.

### H-12 model configuration (minimal set)

- Runner-wide default: `--model` or `BERRY_RUNNER_MODEL`.
- Per-session override: `session_config` (forward-compatible raw extension,
  since `SessionConfigCommandParams` has no model field yet): the runner reads
  optional `model` and `reasoningEffort` (`reasoning_effort` / `effort` aliases)
  from the raw `hub.command.session_config` params (string, 1-128 chars;
  invalid values reject the command with `invalid_params`), stores them in
  memory and in persisted session state (per-session model wins over the runner
  default), and includes the effective model in `turn.started.model`.
- Adapter mapping: Claude `--model` (operator extra args win); Codex
  `thread/start`/`thread/resume` `model`, `turn/start` `model` + `effort`;
  Pi `--model` at spawn (operator `--model` wins); ACP best-effort
  `session/set_model {sessionId, modelId}` (failure/timing out logs a warn and
  the turn continues).
- **Protocol follow-up**: add optional `model` / `reasoningEffort` to
  `SessionConfigCommandParams` (and/or `PromptCommandParams`) so the hub can
  forward them with schema validation; the runner already accepts them.

### H-13 `berry-runner usage`

Local transcript aggregator (the legacy external HTTP usageQuery template is
not ported):

```text
berry-runner usage [--root <dir>|--root <agent>=<dir>]... [--since <24h|7d|YYYY-MM-DD|ISO-8601|epoch>]
                   [--agent claude|codex|pi]... [--json]
```

Default roots: `~/.claude/projects` (claude), `~/.codex/sessions` (codex),
`~/.pi/agent/sessions` (pi). JSON report (camelCase): `sinceMs`,
`generatedAt`, `roots[{agent,path,exists,files,entries}]`,
`totals{requests,inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,reasoningTokens,totalTokens}`,
`byModel`, `byAgent`, `byProject` (each `{key, ...bucket}` sorted by key).
Token semantics: Claude sums `input_tokens + output_tokens +
cache_creation_input_tokens + cache_read_input_tokens` per assistant message
(deduped by `message.id` + `requestId`); Codex uses `event_msg.token_count`
cumulative deltas (or `last_token_usage`), `cached_input_tokens` as cacheRead,
`totalTokens = input + output`; Pi uses assistant `usage`
(`input`/`output`/`cacheRead`/`cacheWrite`, `totalTokens` if present, deduped
by message id). Unknown/corrupt lines are skipped; entries without a timestamp
use the file mtime. `--since` without a timezone is UTC midnight.

### H-18 CLI tool commands

- `berry-runner doctor [--hub URL] [--token T] [--state-dir DIR] [--agent SPEC]
  [--timeout-ms N] [--json]` — checks hub (CLI/env/auth URL + TCP connect),
  token presence (never printed; CLI > `BERRY_RUNNER_TOKEN`/`BERRY_HUB_TOKEN` >
  auth file), state dir writability (default `$HOME/.berry-runner`), spool
  dir, terminal shell, agent spec parse + executable lookup. Exit 0 only when
  no check is `fail` (missing hub/token are `warn`).
- `berry-runner auth login --hub <url> --token <token> | status [--json] |
  logout` (global `--state-dir`) — stores credentials in
  `<state_dir>/auth.json` (`0600`, atomic); status/doctor/logs never print the
  token value. `berry-runner run` falls back to the stored hub/token when
  `--hub`/`--token` and env vars are absent.
- `berry-runner version [--json]` (clap `--version` also works).
- `berry-runner import [--importer-bin <path>] [args...]` — delegates to
  `berry-importer` (explicit flag > `BERRY_IMPORTER_BIN` > sibling binary >
  `PATH`), forwarding args and exit status; if no importer is found it prints
  guidance and exits 0.
- `berry-runner help` / `--help` lists every subcommand.

New mock helper flags used by these tests: `berry-test-mock-agent`
`--load-session` (advertise `loadSession`), `--fail-load`, `--session-id <id>`,
`--rpc-marker <path>`; `berry-test-mock-codex` `--reject-resume` (plus
`thread/resume` recorded in `--rpc-marker`); `berry-test-mock-pi`
`--argv-marker <path>`, `--session <id>`, `--session-id <id>`.
