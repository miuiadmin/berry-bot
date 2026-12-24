# DSH updates in a live Berry Bot session

Berry Bot's DSH launcher can adopt a changed DSH core installation, ACP plugin graph, or startup configuration at the next turn. It does not restart the hub, runner, or Berry Bot session wrapper. The Berry Bot session and the persisted DSH session both keep their IDs. An idle session is not proactively recycled, and a running turn is not interrupted by updates.

## What is detected

- The `dsh` executable resolved by the wrapper's launch environment, including atomic replacements and symlink changes. For standard npm/Homebrew layouts, the installed `@deepseek-ai/dsh` manifest also detects upgrades that leave the launcher unchanged.
- The actual profile's plugin manifest, compatibility permissions, pnpm's desired and installed lockfiles, profile and `$DSH_HOME` patches, the boot-time launch-directory and `$DSH_HOME` `.env` layers, and the explicitly passed `--patch` / legacy `--config` files. A DSH `plugin_manager` result of `restart-required` also requests a handoff. Desktop and ACP normally use separate profiles; upgrading a Desktop-only plugin does not make it an ACP plugin. `$DSH_HOME` is resolved exactly as the running DSH resolves it, whitespace included.
- DSH's profile package-manager lock and the compatibility file's own lock defer activation while a write is in progress. Files must also hold still across samples, and Berry Bot checks again after starting the candidate — this is best-effort sequencing, not an isolation guarantee against a concurrent writer that uses neither lock. For core installs or updates by tools without a shared lock, prefer staging the compatible install and atomically swapping the executable's stable symlink. Merely changing a login shell's `PATH` does not change an already running wrapper's environment. For arbitrary in-place changes that are otherwise invisible (for example rebuilding a linked plugin without modifying its manifest), write a different build ID to `.berry-reload` in the active DSH profile **after** installation, then send the next message as usual.

## Why the DSH child changes

The shipped `acp` profile in DSH 0.2.2-rc.5 disables Cordis HMR (`@deepseek-ai/dsh-acp-app/cordis.patch.yml`). Forcing HMR on and altering the ACP plugin configuration was tested: the old connection returned `the ACP bridge has been disposed`. In-process module replacement is not an upgrade path for the CLI/runtime or a safe general-purpose switch for ACP.

Berry Bot checks the candidate before touching the old one: one ACP initialize request with a 10-second response budget, protocol version 1, and advertised close and restore capabilities. A failed candidate generation is retried only after a cooldown (5 seconds initially, up to 60 seconds). It then closes the old session: once `session/close` has been sent, that old session is treated as ended no matter how (or whether) the reply comes — DSH disposes the session even when its flush reports an error, and a late or timed-out reply leaves it unusable. A confirmed successful close is the only case where the log flush is actually confirmed; after an error or timeout, the recovery continues with the **same** durable ID on the replacement child as a best effort, and the old child's transport is retired before the replacement touches the session (a successful close already releases the writer lease; an unconfirmed close requires confirmed process exit before using the prepared candidate). The replacement restores the ID in the same working directory with the same Berry Bot MCP mounts. Official DSH uses `session/resume` with no replay. The legacy `session/load` path is used when that child advertises it — for the planned handoff and for every later crash or post-abort recovery of the same pinned ID — and its replayed text is suppressed, never re-emitted as a duplicate turn. The first queued prompt is sent only after the swap and existing model/effort restoration. This does not create a new Berry Bot session.

If candidate initialization fails or an update is still in progress, the old child keeps serving. If restore fails, Berry Bot reports failure and keeps the pinned ID so the next attempt retries the **same** conversation — including after a Stop or wrapper restart. A restore failure is never silently answered with a blank session. If the message could not be sent, use **Send now** after fixing the update. Berry Bot marks a message as sent only after ACP dispatch; if an already submitted turn loses its response, Berry Bot reconnects but does not automatically send it again. Installing a new DSH version is not a promise that it can read every old log or run old plugins; maintain compatibility with existing provider/model IDs and back up the DSH home before migrations. `session/resume` can mutate storage (migration or recovery events), so binary rollback after an incompatible migration is not always safe. Running tools, transient approvals, and other process-local state cannot be transferred. DSH retains the permission preset already persisted for the session; the Berry Bot permission bridge remains bound to the session's current approval setting.

The process handoff is CLI-side. An already-running wrapper using a previous Berry Bot binary cannot acquire new code just by upgrading DSH. Do not stop or reopen existing sessions just to install it.

Before writing to ACP, the CLI asks the Hub to persist every row in the batch as **sending**. A successful ACP transport dispatch marks it sent; an ambiguous write keeps the row out of ordinary replay. **Send now** is for a row that is known not to have been sent. Some older Hubs reject an idempotent reservation because they already moved the row to **sending** when they admitted the forced retry. Only on that same admission connection, Berry Bot moves the rejected row through a non-replayable state and asks for a fresh positive receipt. A denial, a lost receipt, or the receipt for a different row never authorizes writing the prompt. On a Hub with DSH delivery ownership reconciliation, a replacement wrapper also settles abandoned sends as **outcome unknown**, rather than unsent.

For DSH engines that advertise durable close and restore, Stop closes the ACP session (including its background descendants) and restores the same ID on the next turn. It does not restart the Berry Bot wrapper. If the old writer cannot be confirmed stopped, Berry Bot refuses to open a new writer. An engine without durable close and restore falls back to root cancellation and reports that background work was not confirmed stopped.

## Forking from a completed turn

In the Berry Bot transcript, open the fork action on a historical prompt to keep the completed history **before** that prompt. Where the assistant reply has a verified following prompt, its fork action keeps history **through that completed reply**. Review the preview before confirming. The original DSH session stays open (or archived) as it was. The new session shares the same working directory; this does not copy or rewind files.

The source runner must be online and have the supported stock DSH runtime. Berry Bot verifies the selected boundary against DSH's durable history and uses DSH's native fork on that machine. The child is resumed by its new native ID and must confirm that binding before Berry Bot reports success. There is no fallback to a blank session or a prompt containing pasted history. Old wrappers need not be restarted to fork if their persisted history still matches exactly; some old or complex transcripts (for example pruned history, ambiguous retries or unsupported attachment forms) cannot be verified and show a preview error instead. Source and child have separate session IDs and message streams.

If the configured `dsh` executable is a Desktop launcher instead of the official Node CLI package, set `BERRY_DSH_FORK_CLI` in the **runner** environment to the absolute path of a matching `@deepseek-ai/dsh` CLI `lib/bin.js`. The runner needs Node 24.9 or later on its PATH and must be restarted to advertise the changed capability. Keep the primary ACP command unchanged; the sidecar must see the same `DSH_HOME` and working directory as the primary runtime. Only DSH `0.2.2-rc.5` is currently enabled for native historical forks.

## Verification

From `cli/`, run the DSH/ACP unit tests with `bun run test src/dsh src/agent/backends/acp/AcpSdkBackend.resume.test.ts` and `bun run typecheck`.

On macOS, test the full launcher/transport path with the **real** locally installed DSH CLI and an offline fake model, without touching the real DSH home or any live Berry Bot hub:

```sh
BERRY_TEST_DSH_JS=/absolute/path/to/dsh/lib/bin.js \
BERRY_TEST_DSH_NODE=/absolute/path/to/node \
  bun run test src/dsh/dshRemoteLauncher.real.test.ts
```

Set `BERRY_TEST_DSH_PREVIOUS_JS` to another installed DSH CLI entry to test a real version transition. By default the test replaces the launcher with one targeting the same installation.

`python3 -B src/dsh/__fixtures__/probe-dsh-handoff.py --node /absolute/path/to/node --dsh-js /absolute/path/to/dsh/lib/bin.js` additionally checks ACP capabilities, the writer lease, persistent history/permissions, and recovery from a locally killed test process. This probe targets the installed DSH 0.2.2-rc.5 contract; it is not a compatibility test for arbitrary cross-version migrations.
