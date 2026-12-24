---
description: "Attach long-running processes such as batch imports or overnight scripts to a Berry Bot session so the session list shows their progress after the agent goes idle."
---

# Session-attached jobs

Hub-persisted progress for work that **outlives the agent** — batch imports, `nohup` scripts, long drains — so the session list still shows something truthful while the chat is idle (`active: false`).

This is **not** in-agent thinking progress, todos, or `backgroundTaskCount`. Those die when the agent disconnects. Attached jobs live on the hub until you clear them.

Upstream: [tiann/hapi#1404](https://github.com/tiann/hapi/issues/1404).

## Relation to A2A (not work advertisements)

Berry Bot's Agent-to-Agent control plane ([discussion #1332](https://github.com/tiann/hapi/discussions/1332)) is a **different** object family. Do not merge them.

| | Session-attached jobs (#1404) | A2A `work_ad` (Layer 1) |
|--|------------------------------|-------------------------|
| Store | `session_jobs` | `events` / work-graph ledger |
| Surface | `SessionSummary.attachedJob` (list chrome) | Durable collaboration ledger |
| Question answered | "Is a long process still running on this session, and how far?" | "What is this session claiming about turn/project work for peers/overseer?" |
| Progress | Heartbeats + honest counts / indeterminate | Status vocabulary (`in_progress`, `done`, `failed`, `stale`, …) |
| Silence | UI amber after ~15m without heartbeat; status stays `running` until explicit exit | `expires_at` → `stale` / `unknown` — silence is **not** failure |
| Self-report | Optional counts/detail; `berry-bot job run` exit code is machine fact | Optional `AGENT_NOTIFY_SUMMARY` elevation (stays optional forever) |

Jobs enrich **Layer 0** session summaries (same layer as cite / inspect / ping). They are **not** Google A2A Tasks, and they are **not** a substitute for handoffs or work ads. Do not write job heartbeats into the A2A ledger. A privileged reader may *observe* `attachedJob` later; workers still must not poll the ledger as a work queue.

## When to attach

**Default is not to attach.** A job is worth the operator's list chrome only when a process must keep running after this agent goes idle *and* someone would reopen the chat to ask "how's it doing?". Short work — tests, builds, installs, typechecks, one-shot scripts — never belongs here, even when the command takes a while.

Attach a job **before** (or immediately when) you start process-shaped work that will keep running after the agent goes idle:

| Attach | Do not attach |
|--------|----------------|
| `nohup` / `setsid` / systemd oneshot that runs for hours–days | A tool call that finishes in this turn |
| Beets / rclone / compile / migrate / download batches | Normal coding edits and tests |
| External daemon you own for this session's goal | Claude/Codex Ctrl+B-style background tools |

If the operator would reopen the chat only to ask "how's it doing?", it belongs here.

## Which session id (contract)

Attached jobs bind to the **hub session row the operator sees** — the UUID in the web URL `/sessions/<id>`, the session list tile, and the chat transcript. That row is the only target for `PUT/PATCH/DELETE /api/sessions/:id/jobs/...` and the only place `attachedJob` appears in the UI.

| Surface | Session id source | Must match operator chat row |
|---------|-------------------|------------------------------|
| Shell `berry-bot job …` | First positional arg; docs use `"$BERRY_SESSION_ID"` | Yes |
| MCP `session_job` | Owning berry-bot CLI `client.sessionId` (stdio bridge is not a second id) | Yes |
| `BERRY_SESSION_ID` env | Exported by `exportBerrySessionEnv` when the session CLI bootstraps | Yes — **this chat**, not an internal worker row |

**Intended:** one hub row per operator chat. Runner resume/spawn passes `existingSessionId` so bootstrap, MCP bridge, and `BERRY_SESSION_ID` all equal the row the web UI opened.

**Known bug (remote Cursor runner):** shell `BERRY_SESSION_ID` can point at a runner worker row while the operator watches a different hub chat row. Jobs on the worker id update a session the operator is not viewing; MCP `session_job` on the chat row still works because the bridge is wired to the chat `client.sessionId`. Until fixed, pass the **chat URL uuid** explicitly to `berry-bot job` instead of trusting `$BERRY_SESSION_ID`. Hub merge/clear redirects (`jobsTransferredToSessionId`, `supersededBySessionId`) apply only when metadata links rows — not for unrelated live duplicates.

## Agent contract (specification)

Treat this like `ping_peer` / `inspect_peer`: it is first-class Berry Bot tooling, not a docs footnote.

### CLI supervisor (required for process-shaped work)

`berry-bot job run` registers the job, heartbeats on a timer while the child runs, then marks `completed`/`failed` from the **exit code**. An idle agent **cannot** heartbeat. Heartbeats do **not** advance `--done` / `--total` — those flags on `job run` are **initial meter state only**.

Prefer `"$BERRY_SESSION_ID"` only when it matches the operator chat URL uuid. Remote Cursor runner: pass `/sessions/<id>` explicitly (see "Which session id").

#### Progress mode

`--progress` is required on `run` / `set`, except when `run` directly wraps a numeric `sleep` command without progress flags. In that case the CLI infers a countdown from the duration. Other commands still require an explicit mode:

| Mode | Flags | List chrome |
|------|-------|-------------|
| `unknown` | no counts / no `--until` | `running · elapsed` + indeterminate stripes |
| `fraction` | `--remaining N --total M` **or** `--done N --total M` | determinate fill |
| `until` | `--until <ISO-8601\|epoch-ms\|duration>` | determinate countdown (`s`); `job run` heartbeats re-stamp `remaining` |

Relative deadlines accept positive integer durations with `s`, `m`, `h`, or `d` units, optionally prefixed by `+` (for example, `--until +5m`). Existing ISO timestamps and epochs remain supported.

For a direct `sleep N` (or GNU `sleep N M`), omit both `--progress` and `--until` to infer the countdown:

```bash
berry-bot job run "$BERRY_SESSION_ID" wait --label 'Wait five minutes' \
  --wake-on-terminal -- sleep 300
```

Inference applies only to direct positive integer sleep operands. Shell scripts, wrappers, `sleep infinity`, and other commands still require an explicit mode. Explicit progress flags are validated as supplied.

The web list draws the bar and its stripes. The native lists show the same job as
one text line (`label · remaining or percent · elapsed`, amber with
`no heartbeat` after ~15m) and a working presence badge. Android's line sits
under the row's title line and above its meta line, and carries the bar too, at
its right end: a 64×4 track filled to the fraction the job reports, or the web's
own drifting diagonal stripes when it reports none (the stripes hold still under
reduced motion). iOS puts the line in place of the project name and draws no
bar.

#### Alive-only / indeterminate (`--progress unknown`)

```bash
berry-bot job run "$BERRY_SESSION_ID" beets \
  --label 'beets import' \
  --progress unknown \
  --detail 'phase: …' \
  -- ./beets-import.sh
```

List shows `running · elapsed` plus a **subtle indeterminate** progress bar: a real track with soft diagonal stripes that drift slowly (HTML5 `<progress>` indeterminate vibe, quiet contrast). Means "still moving," claims **zero percent**. Use this when size is **genuinely unknown** — not for a wall-clock deadline (use `--progress until`).

#### Fraction / display bar (0→100%)

`--done` / `--total` (or `--remaining` + `--total`) only move the bar when something **keeps PATCHing** them for the whole run. **Forbidden** for a display meter:

```bash
# WRONG — looks like a progress bar; stays frozen at the launch stamp (often 0/N)
# under live heartbeats while the child actually works.
berry-bot job run "$BERRY_SESSION_ID" beets \
  --label 'beets import' --progress fraction --done 0 --total 1787 -- \
  ./beets-import.sh
```

**Required** for a moving fraction bar — pick one:

1. **Portable (upstream):** `berry-bot job run --progress unknown` while the child runs, plus a continuous updater (`berry-bot job update` / MCP `session_job` `update`, or your own JSONL→update feeder) from the first progress event through exit. Or `--progress fraction` **only if** that updater keeps `--done`/`--remaining` moving.
2. **Known deadline:** `--progress until --until <ISO>` (heartbeats re-stamp `remaining`; optional `--started-at <epoch-ms>` = window start on mid-window re-attach).
3. **Optional estate helper** (not part of Berry Bot itself): some operators ship `berry-bot-job-run-metered` locally to refuse fraction meters without a feeder. Do not assume it exists on PATH for every Berry Bot install.

```bash
# Portable fraction (updater required from t=0):
berry-bot job run "$BERRY_SESSION_ID" beets --label 'beets import' --progress unknown -- ./beets-import.sh &
# …and from t=0, something continuously: berry-bot job update … --done N --total 1787

# Countdown window with an explicit deadline:
berry-bot job run "$BERRY_SESSION_ID" dogfood-1424-48h \
  --label 'dogfood #1424 48h' --progress until --until 2026-11-09T21:20:14Z \
  --wake-on-terminal -- sleep 999999

# Mid-window re-attach — keep the original 48h denominator:
WINDOW_START_MS=$(( $(date -u -d '2026-11-07T21:20:14Z' +%s) * 1000 ))
berry-bot job run "$BERRY_SESSION_ID" dogfood-1424-48h \
  --label 'dogfood #1424 48h' --progress until --until 2026-11-09T21:20:14Z \
  --started-at "$WINDOW_START_MS" --wake-on-terminal -- sleep 999999
```

Non-JSONL children need an adapter (line regex → `job update`, dual writer, or fall back to alive-only). Do not invent a fake percent.

**Exit ≠ semantic failure:** `job run` stamps `failed` on nonzero exit even when the batch mostly succeeded (e.g. indexer `errors > 0` but run `completed`). Prefer the child exiting 0 when the *run* finished and putting item-error counts in `--detail` / logs; do not teach agents to ignore exit codes blindly.

#### Wardrobe failures (frozen / lying bars)

Do **not**:

- MCP `session_job` `set` or one-shot CLI `set` + background the real work (no heartbeat).
- `berry-bot job run --done 0 --total N -- cmd` with **no** continuous count writer (**frozen 0/N under a live heartbeat** — the common agent footgun).
- `berry-bot job run --progress unknown -- sleep 150747` (or any numeric `sleep N`) — that is a known-duration countdown; CLI refuses it under `unknown`. Use `--progress until --until …` (supports relative durations like `+5m` or `300s`, and running `berry-bot job run <session> <key> -- sleep N` automatically infers countdown progress).
- Wrap `berry-bot-restart-hub` / `berry-bot-use-worktree` / `berry-bot-use-driver` / `berry-bot-watch-activate-driver` inside `berry-bot job run`. The hub is down exactly when the terminal `completed`/`failed` PATCH must land → `ECONNREFUSED` → zombie `running` meter (CLI refuses these argv tokens). Run remat/work under the job; run the hub restart **after** the job exits (same shape as soup remat `#205`).
- Claim done / invite archive while a zombie `running` meter remains.

If the hub is briefly unreachable for other reasons after the child exits, `job run` keeps retrying the terminal PATCH for up to ~10 minutes (connection / 502–504). If it still cannot mark the meter, the supervisor exits **1** even when the child exited 0 — do not treat that as a silent success.

### Hygiene (list on resume / before done)

Agents must inventory their own jobs — do not wait for the operator to notice a sticky `running` meter before archive (delete returns 409 while a live job is reporting; a `running` row whose heartbeat stopped is cascaded).

1. Call `session_job` `action=list` (or `berry-bot job list <session>`) on **start/resume** and again **before claiming done / inviting archive**.
2. If a job is `running` but the process is dead (or you cannot prove it is alive): `clear` or `update` with `status: failed`. Prefer `clear` when progress is meaningless. **Never ask the operator to clean meters.**
3. Leave live jobs with fresh heartbeats alone; mention them if still running when you summarize.

Hub does **not** auto-clear silent jobs (quiet legitimate long runners must not be murdered). A structured `stale` flag on list is a follow-up; until then, agent judgment + the ~15m UI amber threshold apply.

### MCP (update / clear / list only)

Tool name: `session_job` (Claude: `mcp__berry__session_job`; Codex: `functions.berry__session_job`; OpenCode/ACP: `berry_session_job`).

**`action=set` is refused** over MCP. Start the meter with Shell + `berry-bot job run` (above). Then you may:

```json
{ "action": "update", "jobKey": "beets", "done": 1638, "total": 1787 }
{ "action": "update", "jobKey": "beets", "status": "completed" }
{ "action": "clear", "jobKey": "beets" }
{ "action": "list" }
```

### CLI manual path (self-heartbeating wrapper only)

Only when you own a wrapper that calls `update` at least every ~10 minutes (not an idle agent).
Mint one UUID per wrapper run and fence every PATCH so a key-reuse cannot steal progress:

```bash
RUN_ID="$(uuidgen)"   # or python -c 'import uuid; print(uuid.uuid4())'

berry-bot job set "$BERRY_SESSION_ID" beets \
  --label 'beets import' \
  --progress fraction \
  --run-id "$RUN_ID" \
  --remaining 150 --done 1637 --total 1787 --unit units \
  --detail 'album: Some Artist - Some Album'

berry-bot job update "$BERRY_SESSION_ID" beets \
  --expected-run-id "$RUN_ID" \
  --remaining 149 --done 1638 --detail '…'

berry-bot job update "$BERRY_SESSION_ID" beets \
  --expected-run-id "$RUN_ID" \
  --status completed
# or
berry-bot job clear "$BERRY_SESSION_ID" beets --expected-run-id "$RUN_ID"
```

Same auth as `berry-bot ping-peer` (`BERRY_API_URL` / `CLI_API_TOKEN` or `berry-bot auth login`).

## Wake owning session on terminal (opt-in, #1489)

By default jobs are **meter-only**: terminal `completed`/`failed` does not resume the agent. For DJ / beets-style batches where the idle owner must verify and start the next chunk, opt in:

```bash
berry-bot job run "$BERRY_SESSION_ID" beets \
  --label 'beets import' \
  --progress fraction \
  --wake-on-terminal \
  --wake-prompt 'If exit looked clean, start the next album batch.' \
  --remaining 150 --done 1637 --total 1787 --unit units \
  -- ./beets-import.sh
```

When the hub accepts terminal status (and the opt-in was set on that run):

1. Claims a one-shot wake for that `runId` (retries / duplicate terminal PATCH do not re-fire).
2. **If a turn is already running (`active && thinking`), drops the wake** — the agent is present and can read `job list`; injecting a message would interrupt it. The claim is settled so a later idle flip does not re-fire.
3. Otherwise resumes the owning session if inactive (same resume path as `ping-peer`).
4. Posts a message naming job key, status, last detail, plus optional `--wake-prompt`. It is tagged `sentFrom: 'berry-system'` and renders as a quiet status line, not as operator input.

This does **not** treat heartbeats as thinking. Default remains off: `--wake-on-terminal` is only for batches the operator asked to be woken for, never a default on every `job run`.

## Progress honesty (tiers)

| What you know | `--progress` + flags | What the list shows |
|---------------|----------------------|---------------------|
| Countable leftover | `fraction` + `--remaining N --total M` | `150 units left · 2d 4h` + fill |
| Countable fraction | `fraction` + `--done N --total M` | `91% · 1637/1787 units · 2d 4h` + fill |
| Known deadline | `until` + `--until <ISO\|epoch>` | countdown fill (`s`) |
| Stage only / unknown size | `unknown` + `--detail` + heartbeats | `running · 2d 4h` + indeterminate stripes |

**Determinate fill:** left→right width moves only when `total` is set **and** something keeps sending `--done`/`--total` or `--remaining`/`--total` (update/feeder), not when those flags appear only on `job run` launch. **Indeterminate stripes:** when there is no honest fraction (`total` missing), the same track slot shows soft diagonal stripes that drift slowly with **no** claimed percent — not spinner-only, not an empty track, and not a loud sliding chunk. `--remaining` alone (without `total`) updates the text label and keeps the striped bar; it is not a percent.

**Elapsed** is always derived from hub `startedAt` (wall clock). It is **not** an ETA and there is no time-remaining field - operators get "how long has this been going" plus whatever honest count/detail you report, without a fake completion estimate.

Rules:

- Prefer **remaining+total** (via continuous `update`) when the operator cares about "how much left" and you know the denominator.
- Prefer **done+total** (via continuous `update` / your feeder) when you want visible byte-style progress.
- Do **not** put `--done`/`--total` on bare `job run` and walk away — that freezes the launch stamp under live heartbeats.
- Do not send **remaining alone** expecting the bar to move — include `total` or use `done`/`total`.
- If you only know a stage name, put it in `--detail` and keep heartbeating — do **not** fake `total=100`.
- There is **no** `--percent` flag and **no** ETA / time-remaining field. Inventing either would train agents to lie.

## `startedAt` / elapsed (late attach)

Elapsed is honest wall clock from hub `startedAt`. Dogfood gotcha (music drain / beets):

| Call | `startedAt` behavior |
|------|----------------------|
| `PATCH` / `berry-bot job update` | **Rejected** if you send `startedAt` (`unrecognized_keys`). Progress/heartbeat only. |
| `PUT` / `berry-bot job set` without `--started-at` | Keeps the existing clock when the job already exists; first create stamps now. |
| `PUT` / `berry-bot job set --started-at <epoch-ms>` | Sets/corrects the clock (explicit body field). |
| `DELETE` then `PUT` with `startedAt` | Always works — including older hubs that ignored PUT corrections. |

**Prefer `update` for heartbeats** so you never wipe the clock. Only correct historical start when a late attach stamped attach-time instead of process start:

```bash
# epoch ms for when the drain actually started (example)
START_MS=1785304595000

berry-bot job clear "$BERRY_SESSION_ID" beets
berry-bot job set "$BERRY_SESSION_ID" beets \
  --label 'beets import' \
  --progress fraction \
  --started-at "$START_MS" \
  --remaining 0 --done 1787 --total 1787 --unit units \
  --status completed \
  --detail 'ALL_DONE'

# or, on hubs that honor explicit PUT startedAt without delete:
berry-bot job set "$BERRY_SESSION_ID" beets \
  --label 'beets import' \
  --progress fraction \
  --started-at "$START_MS" \
  --remaining 12 --done 1775 --total 1787 --unit units
```

Then keep using `berry-bot job update` for counts/detail/status.

## Heartbeat recipe

Wrap the long process so something calls `berry-bot job update` on a timer (or on each unit completed). Minimum viable indeterminate job:

```bash
RUN_ID="$(uuidgen)"
berry-bot job set "$BERRY_SESSION_ID" rsync-backup \
  --run-id "$RUN_ID" --label 'rsync backup' --progress unknown --detail 'phase: copy'
# in a loop / cron / companion script:
berry-bot job update "$BERRY_SESSION_ID" rsync-backup \
  --expected-run-id "$RUN_ID" --detail "phase: copy · $(date -u +%H:%M)Z"
```

When the process exits, mark completed/failed or clear. A stuck green/amber chip with a dead PID is worse than no chip.

## CLI / API reference

```bash
berry-bot job set <session> <job-key> --label <text> --progress unknown|fraction|until […] [--force]
berry-bot job update <session> <job-key> [--expected-run-id UUID] [progress flags] [--force]   # no startedAt
berry-bot job clear <session> <job-key> [--expected-run-id UUID] [--force]
berry-bot job list <session>
berry-bot job run <session> <job-key> --label <text> --progress unknown|fraction|until […] -- <cmd>…
berry-bot job --help
```

`berry-bot job clear` on a **live** meter (heartbeat inside 15 min) is refused by the hub — `409`
`attached_job_running` — and the CLI reports it as `attached_job_live` with **exit 7**, the hub's
own sentence and what to do (stop the job, or erase the record anyway). `--force` is the only
thing that adds `?confirm=live`: it drops the record while the process keeps running, unwatched,
and the job's terminal state / wake are lost with the row. `--expected-run-id` is the separate
fence against a key reused by a newer run (exit 6). Other exit codes: `2` bad arguments, `3` auth,
`4` no such job or session, `5` ambiguous session prefix, `1` other.

The same guard covers the **status write**, not just the erase: `berry-bot job update --status
completed|failed` (and `berry-bot job set --status …`) over a live meter is refused with the same `409
attached_job_running` / `attached_job_live` / exit 7, because a terminal status written by someone
who is not the run would fire `wake_on_terminal` into work that is still running and be written
over by the next heartbeat. What still passes: progress and heartbeat patches (no `--status`), a
`running` status, a **stale** row (the zombie cleanup path), and the job's own supervisor, which
names its generation (`expectedRunId` on `PATCH`, its own `runId` on `PUT`). `--force` on `update`
/ `set` writes it anyway (the supervisor keeps writing the same row and wins with its next
heartbeat).

Requires Berry Bot 0.34.5 or newer on both the hub and the CLI. Run `berry-bot --version` to check, and upgrade if `berry-bot job` is not recognized.

| Method | Path | Notes |
|--------|------|-------|
| `GET` | `/api/sessions/:id/jobs` | `{jobs, primary, primaryState, serverTime}` — see [Live or stale](#live-or-stale) |
| `PUT` | `/api/sessions/:id/jobs/:jobKey?confirm=live` | Upsert (`AttachedJobUpsert`; optional `startedAt`, `runId`). A **terminal** `status` over a live row is kept: 409 `attached_job_running` unless the body carries that row's own `runId` or the request adds `?confirm=live` |
| `PATCH` | `/api/sessions/:id/jobs/:jobKey?confirm=live` | Progress/heartbeat (`AttachedJobPatch`; **no** `startedAt`; optional `expectedRunId`). A **terminal** `status` over a live row is kept the same way — naming the current `expectedRunId` is the supervisor's own write and passes |
| `POST` | `/api/sessions/:id/jobs/:jobKey/clear-stale` | Remove one stale record. Body is the row as shown: `{startedAt, heartbeatAt, runId?}`. 409 `job_changed` when the row moved, is not `running`, or is still live |
| `DELETE` | `/api/sessions/:id/jobs/:jobKey?expectedRunId=` | Clear (optional fence; 409 on run mismatch). A row whose heartbeat is still inside `ATTACHED_JOB_STALE_MS` (15 min) is kept: 409 `attached_job_running` with the row, unless you add `?confirm=live`. A zombie row (heartbeat stopped, status still `running`) is removed |

### Live or stale

`status: 'running'` is a *stored* fact, not proof that anything is still reporting. The supervisor
(`berry-bot job run`, a cron companion, an operator script) heartbeats with `PATCH`; when the process
dies, sleeps or its container restarts, the row keeps saying `running` for ever. So the hub asks two
questions, and so must a client:

| Question | Answer |
|----------|--------|
| Is this session busy? | `primaryState === 'live'` (or `isAttachedJobLive(job, now)` from `@berry/protocol`) — a `running` row whose heartbeat is inside `ATTACHED_JOB_STALE_MS` (15 min) |
| Is there a record to clear? | `primaryState === 'stale'` — a `running` row whose heartbeat stopped. Remove it with `POST …/clear-stale`, naming the exact `startedAt`/`heartbeatAt`/`runId` you were shown |

`GET /api/sessions/:id/jobs` answers `{jobs, primary, primaryState, serverTime}`:

- `jobs` — every row, terminal ones included.
- `primary` — **display only**: the earliest-started `running` row (a live row wins over a zombie
  when the session has both). It is the same projection the session row renders, and it is kept
  byte-for-byte for older clients. Do not read `primary.status` as "busy".
- `primaryState` — `'live'` | `'stale'` | `'none'`. This is the criterion, and it is additive: a
  client that only knows `jobs`/`primary` is unaffected. The boundary is exact: a heartbeat exactly
  `ATTACHED_JOB_STALE_MS` old is still `live` (`isAttachedJobStale` compares with `>`), one
  millisecond more is `stale` — and the `serverTime` in the same body is the instant that verdict was
  measured on, so the two can never disagree.
- `serverTime` — the hub's epoch milliseconds at answer time (the field `GET /api/sessions` already
  sends). **Age a heartbeat against this clock, not the device's**: `primaryState` is a verdict about
  `serverTime - primary.heartbeatAt`, and a client whose own clock is minutes off would otherwise
  reach a different verdict from the same row — and disagree with the hub about whether the meter is
  work or a leftover. Absent only on hubs that predate it; fall back to the device clock there.

  This route answers **no validator** on purpose: a `304` would drop `primaryState`, and that word is
  the only erasure criterion `clear-stale` has, so the body is always there. It therefore carries
  `Cache-Control: no-store` (with no validator, nothing else stops a cache from storing a verdict
  about an instant that has passed) and **no `X-Berry-Server-Time` header** — the header exists to
  carry the clock a `304` has no body for, and this read cannot answer one. `serverTime` in the body
  is the only place the instant appears.

#### A verdict is a claim: no clock, no verdict

`live` / `stale` / `none` are statements about *the hub's* work, and only the hub's clock can make
them. A device that holds **no sample** of that clock — a cold start, where the cached rows survive
on disk and the clock sample lives in memory — must not make one: it answers `nil` / `null`, which is
neither `live`, nor `stale`, nor `none` (`none` would say "Stopped", the same lie pointing the other
way). The row keeps the progress it was stored with and says nothing about now until the first answer
that carries a clock (`serverTime`, or the header on a list read).

The rule is written once, in the `noSample` section of `shared/src/sessionJobs.fixtures.json`, and
every port reads it: `attachedJobClaim` (`@berry/protocol`), iOS `SessionSummary.jobClaim(now:)`,
Android `SessionSummary.jobClaim(nowMs:)`. A surface that renders an *age* ("5 minutes ago") keeps
the device-clock fallback — a duration off by the skew is a lesser evil than a blank, and nothing
acts on it; the claim does not.

The same question, asked by the write routes:

- `DELETE /api/sessions/:id` — while a **live** job holds the session: `409 {code:
  'attached_job_running', job, error}`. A zombie row does not hold it: the delete cascades the
  record. (The CLI reports the same refusal as `attached_job_live`, and the audit notes use that
  name; the wire code is and stays `attached_job_running` — Android and web match on it, so it is
  not renamed.)
- `DELETE /api/sessions/:id/jobs/:jobKey` — same 409 for a live row (`?confirm=live` to erase it
  anyway), plain `{ok: true}` for a zombie row.
- `PATCH`/`PUT` `/api/sessions/:id/jobs/:jobKey` — the same 409 for a *status* write onto a live
  row (`completed`/`failed`; a heartbeat or progress patch is never refused). Naming the row's own
  generation (`expectedRunId` on `PATCH`, the same `runId` on `PUT`) is what a supervisor does, and
  it passes; `?confirm=live` is the operator's way through. `409 run_mismatch` is the *other* 409:
  the key was reused and the generation moved — not a live refusal.

These refusals carry no `canClearStale`. The row they name is live by the read that produced them
(the primary selection keeps a reporting row over a stopped one), so a "you may clear that record"
flag there could only ever be `false` — a client branch that read `true` as "clear it and retry"
could never run, and the dialogs' second prompts were dead code. Whether the session has a leftover
at all is `primaryState` above, answered from the whole projection; making a delete route answer it
would cost a second store read on every refusal. A pre-audit hub still sends the field for a zombie
that held it; clients read the refusal and ignore it.

`POST …/clear-stale` is the only route that removes a stale record, and only while the row still
matches what the operator confirmed (`409 job_changed`).

### The verdict on a list row

A session **list** answers the same question without a call per session — if it asks for it. With
`?jobStates=true`, every row of `GET /api/sessions` (and of the `/api/bootstrap` seed, which
carries the same rows) gets two keys beside `attachedJob`:

| Key | Meaning |
|-----|---------|
| `attachedJobState` | `'live'` · `'stale'` · `'none'` — the word `primaryState` above uses, about **that row's own** `attachedJob` |
| `attachedJobLiveUntil` | hub-clock epoch ms after which `live` stops being true; `null` unless `live` |

Same rules as above, one level up:

- Age it against the `serverTime` in the same response, never the device clock. A `live` row holds
  until that clock passes `attachedJobLiveUntil`, and then the row *is* `stale` — no refetch, and no
  local recomputation of the 15-minute window (a device a few minutes off used to age a live meter
  into a zombie).
- `stale` and `none` never come back on their own. A supervisor that returns writes its row, and the
  patch that replaces `attachedJob` replaces this verdict with it — a held verdict describes the
  projection it arrived with, so drop it when that projection is replaced.
- A row that carries no verdict (a hub older than the switch, an offline cache from one, a row whose
  job was just replaced by an SSE patch) is answered by `attachedJobPrimaryState` /
  `isAttachedJobLive` from `@berry/protocol` — the predicate the hub itself used. A second *caller*,
  never a second opinion.

`GET /api/sessions/content-search` is the one list-shaped answer that does **not** take the switch:
the hub gated the same two keys there until 2026-12-12 and no client ever asked (web's content-search
calls carry `query`/`limit`/`sessionIds` only, iOS has no content search, Android asks `/jobs`), so
the branch and the `serverTime` that went with it were deleted. A search-result row is a
`SessionSummary` like any other — answer it with the predicate, as above.

The switch is an opt-in for one reason: a request that does not send `jobStates=true` gets
byte-for-byte the answer it got before this field existed. The field cannot ride inside
`attachedJob` (the web allow-lists that object's keys, and one unknown key makes the whole
projection `null` — the meter then stops updating, silently; the native decoders would drop a key
they do not know, so the verdict would not arrive there either) and cannot ride at the top level of
a `session-updated` patch (every client's patch schema is closed, and a rejected patch makes the
client refetch the table instead of applying one field). See
[the client contract → List job verdict](../api/client-contract/rest.md#list-job-verdict) for the
full rules, the acceptance checks that hold the hub to them, and the conditions under which the
switch is deleted.

The primary running job is also enriched onto `GET /api/sessions` as `attachedJob` (with the
verdict beside it when the request asked for it) and pushed on `session-updated` SSE patches. That
projection carries `latestRunningHeartbeatAt` (the newest heartbeat across the session's running
jobs), so a session with one reporting job reads as live even when the projected row is an old one.

## Sidebar pin (Settings → Display)

Attached jobs ship with a **tri-state** "Pin in-progress sessions" control (not a yes/no):

| Mode | Floats to In progress |
|------|------------------------|
| Off | Nothing |
| Long-running jobs (default) | Unarchived sessions with a running attached job (even when the agent is idle) |
| Working & pending | Jobs **plus** thinking / pending / in-agent background tasks (storage key `all`). Quiet connected stays in project folders. |

Unset preference defaults to **Long-running jobs** — that is the product stand for this capability. Legacy `true` maps to Working & pending; legacy `false` maps to Off.

## Related

- [Supported Agents](./agents.md) — flavors and resume
- [How it Works](./how-it-works.md) — CLI ↔ hub ↔ web
- CLI: `berry-bot job --help`, `cli/README.md`
- A2A control plane: [discussion #1332](https://github.com/tiann/hapi/discussions/1332) (Layer 1 work ads / handoffs — separate from this feature)
