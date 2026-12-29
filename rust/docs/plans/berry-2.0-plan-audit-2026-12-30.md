# Berry 2.0 架构计划审计报告（2026-12-30）

> 来源：workflow 只读审计（4 域深读 + 逐域对抗校验 + 综合 + completeness critic），原始报告在 `/tmp/berry-2.0-plan-review/`。
> 审计对象：`Berry-2.0架构计划-2026-12-29.md`（W0–W7 缺口清单）、`Berry-2.0-Rust-架构重做方案-2026-12-29.md`（内核重做 Wave 0–6）、`Berry-2.0-统一总账-Master-Backlog-2026-12-30.md` 及配套宪法/避坑/开发文档，对照仓库 `rust-rewrite` 代码与 git 历史。
> 快照：审计起点 `a788cf79`，对抗校验 `4a04f143`，综合 `ac6b8198`，critic 截止 `0864e23a`（2026-12-30 04:55 +0800）。之后 `2feb1188`/`c72886cd` 等已修正部分状态；仓库持续移动，以最新 HEAD 与 Master Backlog 为准。
> 纪律：只读审计；未跑构建/测试/生产查询。P0/P1 为高置信静态代码证据；生产状态声明（Telegram、hub-sla 安装、runner 构建）待收据核实。
> 关键结论：去重后 **36 项遗漏/缺陷（2 P0、14 P1、18 P2、2 P3）**，原始 72 条（51 confirmed / 21 adjusted / 0 refuted）。**P0 两项**：S-01 Hub MCP 网关 fail-open；S-02 Agent 工具审批/外泄模型与代码脱节。**执行前先按「5. Concrete Edits」修订三份计划与 Master Backlog。**

---

# Berry 2.0 Planning Set — Cross-Domain Synthesis Review

**Scope reviewed (read-only):** the three core plans — `Berry-2.0架构计划-2026-12-29.md` (gap checklist W0–W7 / D1–D13 / ID map), `Berry-2.0-Rust-架构重做方案-2026-12-29.md` (Rust kernel redesign Wave 0–6 / A1–A6), `Berry-2.0-统一总账-Master-Backlog-2026-12-30.md` (Track 0–4, claims to be single source of truth) — plus canonical repo copies under `rust/docs/plans/`, companion reviews/records (`Berry-近两日提交复盘与避坑`, `Berry-对话不稳全面复盘`, `Berry-Rust切流记录-2026-12-27`, `未完成事项聚合输入-2026-12-28`), and canonical docs (`architecture-constitution.md`, `pitfalls.md`, `development.md`, `architecture.md`, `protocol-v1.md`, `AGENTS.md`, `rust/README.md`, `docs/README.md`, `rust/deploy/README.md`), compared against code and git history.

**Repository:** `/Users/murongcheng/code/berry-bot`, branch `rust-rewrite`.

**Commit anchors (HEAD moved three times during this review):**

| Stage | Commit | Time (2026-12-30, +0800) | Notes |
|---|---|---|---|
| Audit start (all four domain reports) | `a788cf79` | ~04:00–04:13 | Findings cite this unless noted |
| Adversarial verification | `4a04f143` | 04:14:17 | All code-state findings re-checked; persisted |
| Verification tail (blindspots / later checks) | `75b819aa` | 04:36 | Adds hub MCP `notify`, extracts `fork_http.rs`, `syncFromSnapshotLight` source, Codex picker rows; fixes none of the findings |
| **Synthesis re-anchor (current HEAD)** | **`ac6b8198`** | **04:38:01** | **Lands `berry-testkit`, full `fold_delta` event coverage, 4-end golden-trace parity tests, `tool_semantics` single source, checkpoint MySQL test, client turn-end tool close; updates master backlog + architecture.md/constitution** |

**Synthesis spot-checks at `ac6b8198`** re-confirmed every "still open" claim in the ranked list below (details per finding). Worktree clean except the pre-existing untracked `deploy __pycache__`. Local KB copies: the master backlog was re-synced on disk at 04:40 and is byte-identical to `rust/docs/plans/berry-2.0-master-backlog.md`; the gap plan and redesign local copies are byte-identical to their repo copies (repo copies last changed at `2da70774`, 00:36).

**Evidence discipline.** Findings are from static inspection of committed code, migrations, scripts, docs and local ops records. No builds, tests, cargo commands, or production/runtime checks were executed in this review (hard rule). Claims about production state (Telegram configured, deployed runner build labels, `hub-sla.py` installed, 12-28 restore drill) are either from local written records or explicitly unverifiable from the repo and marked as such.

---

## 1. Executive Summary

**Deliverable verdict: the plan set is directionally sound and unusually detailed, but it is NOT coherent or complete enough to execute in its current form as a "single source of truth." Status drift is the dominant defect.** The merged set is **36 findings: 2 P0, 14 P1, 18 P2, 2 P3** (deduped from 72 raw findings across the four domains; raw verdicts: 51 confirmed, 21 adjusted, 0 refuted).

### The five things that matter most

1. **Two P0 security holes are live or latent and are contradicted by "landed" status claims.**
   - `POST /api/v1/mcp` trusts caller-supplied `x-berry-session-kind`, `x-berry-approval-granted`, and `x-berry-session-id` headers; `require_client` admits bot-tools tokens; session lookups for `change_title`/`goal`/`session_job` are unscoped (`mcp_http.rs:85-95,106,172-193,357,476`; `http.rs:278-283`; `auth.rs:221-230,310-312`). Tests certify the flaw with an admin token (`tests/mcp_gateway.rs`).
   - The agent-visible tool approval model is still per-adapter auto-allow lists (`session_tools.rs:102-111`, `codex.rs:4591-4629`, `acp.rs:1494-1520`), `spawn_peer` has no hub approval/quota (`peer_tools.rs:254-317`), `display_image` reads any absolute path (`mcp_bridge.rs:275-308`), notifications send raw permission/question fields (`notify.rs:370-458`), and there is **no prompt-injection/exfiltration threat model** anywhere in the plan set. The registry (`berry-mcp/registry.rs:267-328,451-461`) says the opposite.
   - Both are claimed "landed" at Master Backlog lines 44 and 58.

2. **The Master Backlog's completion claims are not trustworthy.** It states T0-5 is "全部落地并上线" (line 31), T1-1/T1-2 "已全部落地" (lines 41-42), T1-4 "核心已落地" (44), and Waves 1–6 "已落地并上线" (55-60), while code shows major promises are scaffolding or unimplemented: production reducers do not call `berry-domain::fold_delta`; `SessionCheckpoint` holds only turn+content_revision and no projection rebuild reads it; there is no outbox table; direct user prompts never enter the event log; drain is not the default; the runner stall watcher is on by default (double notices); the wasm pkg has not been rebuilt since `9686a92a` and is 4.80 MB raw / 0.95 MB gzip vs the D10 target of ≤3.5 MB / 600 KB; only 7 of 14–17 Hub tools are dispatched (8 after 75b819aa); `hub-sla.py` is a 93-line partially vacuous script. Exit gates were replaced by status prose, "上线" has no deploy receipt, and the baseline line (`2da70774`) is 17 commits behind `ac6b8198`.

3. **The finalised decisions (D1–D13, A1–A6) mostly have no owner, no tracking row and no evidence — and several are unimplemented or contradicted by code.** D3 (deploy window + drain default + `--window-override` + `--prod-smoke`), D4, D5, D6 (Codex default still `gpt-5.5`), D8 (unread fallback still returns a seq gap), D10 (size budget), D11 (migration reconcile) are examples. D1 names Telegram as the main alert channel while the written 12-28 owner decision says "Telegram：不接". Master Backlog mentions only D1, D7, D12; D2–D6, D8–D11, D13, A1–A6 have zero hits.

4. **The plan set is not self-consistent.** The gap plan (`:5` vs `:48`) carries two different HEAD anchors (`c2666813` vs `5aea96e7`); the three plans disagree on merge range (`W6-1..6` vs `W6-1..9`), on `session_waiting` (P1 in redesign `:240`, killed in backlog `:86`), and on status (gap plan §2 open vs backlog "landed"); W5-2/W5-3/W6-7..10/W7/W5-4's 18 details and the entire dialogue-stability ID set are orphaned. Local KB copies are byte-identical duplicates with 4/8/6 broken relative links (architecture plan / redesign / master backlog) while `check-architecture.sh` only validates repo docs.

5. **What genuinely landed should be credited — the plan would be easier to fix if its honest parts were the model.** Constitution + L1/A1–A5 gates; backfill/ledger scripts; `PromptDedup`; `POST /api/v1/mcp` skeleton; `?light=1` handler; `0035_session_checkpoints`; drain mode (as an option); `hub-sla.py` skeleton and DR runbook; retention/`logout-all`; and the newest commit `ac6b8198` adds `berry-testkit` (FakeClock/FaultControl/26-event golden trace), full `fold_delta` event-class coverage, golden-trace parity tests across domain/store/client-core/wasm, `tool_semantics` single source, a MySQL checkpoint test, and an honest "仍未做" section in the Master Backlog (lines 92–109).

### What `ac6b8198` (04:38) changed after verification — and what it did not

**Changed (credit):** `rust/crates/berry-testkit` now exists (dev-only, A5 guard); `fold_delta` covers tool output/diff/cancelled, workflow/goal/plan/background/error/notice/outbox events; `berry-protocol::tool_semantics` centralises `tool_reading`/`merge_tool_record`/`close_tool_record`; client-core closes open tools on `turn.ended`; golden-trace tests pin parity across four implementations; `checkpoint_test.rs` verifies incremental checkpoint replay and golden-summary convergence; master backlog gains an explicit "仍未做" section (adapters directory split, Web four-layer shadow state, `CommutativeTurnEndReading` wiring, §12.5 old-stack retirement, Track 3-B).

**Unchanged (verified at `ac6b8198`):** `fold_delta` still has **no production caller** (only `berry-testkit/src/trace.rs`); `SessionCheckpoint::apply` still drops all effects except turn/revision (`effects.rs:86-95`); `rebuild_session_state` still scans the full epoch (`session_state.rs:416-452`); no outbox table (migrations end at `0035`); no `0036` for `call_id` widening; `mcp_http.rs` authz untouched; wasm pkg still `9686a92a` at 4,802,972 B; master backlog lines 31/41-44/55-60 still claim landed/online; gap plan/redesign docs still frozen at their old anchors; `UsageRecord::merge_update` still zeroes tokens on cost-only updates (`records.rs:1030-1075`); `StateChange::ToolUpdated` still carries only `session_id/call_id/status` (`client-core/src/state.rs:2642-2647`).

### Is it executable?

**Not as written.** It is executable as a *backlog of intent* after three things: (a) fix/guard the two P0 security defects before any further "MCP completed" claim; (b) replace status prose with the original exit gates + owner + commit + verification command/result + deploy receipt, and move all open residuals into rows; (c) resolve the owner decisions in §6. The newest commit's "仍未做" section is the right pattern — it needs to be applied to the whole backlog, not just the last batch.

---

## 2. Ranked Merged Findings (deduped across four domains)

Legend: **[V]** = verified against committed code at `4a04f143` (and re-checked at `ac6b8198` where noted); **[V-75]** = re-checked at `75b819aa`; raw IDs in parentheses map to the per-domain reports (see Appendix A). No finding below was refuted by adversarial verification.

### P0 — Must fix before claiming completion

#### S-01 — Hub MCP gateway is fail-open: self-asserted identity/approval/session headers, unscoped session access, bot-tools token admitted, and most tools unimplemented
- **Raw:** backlog-1 (P0, confirmed); blindspots-2 (P1, confirmed); redo-5 (P1, adjusted).
- **Evidence [V]:** `mcp_http.rs:85-95` derives `SessionKind` from caller-supplied `x-berry-session-kind`; `:106` calls `require_client` (`http.rs:278-283`), which accepts admin/user tokens and **bot-tools** tokens because `auth.rs:221-230` refuses only `session-tools`; `auth.rs:310-312` (`is_bot_tools`) has zero callers. `mcp_http.rs:172-187` treats the literal request header `x-berry-approval-granted: 1/true` as approval for `Prompt`/`HubEnforcedPrompt` (the only approval check in hub+runner); `:189-193` takes the session id from `x-berry-session-id`. `change_title` (`:223-249`, `sessions.rs:338-352` — also legacy `set_session_title`, emits no `session.title.changed`), `goal` (`:334-356`), `session_job` (`:381-412`) call unscoped `get_session`/`list_session_tasks` with no namespace/ownership check. `tests/mcp_gateway.rs` uses a static admin token and self-set headers, never testing headers/session tokens. `mcp_http.rs:115-119` hardcodes `protocolVersion 2024-11-05`; no MCP session negotiation. At `a788cf79`/`4a04f143`, `tools/list` returns all Hub-site tools while `tools/call` implements 7 (`:456-461` catch-all → `-32601 tool_route_delegated`); `75b819aa` adds `notify` (`:357`), giving 8/14 Hub tools; agent path untouched.
- **Why it matters:** cross-namespace read/write and self-approval on a route intended to enforce permissions. Bot-home sessions (which resolve to `Caller::User{user_id:"session:<id>", scopes:"bot-tools"}`, `auth.rs:452-477`) can reach the gateway and forge kind/approval/session. No production caller exists (runner uses REST routes) so the exposure is latent until wired — but the plan claims it is the live unified tool surface.
- **Fix:** derive session/kind/namespace from a signed per-session capability token, never headers; persist approvals server-side in an approval record and verify; enforce `can_access_session`/namespace on every session lookup; make `change_title` go through the event-emitting service; restrict `bot-tools` to bot/peer/self routes or delete the scope; add negative tests (self-granted approval, forged kind, cross-namespace, bot-tools token, session-tools token) and MCP version/session negotiation or drop the streamable-HTTP claim.

#### S-02 — Agent tool approval and exfiltration model is contradicted on the paths agents actually use; no prompt-injection / redaction threat model
- **Raw:** blindspots-1 (P0, confirmed).
- **Evidence [V]:** `berry-mcp/registry.rs:267-328,451-461` declares `inspect_peer`/`ping_peer` = Prompt, `spawn_peer` = HubEnforcedPrompt, `display_image` = Prompt, `notify` = Auto. Live paths: `session_tools.rs:102-111` auto-allows `list_peers`, `inspect_peer`, `ping_peer`, `session_job`, `notify` (passed via `claude.rs:2922-2926`); `codex.rs:4591-4593,4599-4617,4624-4629` auto-approves `display_image` and ordinary peer/self tools, gating spawn only client-side; `acp.rs:1494-1520` injects the bridge with no spawn/display gate; `pi_extension.rs:95-107` gates only spawn. `peer_tools.rs:254-317` `spawn_peer` has no hub approval or quota. `mcp_bridge.rs:275-308` canonicalises and reads any absolute image path with no `sensitive_paths`/cwd check. `notify.rs:370-458` sends permission descriptions and question fields (truncated to 1000 chars, unredacted JSON) to webhook/Telegram/ServerChan. No prompt-injection/exfiltration/notification-redaction threat model exists in the repo plans or the seven local docs (grep). `75b819aa` adds a header-trusted, unredacted, `Auto` `notify` arm in the hub MCP gateway (`mcp_http.rs:357-392`).
- **Why it matters:** the plan's core claim (Hub-enforced approval + least privilege) is not what the runner executes; an injected tool result or prompt can exfiltrate via `notify`/`display_image`/peer tools and spawn peers without a Hub gate.
- **Fix:** generate runner/per-adapter tool policy from the single registry (delete per-adapter allowlists); implement hub-enforced async approval + quota for `spawn_peer` and any destructive route; gate ACP bridge injection; restrict peer inspect/ping to bot-home sessions; apply `sensitive_paths` + cwd root to `display_image` and stop auto-approving it; add a prompt-injection/exfil threat model, redaction on all outbound notifications, and adversarial tests.

### P1 — Major omission / contradiction / stale claim

#### S-03 — Master Backlog is not a truthful single source of truth: status prose replaced exit gates, "上线" has no receipt, baseline and "141 docs" claim are stale, no owner/capacity, decisions untracked
- **Raw:** backlog-3 (P1, confirmed); backlog-10 (P1, confirmed); backlog-15 (P2, adjusted); blindspots-15 (P2, adjusted); gap-7 (P1, confirmed); plus backlog-5 / gap-13 decision ledger split into S-13.
- **Evidence [V]:** `master-backlog:3-7` claims single truth over "141 docs" and baseline `2da70774` — counts are 技术调研 131 (+ recursive 643), 运维状态 15, rust/docs 12, docs 61 (219 at face value; 141 unreproducible, no file list), and `2da70774` was 14 commits behind `a788cf79` / 17 behind `ac6b8198` at synthesis. Compare `b876236e` and `redesign:272-277` exit gates with `master-backlog:55-60`: e.g. Wave 1 "same trace consistent in hub/store/client/wasm" became "已落地 (`d9853410`)"; Wave 2 "fault-injection + rollback window + million-seq rebuild" became "已落地并上线"; Wave 4 "4-flavor same schema/auth/params + fail-closed matrix" became "已落地并上线"; Wave 6 "budget/rollback-sim/ratchet" became "SLA & CI 已落地". T3-A real-Codex 0.180 E2E acceptance was downgraded at `60cee8a8` and the caveat removed at `d72d3eed` (now unit tests only). No deploy receipt exists; `Berry-Rust切流记录-2026-12-27.md` ends 12-29 23:21. `rust/docs/README.md:53-58` status vocabulary has no "已上线" and requires command/result for "已验证". Missing items with 0 hits: 对话不稳复盘 P1-1/P1-2/P1-3 + P2, MCP design `pi_dialog_bridge` (P0; code still `ctx.ui.confirm`, `pi_extension.rs:100`, `pi.rs:1203` notify-only), completeness-critique missed-1..8, 内核强化规划 `:175,180,187`, architecture-plan tools_timeline-2..19, 共享模型网关 Narwhal/SG/scoped runner token. No owner/capacity/dependency columns; D1–D13/A1–A6 untracked (backlog only mentions D1/D7/D12); `rust/docs/adr` has only 0001/0002 while README requires ADRs. `ac6b8198` adds the good "仍未做" section `:92-109` but does not retract the above.
- **Fix:** re-anchor baseline to actual HEAD; replace "141" with a reproducible list; restore original exit gates as a separate column and add `Status | Evidence (commit + command + result + deploy receipt) | Owner | Residual`; downgrade every "已落地并上线" lacking a receipt; add missing rows and a Decision Ledger; add owners/capacity and ADR links.

#### S-04 — Wave 1/2 architectural promises are unintegrated in production: one reducer, checkpoint rebuild, transactional outbox, and event-log-as-sole-truth all absent
- **Raw:** redo-1 (P1, confirmed); redo-2 (P1, confirmed); redo-3 (P1, confirmed); redo-4 (P1, confirmed); backlog-7 (P1, adjusted); blindspots-3 (P1, confirmed; partial mitigation at `ac6b8198`).
- **Evidence [V @ `ac6b8198`]:** (a) **One reducer:** `fold_delta` has no production caller outside tests (`rg fold_delta` hits only `berry-testkit/src/trace.rs`); `store/projection.rs`, `client-core/state.rs`, `runner/turn_notices.rs` keep separate reducers; `fold_delta` emits raw clones (`UpsertTool(tool.clone())`) rather than merged records; `SessionCheckpoint::apply` consumes only `UpdateTurnLifecycle` and `AdvanceContentRevision` (`effects.rs:86-95`) and drops tool/subagent/workflow/goal/plan/background/usage/outbox effects. Credit: `ac6b8198` adds full event-class coverage, `tool_semantics.rs`, golden-trace parity tests on a 26-event fixture, and client turn-end tool close. (b) **Checkpoint:** `SessionCheckpoint` fields are only `session_id/epoch/through_seq/content_revision/turn/updated_at_ms` (`effects.rs:47-54`); `checkpoints.rs:69-100` advances only the checkpoint; `rebuild_session_state` (`session_state.rs:416-452`) still scans all current-epoch events from seq 0 and has no production caller; `ws_runner.rs:1290-1304` spawns `rebuild_session_checkpoint` per `TurnEnded` with no single-flight/CAS (upsert at `checkpoints.rs:13-29` has no monotonic guard). `ac6b8198`'s `checkpoint_test.rs` tests incremental checkpoint replay + golden-summary equality, not a projection rebuild from checkpoint. (c) **Outbox:** no outbox table in migrations 0001–0035; `OutboxIntent` (`effects.rs:22-27,130-149`) has no consumer; `ws_runner.rs:1237-1256` does `project_event` + `notify_event_detached` (`notify.rs:974-1007` in-memory `BoundedSeen` + worker), `push::event_arrived` (`push.rs:765-777` `tokio::spawn`), `bots::event_arrived` (`bots.rs:1113-1173`) after append commit. (d) **Event log not sole truth:** immediate prompt path projects user message via `insert_message_next_seq` with no hub event (`http.rs:3414-3453`; doc `:3221-3233` says no new event; `queue.rs:3-6` same); only queued prompts emit `prompt.queued` with text (`queue.rs:200-210`); `turn.started` has no text (`event.rs:185-195`); assistant `MessageSettled` projection runs post-commit with warn-only errors (`ws_runner.rs:1349-1383`).
- **Fix:** route store/client/runner reducers through `berry-domain` (or explicitly re-scope to a golden-parity contract and delete the "single kernel" claims); store a complete materialised checkpoint baseline and start `rebuild_session_state` from it with monotonic single-flight advance + tests (100k/1M-seq); build an outbox table + same-tx insert + idempotent worker with status/backoff, or downgrade §5/§6.2; emit user prompt as an event fact in the same tx and move assistant message projection into the append tx or a repair reconciler.

#### S-05 — D3/D4 upgrade safety is unimplemented and contradicts the "drain default" claim; default resume cancels and re-dispatches prompts; auto-upgrade still waits for whole-machine idle
- **Raw:** gap-2 (P1, confirmed); blindspots-8 (P1, confirmed).
- **Evidence [V]:** `hub-swap.sh` (324 lines) has no time-window/override logic (only ledger `:38-42`); `architecture.md:238` says window is doc-only; plan `:236,:252` still say "owner 决策后 / owner 定" while D3/D4 (`:285-286`) are final. `deploy-runner.sh:20,35` and `publish-runner-build.sh:15-20` default `UPGRADE_MODE=resume` (publish help omits drain); `runner_builds.rs:540-543,563` defaults omitted mode to `resume`, cancels active turns and stores `runner_resumes` (`:596-655`) re-dispatched on hello (`:789-858`) with no side-effect idempotency. `mode=drain` sets `draining_machines` (`:658-668`) and excludes dispatch (`queue.rs:881-888`, `http.rs:3338-3348`), but auto-upgrade `bring_runners_to_builds` (`:896-1008`, send at `:993`) never sets draining and `runner.upgrade` has no mode field (`protocol.rs:2131-2147`; `ws.rs:1417-1464` waits `is_idle`). Drain has no timeout/alert/clear; only a new hello clears it (`ws_runner.rs:809-819`). `deploy-hub.sh:46-66` has no `--prod-smoke` (script exists but nothing calls it; referenced only in docs). Master backlog `:57` claims "drain-then-upgrade 全链上线实测（cancelledTurns=0）".
- **Fix:** either implement D3/D4 literally (window guard + `--window-override` + drain default in publish/deploy/API + auto-upgrade sets draining + `--prod-smoke`) or amend the decisions; add drain timeout/alert; require explicit choice or idempotent cut for resume; add idle/drain/resume/stuck-drain tests; remove owner-pending text.

#### S-06 — D7 stall authority not delivered: hub uses `session.last_event_at` (any event resets it), no phase, no hub alert; runner watcher is ON by default, producing double notices
- **Raw:** gap-1 (P1, confirmed); redo-15 (P2, adjusted).
- **Evidence [V @ `ac6b8198`]:** `turn_notices.rs:59,159` reads `session.last_event_at`; `store/events.rs:416-434` sets `last_event_at=now` for every appended event (thinking/usage/background); `ActiveTurn` (`state.rs:117-144`) has no `last_visible_progress`; no `phase` in runner `ws.rs`; `alerts.rs:124-132` evaluates only 5 checks (no stalled-turn alert); `turn_notices.rs:191` uses `append_hub_event` (`queue.rs:2214-2221`) which does no notify/push; `runner config.rs:555` `DEFAULT_TURN_STALL_MS=0`; but `TurnRunner::new` (`turn.rs:284`) sets `turn_stall: Some(STALL_FIRST=180s)` and `ws.rs:2127-2132` only calls `with_turn_stall` when `turn_stall_ms>0` — never disables the constructor default. So the config comment "default off to prevent dual notices" is false: runner emits at ~3 min and hub (default 6 min, `config.rs:60,532-534`) ~5 min later; the dialog-stability R6/F1 incident (9,534 thinking events over 2h46m, 68 min without notice) still would not be explained by a hub alert. `runner.env.example:45` still suggests 600000. `TurnLifecycle.last_visible_progress_ms` (`turn.rs:80-90`) only reaches write-only checkpoints and counts thinking/background as progress. Master backlog Wave 3 `:57` claims D7 landed.
- **Fix:** implement D7 literally (per-turn visible-progress clock updated only on visible events, pause on permission/question, hub alert via alerts loop with `Sinks::NoServerChan` + web push), disable/remove runner watcher default, add a thinking-only regression fixture, fix env example; or amend D7 and record why.

#### S-07 — W0-ops "全部落地并上线" is false: agent notify still hits ServerChan via `Sinks::All`, owner-6/13 missing, D12 grace is 2 min not 60 s, and D1 Telegram claim contradicts the recorded owner decision
- **Raw:** gap-3 (P1, confirmed); backlog-9 (P1, confirmed).
- **Evidence [V]:** `session_tools.rs:126` `send_notify` uses `Sinks::All` (reached by `bot_tools.rs:248,327`), while D1 (`architecture-plan:283`) and owner-5 (`:103`) require `NoServerChan` default; no setting toggles it. No hub stall alert (owner-6). `ws_runner.rs:244` hardcodes 45 s `silence_limit` (owner-13; no env/test). `alerts.rs:30` `RUNNER_OFFLINE_MS=120000` and `main.rs:57-60` comment say 2-minute grace vs D12 (`:294`) 60 s. `master-backlog:31` T0-5 claims production `/etc/berry/hub.env` has Telegram connected and `notify/status telegram.configured=true`; `Berry-Rust切流记录-2026-12-27.md:1875` records the 12-28 23:50 owner decision "Telegram：不接 … 不配 BERRY_TELEGRAM_BOT_TOKEN/CHAT_ID"; `未完成事项聚合输入-2026-12-28.md:62` same; `architecture.md:273-274` lists env unset; cutover record has no 12-30 Telegram entry; `D1` still names Telegram Bot as main alert channel.
- **Fix:** switch agent notify to `Sinks::NoServerChan` with explicit opt-in; add hub stall alert; make silence_limit env-configurable + test; reconcile D12 text/code; downgrade T0-5 to "code landed, production channel unverified" and either record a real `GET /api/v1/notify/status` + cutover entry or withdraw it; record any change to the 12-28 decision.

#### S-08 — Wave 5/6 wasm artifact is stale and far over D10 budget; deploy-web does not rebuild it; no pkg/size gate; `?light=1` snapshot is opt-in, uncapped and unused by Web; core flags differ from plan
- **Raw:** backlog-8 (P1, confirmed); blindspots-4 (P1, confirmed); redo-11 (P2, confirmed); gap-17 (wasm part).
- **Evidence [V @ `ac6b8198`]:** `rust/crates/berry-client-wasm/pkg/berry_client_wasm_bg.wasm` = **4,802,972 B raw / ~951.7 KB gzip**, last changed by `9686a92a` (12-29 19:39), before `a788cf79`/`4a04f143`/`75b819aa`/`ac6b8198` changed `storage.rs`/`client.rs`; `git log 2da70774..HEAD -- .../pkg` is empty; D10 (`architecture-plan:292`) target ≤3.5 MB raw / ≤600 KB gzip; `BerryCoreWasm` still exported (`lib.rs:57`); `web/src/core-bridge/wasm.ts:126-138` imports committed pkg; `deploy-web.sh:62` runs only tsc+vite; `web/package.json:9` likewise; `rust-check.yml:63-64` only `cargo check wasm32` (no wasm-bindgen, pkg diff, or size gate); `core-bridge/README.md:63` says 2.38 MB and `vite.config.ts:330` ~3.3 MB (stale). Light snapshot: `http.rs:3973-4076` (at `4a04f143`; later moved to `fork_http.rs`) defaults to ≤200 events + full projection; only `?light=1` trims; no byte cap; Web `transport.ts:346-350,559-568` accepts `light` but no production caller passes `light:true`; `config.ts:80-85` implements `?core=rust|on|old|off` default `old`, not plan's `?core=next`/server switch. Master backlog `:59` says "核心已落地".
- **Fix:** rebuild pkg at tip and commit diff; add CI wasm-bindgen rebuild + `git diff --exit-code` + raw/gzip size assertion; make deploy-web rebuild or fail on stale pkg; re-baseline D10 honestly or shrink; decide light-snapshot default (migrate default with legacy opt-out + byte budget) or document opt-in; align core-flag docs.

#### S-09 — T1-1/T1-2 security-audit closure is overclaimed: L-03/L-09/L-12 and parts of L-01/M-05/M-08/M-09/M-10/M-11 unimplemented; cargo-audit is advisory-only
- **Raw:** backlog-2 (P1, adjusted).
- **Evidence [V]:** `master-backlog:41-42` claims all M-05/08/09/10/11/13 and L-01/03/07/09/11/12/14 landed. Code at `4a04f143`: query token still accepted (`ws_runner.rs:185`, `terminal.rs:226-240`, `ws_client.rs:55`, `http.rs:286-299`) = L-03; no search/usage/terminal/prompt per-budget limit (only global 600/min + auth limiter at `auth_http.rs:74,198`) = L-09 partial; `/health` still exposes version/protocol/api/dbOk/build (`http.rs:435-453`) = L-12; no change-password and `BERRY_HUB_TOKEN` still falls back to client+runner tokens (`config.rs:453-455`) = L-01 partial; L-11 only 64 KiB size (`http_guard.rs:218-238`); no terminal input/resize rate limit (`terminal.rs:571-613`); usage `from/to` optional (`http.rs:2104-2115`); no per-machine ingest limit; retention periodic sweep off when `DEFAULT_RETENTION_DAYS=0` (`config.rs:41`, `state.rs:656-664`) though manual prune falls back to 30 days (`maintenance.rs:79-97`); `cargo-audit` is `continue-on-error: true` (`rust-check.yml:74-80`). Verifier correction: login/register do have a dedicated limiter, so M-08 is partial not absent.
- **Fix:** mark T1-1/T1-2 partial with residual list + owner + acceptance; add tests for each closed item; make cargo-audit blocking or stop using CI green as acceptance.

#### S-10 — Session-tool token model: 7-day TTL, `bot-tools` is an unrestricted owner-scope token, Codex passes it in process argv, `?token=` query auth, `logout-all` does not revoke bot tokens
- **Raw:** blindspots-5 (P1, confirmed).
- **Evidence [V]:** `bots.rs:115-116` `TOOL_TOKEN_TTL_MS = 7 days`; `:143` mints `bot-tools` for bot homes; `:155-193` tool token; ordinary sessions get `session-tools` (`session_tools.rs:146-156`). `auth.rs:221-230` refuses only `session-tools`; `require_client` (`http.rs:278-283`) accepts `bot-tools` as `Caller::User`; `is_bot_tools` (`auth.rs:310-312`) has zero callers. Codex passes `BERRY_SESSION_TOKEN` in `-c mcp_servers.berry.env.<KEY>=<value>` args (`codex.rs:4632-4652`) passed to Command argv (`:4728-4739`) visible in `ps`; Claude/Pi use 0600 files. `?token=` query auth confirmed at `protocol-v1.md:19`, `core-bridge/README.md:68`, `http_guard.rs:113-125`; stock nginx access logs record it. `logout-all` (`auth_http.rs:31-45`; `store/auth.rs:316-327`) filters `subject_kind='user'`: with a bot/session token it revokes 0 rows; with a user token it never revokes session tool tokens (die only at 7-day expiry or re-mint). Redesign's fine-grained capability token (`redesign:236`) unimplemented; MCP design doc `:128` flagged bot-tools full-user scope as the biggest risk.
- **Fix:** per-session signed capability tokens (session id + namespace + kind + capability set + short TTL) enforced per route; restrict `bot-tools` to bot/peer/self routes; shorten/rotate/revoke on session drop and include in logout-all; stop passing tokens in argv (0600 per-turn config for Codex); avoid/scrub query tokens + log-redaction test.

#### S-11 — DR is single-host, unencrypted, offsite-less; runbook mismatches `backup.sh`; empty-host rebuild missing; only a crude 12-28 drill exists
- **Raw:** blindspots-6 (P1, adjusted).
- **Evidence [V]:** `nightly-backup.sh:2-3,13-14` writes only to `/root/berry-backups-nightly` (`--keep 7`, same host) with `--env-file /etc/berry/hub.env` (`alert.env` omitted, secrets plaintext inside 700 dir). `backup.sh:66,98-110,122-125` produces `mysql-<db>.sql.gz`, `blobs.tar.gz`, `env-hub.env`, `MANIFEST.txt`, `SHA256SUMS`. `DR-RUNBOOK.md:9-12,24-40` names `berry.sql.zst`/`blobs.tar.zst`, imports in step 3 with `-uberry -p${BERRY_DB_PASS:?}` before step 4 restores env, assumes MySQL/hub/systemd/nginx/TLS exist (no empty-host checklist). `restore-drill.sh` is not installed as a timer (`install-self-heal.sh:31-45` installs rescue/watch/nightly-backup/alert); no replication/binlog/PITR; no DR row/owner in master backlog. Verifier correction: a real restore drill of production nightly `berry-20261228-162726` PASSED 11 items in 55 s and is recorded in local cutover record §47 — covered MySQL+blobs+migrations+row counts+temp hub `/health`, not empty-host rebuild or runner reconnect; so RTO has partial evidence but RPO remains at-least-daily (or worse if nightly fails).
- **Fix:** offsite encrypted copy (or documented push), encrypt env bundle, include `alert.env`; rewrite runbook to actual filenames + empty-host checklist; schedule executable restore-drill with recorded timings; state RPO/RTO or add binlog shipping; add DR owner/row.

#### S-12 — W1 permission-rules P0 (deployment + remaining revocation/concurrency boundary) is missing from Master Backlog; T0-7 "done" unverified; rollback note absent; `D1` mis-cited; note `:114` stale
- **Raw:** backlog-4 (P1, confirmed); gap-11 (P3, adjusted).
- **Evidence [V]:** `architecture-plan:52,60` still say `c4170cda` W1 is "待随最新 Runner 构建推到生产两台机" and P0 "补齐 W1 剩余撤销/并发边界"; Master Backlog has no W1/permission_rules row (T0-1 only; T0-5 unrelated). `master-backlog:33` T0-7 claims company Mac switched to `20261230-berry-2.0-final` and home staged; the earlier gate "两台机器均为最新 sha" (`b876236e`) was dropped at `5c42d78b`; no repo/cutover record exists (`rg 20261230-berry-2.0-final` hits only the two backlog copies; cutover record ends 12-29 23:21). `permission_rules.rs:49` `RULES_VERSION=2`, `:388-399` ignores `version<2` files (pre-W1 wrote version 1), so binary rollback silently drops v2 rules — safe but user-visible; no rollback step in plan `:23,:235`. `BERRY_PERMISSION_RULES` only in plan `:113` (plan offered alternative "或默认仅精确规则", which `c4170cda` shipped, so kill-switch absence is weak evidence); `ws.rs:192` uses `with_state_dir(config.rules_dir())`, making plan `:114` stale; `D1` citation refers to alert channels, not permissions.
- **Fix:** add explicit W1 track row (both production Macs' runner build labels/sha + ledger evidence, revocation/concurrency boundary tests, rollback/backfill note for v2 rules); fix D1 citation and stale `:114`; clarify kill-switch vs exact-default decision.

#### S-13 — Orphaned work packages and finalised decisions with no task/owner (W5-2/W5-3/W6-7..10, W5-4's 18 details, W7, D2/D5/D6/D10/D11, owner-13, missed-1)
- **Raw:** gap-4 (P1, adjusted); gap-13 (P2, confirmed); backlog-5 (P1, adjusted, decision-ledger aspect).
- **Evidence [V]:** The three docs disagree on merge range: gap plan `:6` says W5-1/4/5 + W6-1..6 → Waves 1–5; `:64` says W6-1..9 → Waves 1/3/4/6; redesign `:267` says W6-1..6; backlog `:50` says W6-1..9. Zero hits in redesign+backlog: W5-2, W5-3, W6-7..10, owner-13, missed-1, tools_timeline, R-05/20/22/25/27, k2k3-9, FORK_MAX/check-env-docs; W5-4 appears once (`redesign:273` parenthetical) with none of `tools_timeline-2..19`'s details; W7 is only mentioned as "原 W7" absorbed (`redesign:277`) with no sub-items tasked. Verified open samples: `tool_images.rs:45,54-55,333` no `structured_output`; `claude.rs:2008,2050` raw `toolUseResult`; `facade.ts:1628-1690` no `agentId`; `0033:16` VARCHAR(191); `hub.env.example:40,67`; W6-10 gates; `W5-3` remainder. D2/D5/D6/D10/D11: D-refs exist only in gap plan; `D6` `catalog.rs:20,265-275` still defaults Codex to `gpt-5.5` with tests pinning it (`:389,:422`); D5 no `input_translation` in hub/protocol; D2 no isolated-runner/short-threshold alert drill (only DR/migration drills: `restore-drill.sh`, `rehearse-legacy-import.sh`); D10 no wasm size gate; D11 no startup/migration reconcile.
- **Fix:** create one Wave/Track row per orphan with owner/acceptance, or explicit drop disposition; reconcile the merge range; add decision ledger with status/commit/verification for D1–D13/A1–A6; schedule or downgrade D2/D5/D6/D10/D11.

#### S-14 — Wave 4/Wave 3 "landed" overstates tool surface and modularisation: three divergent registries, 8/14 Hub tools handled, scoped routes mostly nonexistent, runner not using gateway, Pi dialog bridge missing; adapters not split and kit is a re-export shim
- **Raw:** backlog-6 (P1, confirmed); redo-6 (P1, confirmed); redo-13 (P2, confirmed); backlog-12 (P2, confirmed); gap-15 (P2, adjusted).
- **Evidence [V @ `ac6b8198`]:** `berry-mcp/src/registry.rs:256-455` has 17 tools (14 Hub + 3 Local), no `ToolBackend` trait. `mcp_http.rs` handles 7 at `4a04f143` / 8 at `75b819aa` (`change_title`, `list_peers`, `inspect_peer`, `goal`, `list_machines`, `session_job`, `session_search`, now `notify` at `:357`); the remaining 6 return `-32601 tool_route_delegated` at `:476` (incl. `HubEnforcedPrompt` `spawn_peer`, `session_task`, `answer_peer`). Registry scoped routes mismatch real REST: notify `/api/v1/sessions/{self}/notify` vs real `/api/v1/session-tools/notify` (`session_tools.rs:43`, `bot_tools.rs:327`); peers `/sessions/{self}/peers*` vs `/api/v1/peer/sessions*` (`peer_tools.rs:24-29`, no answer route); `bot_item` path vs `bots.rs:85-109`; `machine_local_read` vs `machine_local.rs:43-70`; `list_machines`/`session_search` scoped strings wrong (`http.rs:172,117`). Runner has zero `/api/v1/mcp` calls; `mcp_bridge.rs` keeps its own tool list and only calls `berry_mcp::lookup_tool` for 3 annotations (`:117,134,145`). Schemas diverge: `spawn_peer` required `[directory,message]` (`bot_tools.rs:207-231`) vs `[message]` (`registry.rs`); `answer_peer` `approve/deny` vs `decision`; `ping_peer` fields. Pi dialog bridge (MCP design P0 `:81`) still `ctx.ui.confirm` (`pi_extension.rs:100`), `pi.rs:1203` notify-only, dropped from final Wave 4 row (was in `b876236e`). Modularisation: `kit/mod.rs` is 17 lines of re-exports; no `src/adapters/`; `AgentAdapter` at `adapter.rs:463`; monoliths `claude.rs` 3539, `codex.rs` 5348, `acp.rs` 6004, `pi.rs` 2000; `berry-importer` keeps separate transcript parsers (no `berry-runner` dep). `ac6b8198`'s "仍未做" admits adapter dirs; `a788cf79` commit message "full POST /api/v1/mcp tools" was itself an overclaim.
- **Fix:** pick one live registry (route runner bridge through the gateway with session tokens + 14 handlers, or declare `berry-mcp` catalog-only and generate runner lists from it); fix scoped routes; implement or defer each tool with row; port Pi dialog bridge; complete adapters directory split and shared frame decoders or change DoD; split Wave 4 into skeleton vs per-tool cutover.

#### S-15 — Migration hazards: `0033` is a one-way switch (old `session_state.tools` is neither read nor written); `0035` slot collision lost the `call_id` widening; no Expand/backfill/Verify/Contract or rollback test
- **Raw:** redo-10 (P2, adjusted); blindspots-11 (P2, confirmed); backlog-11 (P1, confirmed); gap-10 (P2, confirmed).
- **Evidence [V]:** `0033_session_tool_records.sql:10-12` says old `tools` column is left as-is and neither read nor written; one-time backfill `:24-40`; `session_state.rs:24-29` `STATE_COLUMNS` excludes tools; `:307-318` writes `session_tool_records`; `:373-410` reads tools from new table; `rebuild_session_state` has no startup caller. After a binary rollback the old binary reads stale `tools` and appends new events only to the old column; on re-upgrade `0033` is already in `_sqlx_migrations` (`store.rs:46-47`) so not re-run; rollback-window tool events stay missing until manual rebuild. D11 (`architecture-plan:293`) / tools_timeline-9 (`:203`) name reconcile as pending but it is unimplemented; redesign `:79,:203,:302` still promises blanket rollback-only-binary. Separately, plan `:202` assigns migration **0035** to widen/hash `session_tool_records.call_id` (accept 266-char ids); `0035_session_checkpoints.sql` (commit `86a2cbc9`) consumed that slot; migrations end at 0035 (next free `0036`); `0033:16` still `VARCHAR(191)` (PK `:20`); >191-char composite ids still drop events (pitfall 5.1 `pitfalls.md:87-89`); no spec for PK widening steps.
- **Fix:** implement Expand dual-write/startup reconcile both directions before Contract, add pre-0033 fixture + rollback→re-upgrade test, or explicitly mark 0033 one-way and document mandatory post-rollback reconcile; allocate explicit `0036` for `call_id` widening/hash with owner and >191-char boundary test; add migration-number reservation note; rewrite D11/redesign rollback promise.

#### S-16 — `UsageRecord::merge_update` wipes token counters on cost/model-only updates; `StateChange::ToolUpdated` still carries no record
- **Raw:** gap-5 (P1, confirmed).
- **Evidence [V @ `ac6b8198`]:** `records.rs:1030-1037` sets `provider_numbers=true` if any of input/output/cache/cost_usd/model_usage/cumulative is present; `:1059-1063` then unconditionally assigns `input_tokens`/`output_tokens`/`total_tokens` from incoming (zeros for a cost-only update), contradicting the doc comment `:1024-1029` promising non-erasure; `input/output` are `i64` (`:975-977`); `merge_update` is live at `store/projection.rs:759` and `client-core/state.rs:1370`; no cost-only/estimate/context tests. `client-core/src/state.rs:2212-2216,2642-2647` `StateChange::ToolUpdated` carries only `session_id/call_id/status`; `d9853410` only touched `ToolKind` serde(other)/`is_terminal`/`AwaitingApproval`; `ac6b8198` added close-tool emission but still no record/delta. Plan `:186,:188` requires presence-aware merge and record in ToolUpdated. Master backlog `:55` marks Wave 1 landed.
- **Fix:** presence-aware merge (only overwrite fields actually present; preserve counters on cost-only); add cost-only/estimate/context tests; carry record or delta in `StateChange::ToolUpdated`; do not mark Wave 1 landed until acceptance rows hold.

### P2 — Significant omissions / quality defects

#### S-17 — Protocol evolution claims unmet: partial `serde(other)`, whole-batch decode rejection, `schema_version` not persisted/pinned, no `source_seq` dedupe
- **Raw:** redo-9 (P2, confirmed); gap-9 (P2, confirmed).
- **Evidence [V]:** `serde(other)` exists only on `SourceKind` (`event.rs:65`), `BerryEventPayload` (`event.rs:649`), `ToolKind` (`records.rs:92`); missing on `Channel` (`event.rs:19-25`), `Origin` (`:40-43`), `ToolStatus` (`records.rs:98-108`), `GoalStatus` (`:391-399`). `ws_runner.rs:984-996` deserialises the whole `RunnerEventBatch` and rejects the batch on the first bad event. `session_events` has no `schema_version` column; `row_to_event` sets a constant (`events.rs:57`) and `validate` rejects `!=1` (`ws_runner.rs:87-97`). Dedup is `event_id` only (`events.rs:119-175`); `source_seq` is only non-unique indexed (`0001_init.sql:83,92`). `UsageRoundSummary{summary: Value}` / `UsageRateLimit{info: Value}` remain untyped (`event.rs:440-443`). Redesign A1/§3.1/G8 (`:287,:106-110,:72-73`) claim otherwise.
- **Fix:** add `serde(other)` to every growable wire enum; decode per event; persist `schema_version` and define upcasting (or rename field); add `source_seq` unique/dedupe or drop claim; type usage/rate-limit payloads.

#### S-18 — Client persistence and D8/D9 contradictions: localStorage-only whole-state, whole-array outbox last-writer-wins, silent quota errors, no IndexedDB/multi-tab; shadow-state files still live; D9 says stop writing outbox though it is read; D8 DB-error unread still returns seq gap
- **Raw:** redo-18 (P2, confirmed); blindspots-12 (P2, confirmed); gap-16 (P2, confirmed); gap-8 (P2, confirmed).
- **Evidence [V]:** `berry-client-wasm/src/storage.rs` is localStorage-only; `flush_pending` ignores `set_item`/`remove_item` errors (`:40-59`); `new` errors if localStorage unavailable (`:62-68`); `load_session` returns `None` (`:167-171`); `save_session` no-op (`:173-176`); `save_outbox` serialises whole `Vec` to one key (`:183-194`); `load_state`/`save_state` (`:151-165`) still serialise whole `ClientState` incl. sessions (`state.rs:146-154`); persisted-state methods (`client.rs:1569-1589`) called only from tests; `INDEXEDDB.md:1-6` says not implemented; no BroadcastChannel/navigator.locks (only `useSSE.ts:488` legacy leader gated on `!coreModeEnabled`); `sw.ts:92-104` caches wasm CacheFirst on first use only; `web/src/lib/sendOutbox.ts` live via `useSendMessage.ts:29,824`; `message-window-store.ts` (4624 lines) + `reducerTimeline.ts` (1234) remain; §12.5 omits `sendOutbox`, React Query, api client, facade. D9 (`architecture-plan:291`) says stop writing "无读路径的 session/outbox" copies and purge old prefixes; `storage.rs` only purges `session.*` and keeps outbox, and `client.rs:382` calls `load_outbox`, `:2267` `save_outbox` (a788cf79 commit message explicitly keeps outbox); no IndexedDB cursor-cache task in Wave 5 (`redesign:276`; only exit condition `:75,:298`). D8 (`:290`) says DB error keeps last/0 and never seq diff; `http.rs:723-747` logs "falling back to the revision gap" (`:742`) and returns `transcript_seq - last_read_seq`; success path classification is unified (`store/events.rs:75-79` → `event_class.rs:11-33`).
- **Fix:** implement IndexedDB (cursor validation, quota, leader, hydration) before removing session cache, or document deliberate localStorage strategy and amend D9 to "stop writing `session.*` only"; per-entry outbox with visible quota errors; multi-tab leader/coalesce; add cold-offline + multi-tab tests; retire shadow-state files or list them open; fix D8 error fallback to 0/last with test; adopt tools_timeline-10 into a tracked Wave.

#### S-19 — Handshake FSM is write-only: missing `ReconcilingTurns`, `HelloAcked` dead, actions discarded, no readers, cannot leave `Closed` on reconnect
- **Raw:** redo-8 (P2, confirmed).
- **Evidence [V]:** `handshake.rs:20-33` lacks `ReconcilingTurns`; `:73-130` `HelloReceived` matches only `Connecting` so `HelloAcked` is unreachable, and `Closed` is not handled so reconnect can never transition; `ws_runner.rs:324-325,583-586,812-819` call `Disconnected`/`SpoolDrained`/`HelloReceived` with `let _ =` discarding actions and `resume_cut_prompts = Vec::new()`; `PromptSubmitted` never fed; `runner_handshakes` (`state.rs:333-334,511-529`) has no readers; real behaviour still driven by `awaiting_spool_drain`/`PendingSpoolDrain`/`handle_spool_drained`/`resume_after_upgrade`. Contradicts G3/§1.3/§5/Wave 2 and commit claims "wire full HandshakeState FSM" (`4a04f143`).
- **Fix:** make FSM authoritative (drive all events, execute actions, delete parallel logic, align states), add end-to-end handshake integration test; or mark not integrated and remove live/full claims.

#### S-20 — Queue/commands concurrency model: no lease/fencing/idempotency keys/receipts, permission/question + MCP commands unrecorded, HA assumption undeclared
- **Raw:** redo-7 (P2, confirmed).
- **Evidence [V]:** `0005_prompt_queue.sql:8-19` has no state/attempt/lease_owner/lease_until/next_attempt_at/idempotency_key; `0001_init.sql:137-147` commands has no idempotency/payload/receipt/lease; `store/queue.rs:198-225` `SELECT FOR UPDATE` then `DELETE`; `hub/queue.rs:17-21` in-process `queue_gate` and `:742-760` in-process 30 s reconciler; `state.rs:190-210` in-memory runners/commands/active_turns; `http.rs:3168-3200` `record_command` upserts state with no payload compare/receipt; `dispatch_respond_permission/question` (`:3583-3656`) never record; MCP has no idempotency; `PromptQueued`/`PromptConsumed` lack `turn_id`/`attempt`; no HA statement in any doc.
- **Fix:** declare single-active hub (then drop lease/fencing claims) or add lease columns + claim/fencing + command fingerprints/receipts/409 + idempotency for permission/question/MCP; tests for concurrent writers/retries.

#### S-21 — `/snapshot` and `/timeline` are not materialised in one consistent read transaction; timeline writes during read; only one light snapshot handler is deterministic
- **Raw:** redo-12 (P2, confirmed).
- **Evidence [V]:** no `pool.begin()` in `http.rs`/`timeline.rs`; `get_snapshot` (`http.rs:3973-4076` at `4a04f143`, later moved to `fork_http.rs`) performs separate reads: `require_client`, `fetch_session_for_caller`, `decorate_session_dto_for_caller`, `list_events`, `get_session_state`, `active_streams`; `timeline.rs:256-330` does multiple store calls and writes back legacy seqs during read (`:304`), then 5 parallel reads (`:320-330`); only `get_session_state`'s internal read (`session_state.rs:391-411`) uses a tx for state+tools. Contradicts §5/§6.1 (`redesign:175,186,190`).
- **Fix:** one REPEATABLE READ snapshot (or versioned consistent view) across session/events/projection/tools/streams; move legacy backfill off read path; add concurrent-write consistency test.

#### S-22 — Observability/SLA not instrumented; `hub-sla.py` covers a subset and is vacuous by default; not scheduled; alerts only 5 conditions
- **Raw:** redo-17 (P2, confirmed); blindspots-9 (P2, confirmed).
- **Evidence [V]:** no `/metrics`/Prometheus/OTel export in `berry-hub`; only in-memory `http_metrics` (`state.rs:278,411`; `alerts.rs:362`) and `alerts::ingestion_lag` (`alerts.rs:319-359`, count/max of >5 s events, 5-min window), `alerts.rs:24-46,124-380` 5 conditions. No p99, no content→ended p95, ended→UI, prompt→visible, snapshot p95, SQL counts, WS reconnect, MCP latency, slow SQL/WAL. `hub-sla.py` is 93 lines: `/health` always (`:43-46`); only with `--token` prints machines/notify/one light snapshot (`:48-71`); only with `--mysql-cmd` prints max/avg lag (`:73-83`); no p99, no latency budgets, no EXPLAIN, no runner build alignment despite docstring `:7`; default invocation prints OK from `/health` alone; not installed as a timer (`install-self-heal.sh:31-45`); `master-backlog:60` claims "已装至生产且实测全绿". Contradicts §6.2/§10/A6/DoD (`redesign:200-202,257,292,313`).
- **Fix:** instrument/export each SLO (p95/p99 windows) and extend `hub-sla.py` to fail/pass each budget, print EXPLAIN/slow queries and daily attainment; install timer + alert; make default run non-vacuous (fail if token/mysql missing); or remove unmeasured items from DoD.

#### S-23 — Capacity/retention §6.3 unimplemented: current-epoch events/messages/blobs unbounded; orphan blob cleanup manual; no quota/80–90 % behaviour; startup sweeps
- **Raw:** blindspots-7 (P2, adjusted from P1).
- **Evidence [V]:** `config.rs:41` `DEFAULT_RETENTION_DAYS=0`, `:50` delta TTL 24 h; `retention.rs:1-14,42-93` prunes only superseded-epoch events, expired commands/tokens/bind codes/telemetry/model_call_audit; current-epoch events only via settled-delta prune (`:110-140`); no automatic expiry for sessions/messages/session_state/blobs; no blob refcount/quota/80–90 % config; orphan blob deletion only manual `POST /api/v1/maintenance/prune` (`maintenance.rs:1-19,57-80,132-150`); `hub-alert.sh:136-140` only warns when root <5 GB; retention sweeper and web pruner run immediately at startup when enabled (`state.rs:656-664,764-806`, `main.rs`); no cold migration. Local record `prune-storm` (2 days after cutover) shows `session_events` 1.1 GB + 694 MB indexes, messages 140 MB; hub disk was 49 % of 80 GB (40 GB free) on 12-28; the 94 % figure was the local Mac. `hub.env.example:42` sets 90-day retention (old-epoch only). §6.3 (`redesign:205-211`) has no owner/row.
- **Fix:** owned tasks for bounded/archived `session_events`, blob refcount + auto orphan sweep + quota/80–90 %, explicit retention windows, delayed/limited startup sweeps, disk/table-size alerts; measure before/after.

#### S-24 — Ingestion-lag and orphan-turn alerts compare runner-origin timestamp to hub clock; clock skew blinds/falsifies; no NTP/skew policy
- **Raw:** blindspots-10 (P2, adjusted).
- **Evidence [V]:** runner timestamps from local wall clock (`turn.rs:50-56,829,883`; `adapter.rs:290-293`); hub `ingested_at` from hub now (`store/events.rs:221-228`). `alerts.rs:319-338` `ingestion_lag` filters `origin='live' AND timestamp > hub_now-5min AND ingested_at - timestamp > 5000`; `hub-sla.py:73-81` repeats `ingested_at - timestamp`. Runner ahead hides real lag / causes false alarms; behind causes false lag alarms. `unpaired_turns` (`alerts.rs:249-267`) filters `e.timestamp > now-24h`: a runner clock behind >24 h hides orphaned turns (verifier corrected direction); ahead does not hide. Redesign `:105-116` only sketches origin_ts vs accepted_ts; no NTP policy.
- **Fix:** use hub-side receive/accept timestamps for lag and alert windows; record/clamp origin-vs-hub skew separately; add ±5 min skew tests and skew alert; document NTP requirement.

#### S-25 — Real-CLI fixture gate unmet: only one Claude JSONL capture; no Codex/DSH captures; no ongoing drift refresh
- **Raw:** redo-14 (P2, adjusted); blindspots-3 (P1, partly addressed at `ac6b8198`); gap-12 partly.
- **Evidence [V @ `ac6b8198`]:** only `berry-runner/tests/fixtures/claude-2.1.358-sample.jsonl` (16,914 B), used at `tests/claude_parse.rs:571`; no Codex/DSH capture files; tests rely on synthetic mock binaries (`berry-test-mock-agent/codex/pi`); no golden-trace/fault harness before `ac6b8198` — now `berry-testkit` + golden trace exist (credit), but the 26-event golden trace is synthetic, not real-CLI captured; `architecture.md:53` previously said testkit wasn't split out (now stale). G12 (`constitution:94`) and L2 (`:17`) require real Claude/Codex/DSH fixtures as a hard gate; W6-8 pins versions but has no ongoing owner/process. Master backlog Wave 0/3 rows overstate relative to these gates (Wave 0 row scoped to constitution+gates; redesign Wave 0 `:271` says real fixtures).
- **Fix:** check in sanitised Codex/DSH (and Claude multi-result/resume) captures + replay/fault harness; add CI 4-adapter matrix on golden traces; assign fixture refresh owner and supported-version matrix.

#### S-26 — W4-5 seedHistory remainder unowned; T0-6 closure cites only 2 of 6 sub-items and auto-compact deviates from W2-5; T0-7 drops Narwhal/SG renewal
- **Raw:** gap-12 (P2, confirmed); backlog-15 (P2, confirmed).
- **Evidence [V]:** `355b2cee` touched 4 source files (34/-8) with zero test lines; commit message lists remaining: offline forget-native-session signal, clearing seed only after agent accepts first prompt; `rg forget_native_session` empty; seed cleared on `TurnStarted` (`ws_runner.rs:1251-1254`), not post-acceptance; only seed tests are pre-existing `fork_rewind.rs:1305-1463`; `daily_ux.rs:924-1084` delete/truncate doesn't assert seed. `master-backlog:32` T0-6 "已核实闭合" cites only ExitPlanMode/`claude_interactions` + ACP config_options/SubagentEnd with no test command/result; auto-compact is unconditional constant 900000 (`model_launch.rs:47-48,136-142`; `claude.rs:2827-2837`), not model-catalog-derivable + test 200k/1M as W2-5 (`architecture-plan:152-153`) requires. T0-7 `:33` drops Narwhal SG auto-renew + "两台机器均为最新 sha" gate; `servers.json` UK ISP (Narwhal) active expiry 2026-12-25 with $0.11 balance (`:2104-2120`) and Narwhal SG auto_renew ON (`:1834-1847`); 12-30 build label exists only in backlog copies.
- **Fix:** reopen T0-6 as partial per sub-item with test names/results; record auto-compact decision; add W4-5 remaining rows (offline forget signal, clear-after-accept, tests); keep T0-7 machine-build gate evidence + Narwhal/SG owner items open.

#### S-27 — ID-map defects and unmapped dialogue-stability ID set; several WC/F/C items open and unowned
- **Raw:** gap-14 (P2, adjusted).
- **Evidence [V]:** `architecture-plan:303` MF row omits MF-11 and MF-28 (`REANALYSIS.md:47,64`) and lists `W5 04/05/22` though MF-04/05 are already fixed and MF-22 is R-18/W6-3; `:304` puts R-23 in W5 while its only task is W6-6 (`:225`; REANALYSIS `:203`); C-10 (`:309`) and missed-6 (`:310`) have no task; §8 lists the dialogue-stability doc (`:329`) but has no row for R1-7/C1-21/D1-18/WC-01..19/F1-17. Verified: F16 steer fallback still `queue.rs:405-444`; WC-07 `streamLive` absent; C2 (`ws_runner.rs:36,165-169`) and C4 (`ws.rs:1016,1028,1048`) open. Corrections: WC-06 `promptWait` projection **exists** (`projections.ts:448,538,1411-1417,1605,1637`) — real gap is no hub/runner producer emits `prompt.wait_changed` (event exists `event.rs:636-641`), so it is always null in core mode; C3 spool eviction partially fixed (`spool.rs:130-158` evicts streaming deltas first); WC-11 HubClock half fixed by `92652aa4`, timeline-stamp half not core-wired.
- **Fix:** regenerate §8 covering every source ID with work package or explicit disposition; fix MF/R/H mapping; add dialogue-stability row; create producer task for `prompt.wait_changed`; track F16/C2/C4/WC-07/WC-11 remainder.

#### S-28 — Canonical docs and env example are stale against HEAD; doc-sync DoD has no tracking row
- **Raw:** backlog-13 (P2, adjusted).
- **Evidence [V]:** `architecture.md` anchored `10db730d`: `:230` says permission rules not rewritten (`c4170cda` landed); `:231` ExitPlanMode not wired (`claude.rs:492,625,639,663` + `claude_interactions.rs`); `:235` alerts web-push-only/cap 0 (`alerts.rs:380-386`, `notify.rs:316-324` default 2); `:322` cap default 0 (code 2); `:323` retention described as event/message days vs `retention.rs:1-16`; zero mentions of `berry-domain`/`berry-mcp`/`session_checkpoints`/`api/v1/mcp`/`light=1`/drain/`PromptDedup`/`HandshakeState`/`hub-sla`/checkpoint (some now added by `ac6b8198` to architecture.md crate map/limits; check remaining). `protocol-v1.md:190,:262` stale (no `light=1`, `logout-all`, MCP, checkpoint). `rust/README.md:18-27` lists 9 crates while `rust/crates/` has 13 (adds `berry-domain`, `berry-mcp`, `berry-probe`, `berry-testkit`), says "不单独设 berry-testkit crate" (now false), `:19` migrations `0001–0009` (now 0035), `:24` centers `BerryCoreWasm`; `:128` omits master backlog. `hub.env.example:40` `FORK_MAX=2000` vs code default 100000 (`config.rs:39`), `:67` cap 3 vs code default 2; W6-9 (`architecture-plan:228`) required fixing. Architecture-plan DoD `:320` requires doc sync; no backlog row.
- **Fix:** add docs-sync work item; update architecture.md §3.15/§3.16/§4, protocol-v1.md, rust/README crate/migration tables + master backlog link, hub.env.example; add lightweight CI check (env docs/endpoints).

#### S-29 — Security/privacy controls absent from redesign invariants and module ownership (rate limits, caps, revocation, audit, relay validation/redaction, privacy/export, MCP plugin sandbox/supply chain)
- **Raw:** redo-16 (P2, adjusted).
- **Evidence [V]:** `redesign.md` grep: 0 hits for 限流/cap/queue cap/logout/撤销/cargo-audit/SSRF/redaction/脱敏/隐私/privacy/sandbox/http_guard; module table `:84-94` and fitness list `:261` omit security controls; per-user/session/machine/terminal caps, notify bounds, logout-all, cargo-audit, relay redaction exist only in Track 0/1 backlog `:41-44`; external MCP plugin `:241` has no sandbox/supply-chain/egress design; `mcp_http` lacks ownership check and MCP payload/per-tool quota. Correction: `http_guard` is a global layer (`http.rs:183,231-234`; `http_guard.rs:161-216` enforces Origin + per-caller limits on all routes except `/health` and `/api/v1/relay/`), so "bypasses http_guard" is wrong; residual gaps are MCP payload/params cap, per-tool quota, approval/ownership.
- **Fix:** add a security section + ownership rows covering rate limits/payload caps on every transport, queue/terminal/notify bounds, revocation, relay SSRF/redaction, privacy/export/retention policy, MCP plugin sandbox/supply-chain pinning, each with tests/gates.

#### S-30 — Native-CLI version detection/pin/canary absent; hub MCP hardcodes protocol `2024-11-05` and lacks MCP session/progress negotiation; no ACP v2 watch
- **Raw:** blindspots-13 (P2, confirmed).
- **Evidence [V]:** runner spawns configured binaries (`doctor.rs:164-200`) and checks only hub/token/state_dir/spool/terminal_shell/adapters (`:259-383`); no `--version`/min-version probe; `claude.rs:1263` only records `claude_code_version` into `native_version`; no supported-range logic. `mcp_http.rs:115-119` always answers `2024-11-05`, ignores requested version, has no `Mcp-Session-Id`/SSE/progress/cancel/DELETE (unlike runner `mcp_http.rs:10-15,98,143`). Only one fixture file. W6-8 (`architecture-plan:227`) pins fixture versions but has no ongoing owner/process; no ACP v2 watch.
- **Fix:** startup/hello native CLI version+capability probe with supported matrix/audit/canary recorded in machine capabilities; implement MCP version/session negotiation + streamable HTTP semantics or downgrade claim; add ACP v2 watch item and scheduled real-CLI fixture refresh.

#### S-31 — Supply-chain / deploy governance: cargo-audit advisory-only, no JS audit, Actions pinned to mutable tags, Ed25519 deferred, W7 items unwired, mixed-version e2e exists but skips by default
- **Raw:** blindspots-14 (P2, adjusted); gap-17 (partial); gap-2 (W7 part in S-05).
- **Evidence [V]:** `rust-check.yml:74-80` runs `rustsec/audit-check@v2` with `continue-on-error: true`; `check.sh` has 7 steps, no dependency audit; `bun.lock` exists but no `bun`/`npm audit`; Actions use mutable tags (`checkout@v4`, `setup-bun@v2`, `rust-cache@v2`, `rust-toolchain@stable`, `audit-check@v2`). `upgrade.rs:84,249,270` verifies only hub-supplied SHA-256; Ed25519 deferred (`master:78`). Deployment window only in docs (`AGENTS.md:70`; `deploy/README.md:91`); no guard in `hub-swap.sh`/`deploy-hub.sh`; `prod-smoke.py` not wired. W7-1..5 only in `architecture-plan:231-237`, no backlog rows. Mixed-version: `berry-e2e/tests/e2e.rs:1700-1838` has `mixed_version_roundtrip`/previous runner+hub tests but they skip unless `BERRY_E2E_PREV_RUNNER`/`BERRY_E2E_PREV_HUB` are set, no CI sets them, and `check.sh:198-209` scrubs `BERRY_*` except test-DB vars — never in gate; covers only a mock prompt roundtrip, not the full W7-2 matrix (new enums, old web/wasm, old stored events/basis `last_call`).
- **Fix:** make cargo-audit blocking (or documented threshold) + add bun audit; pin Actions to SHAs; add SBOM/signing/provenance; decide Ed25519 explicitly; land W7-2 mixed-version fixture in CI + W7 rows; or explicitly defer with owner/trigger.

#### S-32 — Model relay has no token/cost accounting, budgets, alerts or provider circuit breaker
- **Raw:** blindspots-16 (P2, confirmed).
- **Evidence [V]:** `0012_model_catalog.sql:75-92` defines `model_call_audit` with `at_ms/session_id/caller/provider/gateway/model/outcome/reason/reason_code/status/bytes_in/bytes_out/ms` (0029 adds `first_byte_ms`); `store/relay.rs:175-197` inserts those fields; no token/cost columns. `cost_usd` exists only on adapter usage records (`records.rs:993,1100,1142`). `hub/relay.rs:135-188,817-891` has inbound token buckets only, no budget/spend; grep `circuit|breaker|backoff|failover` in relay is empty; `/api/v1/model-catalog/calls` (`model_catalog_http.rs:46`) lists rows without aggregation. Plan (redesign `:200`; master `:70-71,237`) has no cost/budget/provider-health policy.
- **Fix:** add token usage + estimated cost to `model_call_audit` (parse Anthropic/OpenAI/Responses usage incl. streams), per-session/owner/model budgets with soft/hard cap + alert, provider circuit breaker/metrics, cost surfacing in usage/API/hub-sla, tests across shapes.

#### S-33 — Plan copies, anchors, broken links, conflicting pointers and stale spec text
- **Raw:** gap-18 (P3, adjusted); redo-21 (P3, confirmed); redo-22 (P3, confirmed); backlog-14 (P2, adjusted); gap-6 (P2, adjusted); blindspots-17 (P3, confirmed).
- **Evidence [V]:** local KB copies are byte-identical to repo (`diff -q` empty) but flat; links missing: architecture plan 4/4, redesign 8/8, master backlog 6/6 (`../architecture-constitution.md`, `../pitfalls.md`, `../development.md`, `berry-2.0-*.md`; note `../docs/ARCHITECTURE_CONSTITUTION.md` appears in other KB docs, not these three). Canonical copies resolve 0 missing; `check-architecture.sh:203-231` A4 checks only the 8 repo docs, so local dead links pass. Anchors: `architecture-plan:5` `c2666813` vs `:48` `5aea96e7`; `redesign:5` `c2666813`; `rust/docs/README.md:3` snapshot `c2666813`; plan last modified at `2da70774` (00:36), 17 commits behind `ac6b8198`. Omitted pre-anchor commits (`3b554a96`, `811f4dab`, `7802b1bd`, `6fb1e691`, plus `92652aa4`, `9686a92a`, `6230ce07`, `b7f61d21`, `5f298be0`, `3fb9d901`) with overstated fix mapping (e.g. `811f4dab` only partially fixes k2k3-2/k2k3-8, does not touch k2k3-7; WC-09 untouched; WC-11 fixed by `92652aa4`; W4-1 test missing). Stale spec text: redesign `:240` lists `session_waiting` P1 while backlog `:86` kills it (and lists `display_media` while backlog `:82` freezes it; `display_video` not in `:240`); P0 list omits `bot_item`/`machine_local_read`/`skill_list`/`answer_peer`; `:106` "event_id globally unique" vs per-session unique (`0001_init.sql:91`); envelope `:105-116` mismatches `BerryEvent` (`event.rs:114-142`) and `SourceKind` (`:54-68`); `:142` says all prompt/turn/command events carry `turn_id`/`attempt` — `PromptQueued`/`PromptConsumed` build with `turn_id=None` (`queue.rs:2119-2154`; only `TurnStarted` among those has attempt, though `ErrorRetry`/`EventSource.attempt` carry it); `:267` 20–30 person-days vs backlog claiming Waves landed within ~1 day. Redesign `:68,:290` require MCP async approval with no backlog row. Pointer conflicts: `未完成事项聚合输入-2026-12-28.md:3` omits master backlog; `AGENTS.md:98` says Parity/leftovers live in local docs; `docs/README.md:9` and `rust/README.md:128` omit master backlog while `AGENTS.md:32,166` and `rust/docs/README.md:83` list it. Local master filename has a hyphen after 2.0.
- **Fix:** keep only `rust/docs/plans` canonical and replace local copies with pointers (or auto-generate rewritten links); fix anchors/README snapshot; refresh plan §2 with omitted commits and accurate fix mapping; align redesign §8 lists/envelope/event_id/attempt/timeline with code/backlog; reconcile pointers; extend link check to local KB if feasible; add "interim/superseded" banner to gap plan.

#### S-34 — Acceptance/DoD hygiene: wrong test-DB env var, hand-copied parity list, metrics without thresholds/tools, missing rollback/perf criteria, no token model
- **Raw:** gap-17 (P2, confirmed); gap-12 test part (S-26); redo-17/18 (S-22/S-18).
- **Evidence [V]:** `architecture-plan:270` uses `BERRY_TEST_REQUIRED_DB`; real var is `BERRY_TEST_REQUIRE_DB` (`check.sh:8,40,44,194`; `berry-e2e/src/lib.rs:39,49`); plan `:91` uses correct name. W0-1 `:91`/W6-10 `:229` require fixed wasm-bindgen pkg diff; `check.sh`/`rust-check.yml:63-64` only `cargo check wasm32`. W0-web `:95` asks for generated parity; `transcript.ts:28-50` and `transcript.test.ts:7-15` are literal hand copies (currently matching `event_class.rs:11-33`; plan also misnames `TRANSCRIPT_EVENT_TYPE`). W7-5 `:237` metrics have no thresholds/tools and "stall 双发" unobservable with `DEFAULT_TURN_STALL_MS=0`; W6-6 C-06 `:225` gives no token model; W7-3 `:235` no Expand/Verify/Switch/Contract; turn_notices sweep (15 s tick `:29`; 3 queries per active turn `:101-132,144-154`, `queue.rs:2157-2192`) no perf gate; no rollback steps for v2 rules/localStorage purge/PK widening; 0035 CREATE TABLE itself needs no rollback (PK widening is the risk).
- **Fix:** fix env var; add wasm pkg-diff/size gate and generated parity; specify thresholds/tools for W7-5; add token model, Expand/Verify/Switch/Contract, rollback and perf-budget acceptance rows.

### P3 — Small but concrete

#### S-35 — Runner executed-prompt dedupe is keyed on `client_message_id` (bounded 256, best-effort file) rather than designed `command_id`/`turn_id`; only non-cancelled completions recorded
- **Raw:** redo-19 (P3, confirmed).
- **Evidence [V]:** `prompt_dedup.rs:54-56` keys `(session_id, client_message_id)`; `MAX_ENTRIES=256` FIFO (`:14,72-75`); best-effort file write/rename (`:80-94`); `ws.rs:1217-1232` checks only when `client_message_id` non-empty; `:2451-2458` records only non-cancelled completed prompts; no `command_id`/`turn_id` key. Contradicts redesign §1.4/§5/§7/G7 (`:27,:168,:220,:68`).
- **Fix:** align code/docs — durable `(session_id, command_id)` ledger, or document bounded/client-message-id/non-cancelled semantics and justify sufficiency.

#### S-36 — Config read-once invariant unenforced: scattered `std::env::var` reads remain outside `config.rs`, and no env-doc check script
- **Raw:** redo-20 (P3, confirmed).
- **Evidence [V]:** despite redesign §2 `:96` ("禁止模块内散落读 env"), `std::env::var` appears in hub `relay.rs:63`, `alerts.rs:414`, `auth.rs:365`, `notify.rs:307`; runner `cli.rs:111,115,253`, `ws.rs:675`, `codex.rs:60,69,98`, `claude.rs:56,235,2756,2827`, `pi.rs:77,78,111,112`, `session_tools.rs:283,302,326`, `model_launch.rs:157,475,478`, `collect.rs:39,48,85,111,114,148`, `usage.rs:121`, `acp.rs:60,3961,4019`, `process.rs:201`, `terminal.rs:75,515`, `util.rs:79`, `probe.rs:60,105`, `bot_tools.rs:47`, `spool.rs:64`, `machine_id.rs:167,259`, `local.rs`, `tasks.rs`, `state.rs:100`, `sensitive_paths.rs`, `doctor.rs`, `flavors.rs`, `mcp_bridge.rs:102`. No `check-env-docs` script in `rust/scripts`.
- **Fix:** migrate to typed `Config` or drop the constraint; add CI grep gate forbidding `env::var` outside entrypoint/config and the env-doc check (also fixes W5-3/`hub.env.example` drift).

---

## 3. Coverage Matrix — key topic → what the 2.0 plan says → what is missing/wrong → recommended change

| # | Topic | What the 2.0 plan says | What is missing / wrong (at `ac6b8198` unless noted) | Recommended change |
|---|---|---|---|---|
| 1 | Single event semantics / reducer | Redesign §3.2 `:127-129`, G5 `:55`, Wave 1 DoD `:272`: one shared `berry-domain` kernel; store/client/runner derive from it | `fold_delta` has no production callers (only `berry-testkit` tests); store projection, client state, runner turn_notices keep separate reducers; fold_delta emits raw tool clones; `SessionCheckpoint::apply` drops tool/subagent/workflow/goal/plan/background/usage/outbox effects (`effects.rs:86-95`). `ac6b8198` added coverage + 26-event golden-trace parity tests + `tool_semantics` (partial credit) | Make `berry-domain` the production fold (adapters in store/client/runner) or explicitly re-scope to golden-parity contract and remove "shared kernel" claims; add more/real traces |
| 2 | Checkpoint-based rebuild (O(delta)) | Redesign §1.6 `:29`, §2 `:80`, §3.2 `:130`, G5, Wave 2 `:273`: checkpoint + incremental rebuild | `SessionCheckpoint` holds only turn+content_revision (`effects.rs:47-54`); `rebuild_session_state` (`session_state.rs:416-452`) scans whole epoch from seq 0 and has no production caller; `checkpoints.rs:69-100` advances checkpoint only, spawned unsynchronised per TurnEnded (`ws_runner.rs:1290-1304`); upsert no monotonic guard. `ac6b8198` `checkpoint_test.rs` tests checkpoint itself, not projection rebuild | Store full materialised baseline or per-table watermarks; start projection rebuild from it; monotonic CAS + single-flight; seed existing sessions or document O(N); extend test to projection |
| 3 | Transactional outbox / side effects | Redesign §5 `:170-172`, §6.2 `:196`, Wave 2 `:273`: same-tx outbox, retry/idempotent/status query | No outbox table (migrations end 0035); `OutboxIntent` unconsumed; notify/push/bots are post-commit in-memory fire-and-forget (`ws_runner.rs:1237-1256`; `notify.rs:974-1007`; `push.rs:765-777`; `bots.rs:1113-1173`) | Implement outbox table + same-tx insert + idempotent worker with status/backoff, or explicitly downgrade to best-effort and edit §5/§6.2 |
| 4 | Event log as sole truth for conversation | G1/§3.2/§6.2: messages rebuildable from events | Immediate user prompts only written to `messages`, no event (`http.rs:3414-3453`; `queue.rs:3-6`); only queued prompts carry text (`queue.rs:200-210`); `turn.started` has no text; assistant `MessageSettled` projected post-commit with warn-only errors (`ws_runner.rs:1349-1383`) | Emit user prompt as event in same tx; move assistant message projection into append tx or repair reconciler; align G1/§6.2 |
| 5 | MCP gateway authz / capability tokens | Redesign §8 `:236-239`, G9 `:80`, T1-4 `:44`, Wave 4 `:58`: per-session tokens, HubEnforcedPrompt, fail-closed | Headers self-asserted (`mcp_http.rs:85-95,172-193`); bot-tools accepted (`http.rs:278-283`, `auth.rs:221-230,310-312`); unscoped session lookups (`change_title`/`goal`/`session_job`); tests use admin token; no live caller | Server-derived signed session token (id+namespace+kind+caps, short TTL); server-side approval records; ownership on every lookup; negative tests; route `change_title` through event-emitting service |
| 6 | Agent tool approval / exfil / prompt injection | Registry says Prompt/HubEnforcedPrompt/Auto; Master T1-4/Wave 4 "landed" | Per-adapter auto-allow (`session_tools.rs:102-111`, `codex.rs:4591-4629`, `acp.rs:1494-1520`); ungated hub `spawn_peer` (`peer_tools.rs:254-317`); `display_image` any path (`mcp_bridge.rs:275-308`); unredacted notify (`notify.rs:370-458`; new hub `notify` arm at `mcp_http.rs:357-392`); no threat model | One registry-derived policy in runner+hub; hub async approval+quota for spawn/destructive; gate ACP; restrict peer tools; sandbox `display_image`; redaction; prompt-injection threat model + adversarial tests |
| 7 | Unified MCP tool surface / registry | Redesign §8 `:232-240`, G6, Wave 4 `:275`, DoD `:311`: one registry, 4 flavors same auth/params | 3 divergent registries (`berry-mcp` 17 tools, runner `session_tools.rs` 14, `bot_tools.rs` 13); 7/14→8/14 Hub handlers; scoped routes mismatched; runner never calls gateway; schemas disagree; Pi dialog bridge missing; Pi extension not gated | Pick one live registry; fix routes; complete tools or shrink catalog; wire runner bridge or declare catalog-only; cross-flavor schema tests; port Pi bridge |
| 8 | Queue/commands concurrency & idempotency | §4.1 `:138-147`, §4.2 `:147-149`, §5 `:168`, G7 `:67`: lease/fencing, idempotency, receipts | No state/attempt/lease columns (`0005_prompt_queue.sql:8-19`); commands no idempotency/payload/receipt (`0001_init.sql:137-147`); in-process gate/reconciler/in-memory maps; `record_command` overwrites state; permission/question dispatch not recorded; MCP no idempotency; HA undeclared | Declare single-active hub and drop HA claims, or add lease/fencing/fingerprint/receipt/409 + idempotency; tests for concurrent writers/retries |
| 9 | Handshake FSM | G3 `:44`, §1.3 `:26`, §5 `:173`, Wave 2: authoritative | Missing `ReconcilingTurns`; `HelloAcked` unreachable; `Closed` not handled on reconnect; `let _ =` discards actions (`ws_runner.rs:324-325,583-586,812-819`); `PromptSubmitted` never fed; no readers of `runner_handshakes`; real logic parallel | Make FSM authoritative (drive all events, execute actions, delete parallel logic) + integration test; or mark not integrated |
| 10 | Protocol/schema evolution | A1 `:287`, §3.1 `:106-110`, §5 `:170`, G8: forward-compatible events, version persisted | `serde(other)` only 3 enums; whole-batch reject (`ws_runner.rs:984-996`); no `schema_version` column; dedupe only `event_id`; `source_seq` non-unique; usage payloads untyped | Add serde(other) everywhere, per-event decode, persist version + upcast, `source_seq` unique/dedupe, type usage; settle event_id global vs per-session (doc says global, code per-session) |
| 11 | Migration Expand/Contract & rollback | §2 `:79`, §6.2 `:203`, G11 `:88-90`, §12.5 `:302`, D11 `:293`: rollback-only-binary, future Contract, lossless backfill | `0033` old `tools` never read/written after one-time backfill; rollback loses window records on re-upgrade; no reconcile; `0035` consumed by checkpoints, losing `call_id VARCHAR(191)` widening (`0033:16`; plan `:202`) and no Expand plan | Add 0036 (or explicit next) for call_id widening with owner + >191-char test; implement dual-write/reconcile + rollback→re-upgrade fixture, or mark 0033 one-way with mandatory reconcile; fix rollback promise |
| 12 | Light `/snapshot` + read consistency | §6.1 `:185-186`, A6 `:292`, §11 `:279`, G5: light/25 KB, snapshot materialised in one short read tx | `?light=1` opt-in only, no byte cap, Web no production caller (`transport.ts:346-350,559-568`), core flags `rust|on|old|off` not `next`; `/snapshot` and `/timeline` use no shared tx (`http.rs:3973-4076`; `timeline.rs:256-330` writes during read) | Migrate default to light (with opt-out) + byte budget + Web caller; single REPEATABLE READ snapshot; move legacy backfill off read; consistency test |
| 13 | Client persistence, D9, multi-tab, phase-out | §9 `:247-251`, §2 `:75`, Wave 5 `:276`, G10, §12.5: IndexedDB cursor cache, leader, no shadow state | localStorage-only whole-state (`storage.rs:151-165`), `load/save_session` no-op; outbox whole-array single key, silent quota errors; no IndexedDB/BroadcastChannel/locks; `sendOutbox`/`message-window-store`/`reducerTimeline` live; `syncFromSnapshotLight` source-only; D9 says stop writing outbox though `load_outbox` is called (`client.rs:382`) | Implement IndexedDB + leader + hydration + per-entry outbox; or document deliberate localStorage and amend D9; complete §12.5 inventory with exit tests/flags; rebuild wasm pkg |
| 14 | Web/native client rollout & wasm artifact | D10 ≤3.5 MB/≤600 KB; Wave 5 `:276`; A5 `:291`; DoD `:313` | Committed pkg 4,802,972 B raw / ~951.7 KB gzip, last built `9686a92a`; `BerryCoreWasm` still exported; deploy-web/CI never rebuild/size-gate; Web doesn't use light; `deploy-web.sh:62` tsc+vite only | Rebuild + commit pkg; CI wasm-bindgen diff + size gate; deploy-web rebuild or refuse stale; re-baseline D10 or shrink; wire light; delete dead exports or update plan |
| 15 | Runner adapters / modularisation / kit | §2 `:53-59`, §7 `:217-226`, Wave 3 `:274`, DoD `:311`: `src/adapters/{claude,codex,acp,pi}/`, shared frame decoders, kit | `kit/mod.rs` 17 lines re-exports; no `src/adapters/`; monoliths 3539/5348/6004/2000 lines; importer has own parsers; `ac6b8198` admits adapters dirs open | Execute split + shared decoders or change DoD; add CI guards against parallel parsers; track as explicit rows |
| 16 | Real-CLI fixtures / testkit | Wave 0 `:271`, §7 `:222`, §10, G12 `:94`, L2 `:17`: real Claude/Codex/DSH fixtures + fault injection + golden trace | Only one Claude JSONL; no Codex/DSH; testkit/golden trace/fault injection NOW exist at `ac6b8198` (credit) but trace is synthetic; no ongoing drift process; W6-8 pinning has no owner | Add sanitised real captures + replay/fault harness; CI 4-adapter matrix; assign refresh owner + supported-version matrix |
| 17 | Stall authority D7 | D7 `:289`: hub per-turn visible progress, pause on permission/question, runner reports phase, hub alert | Hub uses `session.last_event_at` (`turn_notices.rs:159`; any event resets in `store/events.rs:416-434`); no phase; no hub alert (5 checks); runner watcher on by default (`turn.rs:284`, `ws.rs:2127-2132`) despite `DEFAULT_TURN_STALL_MS=0`; double notices; env example stale | Implement D7 literally + hub alert (NoServerChan + Web Push) + thinking-only test; disable runner default; or amend D7 and document |
| 18 | Upgrade safety D3/D4, window, prod-smoke | D3 `:285` window 10–12/15–18 + `--window-override` + drain default; D4 `:286` `--prod-smoke` | `hub-swap.sh` no window; `deploy-runner.sh`/`publish-runner-build.sh`/`runner_builds.rs` default `resume` (cancels/re-dispatches, no side-effect idempotency); auto-upgrade ignores drain; drain no timeout; `deploy-hub.sh` no `--prod-smoke`; plan still "owner 决策后" | Implement window guard/override/drain default/prod-smoke + auto-upgrade sets draining + drain timeout; or amend D3/D4 and remove owner-pending text; add state tests |
| 19 | Ops alerts / D1 channels / D12 / owner items | D1 `:283`, D12 `:294`; W0-ops; backlog T0-5 "全部落地并上线" | Agent notify still `Sinks::All` (`session_tools.rs:126`); no stall alert; silence limit hardcoded 45 s (`ws_runner.rs:244`); grace 2 min (`alerts.rs:30`) vs D12 60 s; Telegram "configured" contradicts 12-28 owner "不接" | Switch agent notify to `NoServerChan`; add stall alert; env silence limit; reconcile D12; provide production receipt or withdraw Telegram claim |
| 20 | Security audit closure T1-1/T1-2 / token lifecycle | Master backlog `:41-42,44`: all landed; L-01/03/07/09/11/12/14; token model | L-03 query token, L-09 partial, L-12 health leak, L-01 partial, M-05/08/09/10/11 partial, cargo-audit advisory; 7-day bot-tools unrestricted; Codex argv token; logout-all doesn't revoke bot tokens | Partial status + residual rows/tests; per-session capability tokens; fix argv/query; blocking audit |
| 21 | DR / backups | Wave 2 DR-RUNBOOK added; §10 | Single-host unencrypted nightly, no offsite/binlog/PITR; runbook wrong filenames and no empty-host steps; `alert.env` missing; drill not scheduled; only 12-28 DB+hub drill (recorded in local §47) | Offsite encrypted backup, fix runbook + empty-host checklist, scheduled drill + RTO/RPO, add DR owner/row |
| 22 | Capacity / retention §6.3 | §6.3 `:205-211`: caps, blob refcount/TTL, 80–90 % disk, windows | Current epoch events/messages/sessions/blobs unbounded; retention default 0 (old-epoch only); blob orphan manual; no quota; startup sweeps; data 1.1 GB + 694 MB indexes 2 days post-cutover | Owned capacity tasks with acceptance + measured sizes; bounded events/cold archive; blob quota/sweep; explicit windows; delayed sweeps |
| 23 | Observability / SLA A6 | §6.2 `:200-202`, §10 `:257`, A6 `:292`, DoD `:313`; Wave 6 `:60` "installed all green" | No metrics/Prometheus/OTel; alerts 5 conditions; `hub-sla.py` 93 lines, vacuous default, no p99/latency/EXPLAIN, not installed as timer; backlog overclaims | Instrument/export SLOs; make hub-sla assert budgets + EXPLAIN + daily attainment; install timer/alert; record production readings |
| 24 | Clock semantics | (absent) | Ingestion lag and unpaired-turn filters compare runner wall clock to hub clock (`alerts.rs:249-267,319-338`; `hub-sla.py:73-81`); skew hides/falsifies; no NTP policy | Use hub ingress/accept timestamps for lag/windows; record/alert skew; ±5 min tests; NTP requirement |
| 25 | CLI/MCP protocol drift | W6-8 pins fixtures; (no runtime probe) | No `--version`/min-version probe; `claude_code_version` recorded only; hub MCP hardcodes `2024-11-05`, no session negotiation; no ACP v2 watch | Version probe + supported matrix + canary; MCP negotiation or downgrade; ACP v2 watch |
| 26 | Supply chain / deploy governance | Ed25519 deferred; W7-1..5 in gap plan; cargo-audit in CI | cargo-audit advisory-only; no JS audit; mutable Action tags; only SHA-256 verified; window doc-only; prod-smoke unwired; mixed-version e2e skips and env scrubbed; no W7 backlog rows | Blocking audit + bun audit; pin Actions to SHAs; SBOM/signing; decide Ed25519; W7 rows + CI mixed-version gate |
| 27 | Relay cost governance | Track 3 / relay security only | `model_call_audit` has no tokens/cost; no budgets/spend alerts/circuit breaker; cost only on adapter usage records | Add usage/cost fields + budgets + provider health breaker + tests |
| 28 | Decisions & ownership ledger | D1–D13/A1–A6 scattered in two docs | Backlog mentions only D1/D7/D12; no owner/capacity; no ADRs for decisions; orphaned W packages; T0-6/T0-7 overclaim | Decision ledger table (status/commit/verification/owner/residual); owner per wave; ADR or documented exception; reconcile orphans |
| 29 | Docs & copies governance | README/AGENTS: plans canonical; check-architecture A4 | Stale anchors (`c2666813`/`5aea96e7`/`2da70774`), stale architecture.md/protocol-v1.md/rust README/hub.env.example; duplicate local copies with 4/8/6 broken links; conflicting pointers; redesign §8 stale lists/envelope/20–30 pd | Re-anchor; one canonical copy + local pointers; refresh docs; add docs-sync row + link/env checks |

---

## 4. Per-Domain Verdict Summary

| Domain | Raw findings | Confirmed | Adjusted | Refuted | Severity distribution (post-verification) | Notes |
|---|---|---|---|---|---|---|
| gap_plan | 18 | 12 | 6 (gap-4, -6, -11, -14, -15, -18) | 0 | P1 5; P2 11; P3 2 | Severity changes: gap-6 P1→P2 (fix mapping overstated); gap-11 P2→P3 (kill-switch alternative shipped). Full detail `gap_plan.md` / `gap_plan.verify.md` |
| redo_design | 22 | 17 | 5 (redo-5, -10, -14, -15, -16) | 0 | P1 6 (redo-1..6); P2 12 (7..18); P3 4 (19..22) | Severities unchanged. Verifier discoveries: runner stall watcher ON by default (redo-15); bot-tools tokens pass `require_client` (redo-5); `http_guard` is global (redo-16 sub-claim wrong); 0033 rollback noted in gap plan D11 but unimplemented (redo-10); handshake can't leave Closed |
| backlog_consistency | 15 | 10 | 5 (backlog-2, -5, -7, -13, -14) | 0 | P0 1 (backlog-1); P1 10 (2..11); P2 4 (12..15) | Corrections: no `berry-testkit` crate existed at `4a04f143` (now exists at `ac6b8198`); login/register have dedicated rate limiter; manual prune defaults 30 days; human `http.rs` ratchet 4360; D8 fallback `http.rs:745`; redesign `:240` lists session_waiting + display_media only |
| blindspots | 17 | 12 | 5 (blindspots-6, -7, -10, -14, -15) | 0 | P0 1; P1 6; P2 9; P3 1 | Corrections: 12-28 restore drill actually PASSED 11 items/55 s (local cutover §47) but only DB+hub; 1.1 GB/694 MB are table totals ~2 days post-cutover and 94 % disk was local Mac; unpaired_turns skew direction reversed (behind >24 h hides); mixed-version e2e exists (e2e.rs:1700-1838) but skips + env scrubbed; baseline 15 commits behind at `4a04f143`; `model_launch.rs` is runner not hub |
| **Total** | **72** | **51** | **21** | **0** | **Merged: P0 2, P1 14, P2 18, P3 2 (36)** | All adjusted findings remain real defects; corrections narrow overstated sub-claims |

**Candid notes on evidence quality:**
- Strongest evidence: direct code reads and migration/script content (static). These are reproducible at the commit hashes cited.
- Medium: git history/log-based status claims (e.g. "no pkg rebuild after `2da70774`", "no production caller") — verified with `rg`/`git log` at cited commits, but external worktrees/branches or untracked parallel work are not ruled out.
- Weakest / runtime-dependent: production claims (Telegram configured, runner builds on both Macs, `hub-sla.py` installed, 12-28 drill, actual VPS disk usage) are **not verifiable from the repo**; verifiers could only compare to local written records. These are marked as open questions/evidence requests, not as proven false.
- During verification, transient uncommitted work (berry-testkit, domain effects, tool_reading) appeared and was **not** counted as landed; it subsequently landed in `ac6b8198` (04:38). This report's statuses are re-anchored to `ac6b8198`.

---

## 5. Concrete Edits Needed (per document) and Sequencing / Ownership Fixes

### 5.1 Master Backlog (`rust/docs/plans/berry-2.0-master-backlog.md` and its local KB copy)

1. **Re-anchor and retract unverifiable counts.** Line 4: replace baseline `2da70774` with the actual HEAD at edit time (`ac6b8198` → later) and add "last verified at `<sha>`"; line 7: either publish the exact scanned-file list + reproducible count (reconcile 141 vs 219/643) or delete the "141 份 / 全部未完成项" claim.
2. **Restore evidence-based columns.** Split the table into `ID | 任务 | 原始退出门（from b876236e/redesign:272-277） | Status (未开始/部分/已落地/已上线) | Evidence (commit + command + result + deploy receipt) | Owner | Residual`. Rule: "已上线" requires deploy label/time/receipt in `Berry-Rust切流记录` or `/root/.../RECEIPT`; "已验证" requires command + output (per `rust/docs/README.md:53-58`).
3. **Downgrade every unsupported row:**
   - T0-5 `:31`: split "code landed" vs "production channel unverified"; withdraw or evidence `telegram.configured=true`; reconcile with 12-28 owner decision "Telegram：不接" (see §6).
   - T0-6 `:32`: reopen per sub-item (ExitPlanMode + ACP config_options/SubagentEnd confirmed; auto-compact 900000, remaining W2/W4 items open); cite test names/results.
   - T0-7 `:33`: split `git worktree prune` (done) vs machine-build evidence (needed) vs Narwhal/SG renewal (restore as open owner item).
   - T1-1 `:41`: partial — list residual L-03/L-09/L-12/L-01/M-05/M-08/M-09/M-10/M-11 and L-14 advisory with owner.
   - T1-2 `:42`: partial — same.
   - T1-4 `:44` / Wave 4 `:58`: downgrade to "registry + gateway skeleton"; add rows for 14/14 Hub handlers, token model, ownership, Pi dialog bridge, runner cutover, cross-flavor schema tests.
   - Wave 1 `:55`: credit `ac6b8198` (testkit/fold_delta coverage/golden trace/tool_semantics/checkpoint_test) but explicitly state production reducers not routed through `berry-domain`; fold_delta raw clones; merge_update bug; checkpoint not consumed by rebuild.
   - Wave 2 `:56`: partial — `0035` + tests + light handler exist; checkpoint not used by projection rebuild; upsert unsynchronised; no fault-injection/million-seq/rollback-window tests.
   - Wave 3 `:57`: partial — PromptDedup; drain option exists but default is resume; D7 double notice; kit facade only; add adapters rows.
   - Wave 5 `:59`: source-only — pkg stale (`9686a92a`), 4.80 MB/0.95 MB vs D10, Web light unused, shadow state live.
   - Wave 6 `:60`: SLA/CI partial — `hub-sla.py` 93 lines/vacuous, no timer evidence, cargo-audit advisory; §12.5 stack remains.
4. **Add missing rows** (owner + acceptance + residual): W7-1..5; W5-4's 18 `tools_timeline-2..19` details (especially `call_id` widening under migration 0036, D8 fallback, tools_timeline-10); W5-2, W5-3 remainder, W6-7..10; owner-13 (silence_limit), missed-1..8 (stream_hold cancel/flush etc.), dialogue-stability P1-1/P1-2/P1-3 + WC/F items, MCP design P0 `pi_dialog_bridge`, K2-4/13 tests, Narwhal/SG + scoped runner token, DR drill + owner, capacity §6.3, CLI version detection/canary, prompt-injection/exfil threat model, relay cost governance, docs-sync, W1 deploy/revocation, supply-chain items (cargo-audit blocking, bun audit, Action SHA pinning, SBOM, Ed25519 decision), W7-2 mixed-version e2e in CI.
5. **Decision Ledger section** (D1–D13, A1–A6): decision, date, status (implemented / partial / unimplemented / amended), implementing commit, verification command/result, owner, residual. Note D1 vs 12-28 owner record; D3/D4/D5/D6/D8/D10/D11 statuses; A4/A5/A6.
6. **Owner/capacity + dependencies:** assign owner per Track/Wave; replace "本批" with commit hashes; state dependencies (e.g. Track 3 depends T1-3; Wave 2 checkpoint depends on reducer decision). Do not claim Waves landed in ~1 hour against a 20–30 person-day estimate (`redesign:267`) without explaining scope cut.
7. **Extend §"仍未做" (`:92-109`)** with the rows above (the newest section is the right model).

### 5.2 Architecture plan (`rust/docs/plans/berry-2.0-architecture-plan.md` + local copy)

1. **Fix anchors:** delete the duplicate/contradictory anchor (line 5 `c2666813` vs line 48 `5aea96e7`); mark §2 as "historical snapshot at `2da70774`; current status in Master Backlog" or refresh from `ac6b8198`; add an interim/superseded banner.
2. **Record omitted pre-anchor commits and correct fix mapping:** `3b554a96` (10-min sweeper removed, offline 202 queue, 30 s reconciler, turn-scoped cancel), `811f4dab` (partial k2k3-2/k2k3-8; WC-01..05,13,17; not k2k3-7), `7802b1dd` (W4-1 warm config_options; required test still missing), `6fb1e691` (R-15 Err branch), `92652aa4` (WC-11 HubClock), `9686a92a`, `6230ce07`, `b7f61d21`, `5f298be0`, `3fb9d901`; close fixed items with commit refs.
3. **D7 `:289`:** amend to actual state or schedule implementation (per-turn visible-progress, phase, hub alert, runner default-off double-notice fix).
4. **D3/D4 `:285-286` vs W7-4 `:236,:252`:** remove "owner 决策后/owner 定" contradictions; either add concrete tasks/acceptance for window guard, `--window-override`, drain default, `--prod-smoke`, or amend D3 words.
5. **D8 `:290` / D9 `:291`:**
   - D8: keep rule, add explicit acceptance that DB error returns 0/last (not seq gap) + test; note current `http.rs:742-747` violates.
   - D9: change to "stop writing `session.*` shadow copies only; outbox is read/written and kept" or amend to include outbox removal + implement; add IndexedDB cursor-cache task (Wave 5 `redesign:276`).
6. **W1 `:113-114`:** fix `D1` mis-citation (D1 is alert channels); update stale note "ws passes None" (`ws.rs:192` now `with_state_dir`); add rollback note for v2 rules (rollback silently drops v2); clarify kill-switch decision (`c4170cda` shipped exact-rule default).
7. **tools_timeline-5 `:202`:** assign migration **0036** (0035 consumed by checkpoints) with Expand/backfill/Verify/Contract steps, >191-char boundary test, owner; add D11 reconcile implementation task.
8. **Acceptance fixes:** `BERRY_TEST_REQUIRE_DB` (`:270`); generated parity for `transcript.ts` (`:95`, and fix `TRANSCRIPT_EVENT_TYPE` naming); wasm pkg-diff + size gate (`:91,:229`); W7-5 thresholds/tools (`:237`); W6-6 token model (`:225`); W7-3 Expand/Verify/Switch/Contract (`:235`); rollback and perf-budget acceptance; W0-1 W6-10 gates.
9. **ID map §8/§9:** regenerate covering every source ID with work package or explicit disposition; fix MF-11/MF-28 missing, MF-04/05/22 mis-map, R-23 placement, C-10, missed-6; add dialogue-stability rows (R1-7/C1-21/D1-18/WC-01..19/F1-17) including `prompt.wait_changed` producer (WC-06 real gap), WC-07, F16, C2/C4, WC-11 timeline-stamp; correct WC-06 text.
10. **Local copy:** rewrite 4 dead relative links to `~/code/berry-bot/rust/docs/...` or replace copy with a short pointer to canonical.

### 5.3 Redesign plan (`rust/docs/plans/berry-2.0-rust-redesign.md` + local copy)

1. Add an **"Implementation status at `ac6b8198`"** table (or banner): what is real (domain types, fold coverage, golden trace, tool_semantics, PromptDedup, light handler, 0035, drain option, hub-sla skeleton, DR runbook) vs scaffolding (G5 kernel wiring, checkpoint consumer, outbox, event-log truth, MCP authz, FSM, §12.5/§9, adapters).
2. **§3.2/§6.2/G5/Wave 1–2:** either commit to wiring store/client/runner to `berry-domain` (and make `fold_delta` merge tool records using `tool_semantics`) or re-scope the claim to "golden-parity contract across independent reducers" and say so; extend golden trace coverage beyond 26 synthetic events.
3. **Checkpoint §1.6/§2/§3.2/Wave 2:** extend `SessionCheckpoint` to full baseline (or per-table watermarks), route `rebuild_session_state` through it, add monotonic CAS + single-flight and seed/migration plan; update DoD accordingly.
4. **Outbox §5/§6.2:** implement table + worker or downgrade to best-effort with explicit acceptance.
5. **Event-log truth G1/§3.2/§6.2:** add user-prompt event + in-tx message projection requirement.
6. **§8 MCP:** update to 17-tool catalog (14 Hub + 3 Local), real handler count (7→8), scoped route mismatches, no production caller; define signed capability-token model (session+namespace+kind+caps+TTL), server-side approvals, ownership checks; delete `session_waiting` from P1; align tool list with Master Backlog §4.2; add Pi dialog bridge; add sandbox/supply-chain/egress design for external MCP plugins.
7. **§3.1 protocol:** correct `event_id` uniqueness (per-session), envelope fields vs `BerryEvent`/`SourceKind`, `turn_id`/`attempt` (`PromptQueued` lacks turn_id; `ErrorRetry`/`EventSource.attempt` carry attempt), `schema_version` persistence/upcasting, serde(other) coverage, per-event batch decode, `source_seq` dedupe.
8. **§4.1/§4.2/§5:** declare single-active-hub or add lease/fencing/idempotency/receipt/409 and HA story; include permission/question/MCP idempotency.
9. **Handshake §1.3/§5/Wave 2:** implement authoritative FSM (add `ReconcilingTurns`, `Closed→Connecting` handling, consume actions, emit `PromptSubmitted`, delete parallel logic) or mark not integrated.
10. **§9/§12.5:** add IndexedDB (cursor validation/quota/leader/hydration) task and complete phase-out inventory (`sendOutbox`, `message-window-store`, `reducerTimeline`, React Query, api client, facade/events/projections); state localStorage strategy if intentional.
11. **§10/§11/A6:** instrument/export SLOs or defer with trigger; align core flags (`rust|on|old|off`), light default/byte cap, 20–30 person-day estimate vs actual scope; add DR/capacity/clock skew/CLI-version/cost-governance/security-privacy/real-fixture sections; fix 8 broken links.
12. **§6.1/§12.5:** single read tx for `/snapshot`+`/timeline`; rollback promise limited to post-0035 migrations or add 0033 reconcile.

### 5.4 Companion docs, canonical docs, and env example

- **对话不稳全面复盘 / 近两日复盘 / 未完成事项聚合输入:** update `未完成事项聚合输入-2026-12-28.md:3` pointer to include Master Backlog; add 对话不稳 P1-1/P1-2/P1-3 + WC/F/C items and 近两日 items as backlog rows or explicit disposition; record `prompt.wait_changed` producer gap; note C3 partial, WC-11 partial.
- **MCP 统一强工具面设计:** align tool inventory/priority with Master §4.2; keep `pi_dialog_bridge` P0 visible; fix durable capability-token model reference.
- **内核强化规划 / 共享模型网关研究:** move old tests/wasm slimming/K2-4 and Narwhal/SG/scoped runner token into backlog rows; keep research links.
- **切流记录:** append 12-30 entries: production `GET /api/v1/notify/status` result, Telegram decision, deployed runner build labels/sha on both Macs, `hub-sla.py` install/timer evidence, 12-28 restore drill already recorded (§47) plus RPO/RTO note.
- **architecture.md:** refresh anchor (currently `10db730d`); update permission rules/ExitPlanMode/alert channels/cap 2/retention; add `berry-domain`, `berry-mcp`, `session_checkpoints`, `/api/v1/mcp`, `light=1`, drain, `PromptDedup`, `HandshakeState`, `hub-sla`, migration 0033/0034/0035; keep `ac6b8198` crate changes.
- **protocol-v1.md:** document `light=1`, `logout-all`, `/api/v1/mcp`, checkpoints, drain-then-upgrade, `PromptDedup`; note `?token=` caveat/redaction.
- **rust/README.md:** crate table must list 13 crates (add `berry-domain`, `berry-mcp`, `berry-probe`, `berry-testkit`; remove "不单独设 berry-testkit crate"); migrations `0001–0035`; add master backlog link at `:128`; update BerryCoreWasm framing.
- **rust/docs/README.md:** snapshot `c2666813` → current; status vocabulary note; confirm master backlog listed (`:83`).
- **AGENTS.md:** update `:98` ("Parity/leftovers live in local docs") to point to Master Backlog; ensure master backlog pointer at `:32,:166`; `:70` window note should state D3 unimplemented or link decision.
- **docs/README.md, rust/deploy/README.md:** add master backlog; update `--prod-smoke`/window/prod-smoke reality.
- **hub.env.example:** `FORK_MAX` default 100000 (not 2000), notify cap default 2 (not 3), add new envs (silence limit, light/rollback, etc.) — or W6-9 remains open.
- **check-architecture.sh:** A4 only checks repo docs; either check local KB copies too or (preferred) remove local duplicates so they can't drift.
- **Local KB plan copies:** replace with pointers to `rust/docs/plans/...` (recommended) or rewrite all dead links.

### 5.5 Sequencing and ownership fixes (proposed order)

**Phase 0 — Stop false status & fix security blockers (do first, 1–2 days):**
1. Fix P0s (S-01, S-02): signed per-session capability tokens + server-side approvals + ownership; one registry-derived policy in runner/hub; gate spawn/display/notify; redaction + prompt-injection threat model; negative tests. (Owner: hub security + runner.)
2. Freeze the Master Backlog as "verified status only": re-anchor, restore gates/evidence columns, downgrade overclaims, add decision ledger/owners. (Owner: release manager / plan owner.)
3. Production truth check (owner): record `notify/status`, runner builds on both Macs, `hub-sla.py` install/timer, D1 Telegram decision, 12-28 drill evidence.

**Phase 1 — Decision + architecture alignment (3–5 days):**
4. Resolve §6 decisions (D1, D3, D6, D8, D9, D10, single-hub vs HA, core flags/light). Record in ledger/ADRs.
5. Decide berry-domain production wiring vs golden-parity re-scope; decide outbox (table vs best-effort); checkpoint full baseline + consumer; event-log prompt event. Then update redesign §3/§5/§6 and architecture plan D7–D11.
6. Migration 0036 reservation for `call_id`; 0033 rollback/reconcile plan; add Expand/backfill tests.
7. Rewrite/refresh architecture.md, protocol-v1.md, READMEs, hub.env.example; remove duplicate local plan copies or fix links.

**Phase 2 — Reliability/Ops/supply chain (1 week):**
8. D3/D4 upgrade safety (window guard/override, drain default + auto-upgrade, drain timeout, `--prod-smoke`) or amend decisions; W7-1..5 rows + mixed-version e2e in CI.
9. D7 stall authority implementation + alert; W0-ops residuals (`NoServerChan`, silence limit, D12); D8/D9 code/text.
10. Wasm pkg rebuild + CI pkg/size gate; light snapshot default/byte cap + Web caller; reconcile D10 budget.
11. DR offsite encrypted backup + runbook rewrite + scheduled drill; capacity/retention §6.3 tasks with measured data; clock skew/NTP fix; metrics export + hub-sla non-vacuous schedule; relay cost accounting/budgets; CLI version probe; blocking cargo-audit/bun audit + Action SHA pinning.
12. Real fixtures (Codex 0.180/DSH/Claude multi-result/resume) + CI adapter matrix; adapter directory split; complete Web shadow-state retirement; Pi dialog bridge.

**Ownership rule:** every Track/Wave row gets one named owner and an acceptance command; a row without an owner cannot be "landed". Every "已落地" needs commit + test name; every "已上线" needs deploy receipt (label/time/host) recorded in the cutover record.

---

## 6. Open Questions for Owner / Decisions

1. **D1 / Telegram:** The Master Backlog claims production Telegram is connected (`telegram.configured=true`), `architecture.md` says unset, and the 12-28 23:50 owner note says "Telegram：不接". Which is authoritative today? If Telegram was later enabled, record the decision date and `GET /api/v1/notify/status` output; if not, retract T0-5's production claim and re-point D1 to webhook/ServerChan/Web Push.
2. **D3/D4:** Keep the 10:00–12:00/15:00–18:00 window + `--window-override` + drain default + `--prod-smoke` (and implement them), or amend the decisions to match current defaults (resume default, doc-only window)? What is the drain timeout and who is alerted on stuck drain?
3. **Single-active hub vs HA:** Are lease/fencing/replicated command ledger requirements real, or should redesign §4/§5 drop HA claims and keep single-active in-process gating?
4. **Reducer strategy:** Should production store/client/runner reducers be routed through `berry-domain` (cost: adapter work; keeps G5), or is the "golden-parity contract across independent reducers" acceptable with expanded trace coverage? This decides whether Wave 1/2 are "landed" or "partial".
5. **Outbox:** Implement a transactional outbox table + worker, or explicitly accept best-effort post-commit notifications and edit §5/§6.2? If implemented, which events (turn-ended, permission/question, push, bot) go through it?
6. **Checkpoint scope:** Is the narrow turn/revision checkpoint acceptable (rename claims), or must it become a full materialised baseline feeding `rebuild_session_state` (Wave 2 exit gate)? How are existing sessions seeded, and what O(N) startup cost is acceptable?
7. **D6 Codex default model:** keep `gpt-5.5` (code/tests) or move to a newer default? If kept, amend D6 and record reason.
8. **D5 input translation:** schedule or drop? Which inputs (replay/legacy web) require it?
9. **D8/D9:** Confirm D8 error path returns 0/last (not seq gap). For D9: stop writing only `session.*` and keep outbox, or remove outbox too (which `load_outbox` depends on)? Is IndexedDB now required for Wave 5, or must D9 wait for it?
10. **D10 wasm budget:** Shrink to ≤3.5 MB raw / ≤600 KB gzip, or re-baseline to measured 4.80 MB / 0.95 MB? Should `BerryCoreWasm` remain exported? Who owns rebuilding pkg inside deploy-web?
11. **D2 isolated-runner drill & D11 migration reconcile:** Schedule (with acceptance) or explicitly defer? If 0033 stays one-way, is a mandatory post-rollback reconcile acceptable in the rollback runbook?
12. **MCP gateway live path:** Should runner bridge be migrated onto `/api/v1/mcp` (and when), or is `berry-mcp` catalog-only for now? If live: what is the exact capability-token model, and should `bot-tools` remain an owner-scope token?
13. **Token transport:** Is passing the session token in Codex argv acceptable on the shared runner Mac? If not, what is the 0600 config-file mechanism for Codex, and what TTL/rotation should session tokens have (currently 7 days)?
14. **Real-fixture bar:** Which exact CLI versions must be captured (Claude 2.1.358? Codex 0.180? DSH 0.3.0-rc.5?) for L2/G12, and who refreshes them when CLIs change? Is an ACP v2 watch item needed?
15. **Core rollout flags:** Why does Web use `?core=rust|on|old|off` default `old` while the redesign says `?core=next`/server switch? What is the intended staged rollout and light-snapshot default?
16. **Supply chain:** Should cargo-audit be blocking now and should Actions be SHA-pinned? When does Ed25519 signing trigger (currently "third production machine")? Is SBOM/provenance required?
17. **DR/capacity/RPO/RTO:** What are acceptable RPO/RTO and offsite/encryption requirements for nightly backups? Is 49 % disk / 1.1 GB `session_events` 2 days after cutover acceptable, or should current-epoch retention/cold archive be scheduled now?
18. **W1 deployment:** Have both production Macs actually switched to a runner build containing `c4170cda`? Please provide build labels/sha/ledger entries. Is a `BERRY_PERMISSION_RULES=off` kill switch still wanted given exact-rule default shipped?
19. **Ownership & capacity:** Who owns each Track/Wave and each orphaned package (W5-2/W5-3/W6-7..10/W7/W5-4 details/dialogue-stability IDs)? Is the ~1-day Wave 1–6 completion narrative a scope cut from the 20–30 person-day estimate, and should remaining work be re-estimated?
20. **Multi-user scope:** Is multi-user hub deployment in scope? (Affects severity/priority of cross-namespace session IDOR in MCP and peer tools.)
21. **Codex/Telegram decision reconciliation & W4-5:** Should "Telegram：不接" be revisited (perhaps the "经在线家里机代发" proxy in T0-5 means something different)? For W4-5 seedHistory, should the offline forget-native-session signal and clear-after-accept be implemented, or is partial acceptable?
22. **Relay cost governance:** Are per-session/owner/model token budgets and provider circuit breakers required for Track 3, or explicitly out of scope for now?

---

## Appendix A — Traceability: raw findings → merged IDs

| Merged | Raw findings | Merged | Raw findings |
|---|---|---|---|
| S-01 | backlog-1, blindspots-2, redo-5 | S-19 | redo-8 |
| S-02 | blindspots-1 | S-20 | redo-7 |
| S-03 | backlog-3, backlog-10, backlog-15, blindspots-15, gap-7, backlog-5 (ledger) | S-21 | redo-12 |
| S-04 | redo-1, redo-2, redo-3, redo-4, backlog-7, blindspots-3 | S-22 | redo-17, blindspots-9 |
| S-05 | gap-2, blindspots-8 | S-23 | blindspots-7 |
| S-06 | gap-1, redo-15 | S-24 | blindspots-10 |
| S-07 | gap-3, backlog-9 | S-25 | redo-14 (+ gap-12/backlog-15 part) |
| S-08 | backlog-8, blindspots-4, redo-11 | S-26 | gap-12, backlog-15 |
| S-09 | backlog-2 | S-27 | gap-14 |
| S-10 | blindspots-5 | S-28 | backlog-13 |
| S-11 | blindspots-6 | S-29 | redo-16 |
| S-12 | backlog-4, gap-11 | S-30 | blindspots-13 |
| S-13 | gap-4, gap-13 | S-31 | blindspots-14 (+ gap-17 part) |
| S-14 | backlog-6, redo-6, redo-13, backlog-12, gap-15 | S-32 | blindspots-16 |
| S-15 | redo-10, blindspots-11, backlog-11, gap-10 | S-33 | gap-18, redo-21, redo-22, backlog-14, gap-6, blindspots-17 |
| S-16 | gap-5 | S-34 | gap-17 |
| S-17 | redo-9, gap-9 | S-35 | redo-19 |
| S-18 | redo-18, blindspots-12, gap-16, gap-8 | S-36 | redo-20 |

All 72 raw findings are accounted for: gap-1..18, redo-1..22, backlog-1..15, blindspots-1..17.

## Appendix B — Commit timeline around the audit (2026-12-29/30, +0800)

| Commit | Time (+0800) | Subject / relevance |
|---|---|---|
| `c4170cda` | 12-29 22:07 | W1 exact permission rules (fail-closed) — pre-plan-push commit |
| `39f21567` | 12-29 22:49 | Push the Berry 2.0 architecture plan to main (pre-anchor context) |
| `c2666813` | 12-29 23:16 | Gap-plan line-5 anchor ("最新锚点 23:00") |
| `5aea96e7` | 12-29 23:56 | Gap-plan §2 anchor (line 48 says 23:30 — itself stale) |
| `2da70774` | 12-30 00:36 | Finalize D1–D13 / A1–A6; last change to gap plan & redesign; Master Backlog baseline line 4 |
| `b876236e` | 00:48 | Master Backlog created with W6/W7 exit gates; T0-1/T0-2 closed; T0-7 draft with "both Macs latest sha" gate |
| `39e5650d` | 01:00 | Track 0: queued cancel, usage.thinking throttle, W0-ops alerts |
| `89c273c1` | 01:05 | T1-3 relay security pre-reqs; T1-4 bot-home flavor guard |
| `d9853410` | 01:12 | Wave 1: berry-domain kernel, protocol evolution |
| `e0978a24` | 01:17 | Wave 2/3: light `/snapshot`, drain-then-upgrade, PromptDedup |
| `a29d6c27` | 01:18 | Wave 4: berry-mcp registry + capability enforcement |
| `a0ef0131` | 01:23 | Wave 5/6: k2k3-1 clone fix, hub-sla.py, backlog update |
| `2bee1a7a` | 01:32 | Light snapshot trims (background/turns/usage) |
| `c9c1e68f` | 01:43 | Wire PromptDedup, D7 stall authority, berry-domain dependency |
| `86a2cbc9` | 01:47 | Migration 0035 session_checkpoints, `/api/v1/mcp/catalog`, CI cargo-audit |
| `60cee8a8` | 01:56 | Closure 5/6: Codex model relay (T3-A), fetch_snapshot_light |
| `d72d3eed` | 02:17 | `POST /api/v1/mcp` gateway, TurnEnded checkpoints, logout-all, codex_plan, kit facade |
| `5c42d78b` | 02:32 | claude_interactions split, L-11 answer cap, Web `?light=1`, T0-6/T0-7 rewritten (gates dropped) |
| `a788cf79` | 03:56 | Deep closure; **audit anchor**; D9 storage cleanup; devices_http split; Pi 0600 bearer file |
| `4a04f143` | 04:14:17 | Verification anchor; HandshakeState call sites; auth_http/codex_parse/acp_parse splits |
| `75b819aa` | 04:36:15 | MCP `notify` (8/14), fork_http split, Codex picker, `syncFromSnapshotLight` source |
| `ac6b8198` | 04:38:01 | **Wave 0/1/2 closure: `berry-testkit`, full `fold_delta` coverage, 4-end golden trace, `tool_semantics`, `checkpoint_test`, client turn-end tool close; master backlog "仍未做"** (synthesis re-anchor) |

*Full per-domain evidence and line references remain in `/tmp/berry-2.0-plan-review/{gap_plan,redo_design,backlog_consistency,blindspots}.md` and their `.verify.md` counterparts.*


---

# Completeness critique of the Berry 2.0 plan audit

Reviewed: `/tmp/berry-2.0-plan-review/SYNTHESIS.md` (mtime 04:50:09) and the four
domain reports plus their `.verify.md` counterparts (`gap_plan`, `redo_design`,
`backlog_consistency`, `blindspots`). Read-only; no repository or local-doc file
was modified. Independent spot-checks were run against `/Users/murongcheng/code/berry-bot`
(`rust-rewrite`) and the local knowledge base.

## 0. Anchor at the time this critique was written

| Time (+0800) | Commit | Note |
|---|---|---|
| 03:56:17 | `a788cf79` | Start anchor of all four domain reports |
| 04:14:17 | `4a04f143` | Verification anchor |
| 04:36:15 | `75b819aa` | Adds hub MCP `notify`, `fork_http.rs` split |
| 04:38:01 | `ac6b8198` | Synthesis re-anchor (Wave 0/1/2 closure) |
| 04:44:47 | `2feb1188` | **After synthesis anchor:** Wave 3 adapter module layout: four adapters moved to `src/adapters/<flavor>/`, A6 layout gate added, backlog Wave 3 row updated, "仍未做" adapters bullet removed |
| 04:47:35 | `c72886cd` | **After synthesis anchor:** Master Backlog baseline pinned to `2feb1188` (was `2da70774`); local KB copy re-synced at 04:47:34 |
| 04:55:30 | `0864e23a` | **Current HEAD:** extract `machines_http.rs` (http.rs 3847 lines, ratchet 4140→3880) and zero-warning cleanup |

Working tree at final read: clean (`git status --short` empty). At ~04:50 it
was dirty (modified `http.rs`, `lib.rs`, `ws.rs`, `architecture-limits.json`;
untracked `machines_http.rs`) — those changes became `0864e23a`. The worktree
is materialising commits while this audit is being written.

**Overall verdict of this critique: high-confidence, directionally right, but
drifting at the edges.** The synthesis's 36 merged findings survive independent
spot checks in substance (I re-verified the P0/P1 code claims listed in §4).
The problems are: (a) its publication anchor is already three commits stale and
one of its headline status claims (adapters not split) has been overtaken by
`2feb1188`; (b) it treats D1–D13/A1–A6 as the whole decision universe and misses
an earlier finalised decision set that conflicts with D3; (c) an ID collision
(A1–A6 gates vs A1–A6 decisions) and two same-day review documents are not
handled; (d) a few concrete factual slips (get_snapshot location, "zero hits",
dependency columns, auto-compact "unconditional", stall timing).

---

## 1. Missed angles (not wrong necessarily — not seen or under-specified by the audit)

### M-1. The audit's own anchor drifted during the audit; several "current" status claims are stale at HEAD
- Evidence: `git log`: `2feb1188` 04:44:47, `c72886cd` 04:47:35, `0864e23a` 04:55:30
  vs SYNTHESIS mtime 04:50:09. SYNTHESIS lines 14–16 call `ac6b8198` "current HEAD"
  and "worktree clean except the pre-existing untracked deploy `__pycache__`".
  A `git status --short` at ~04:50 listed ` M rust/crates/berry-hub/src/http.rs`,
  ` M rust/crates/berry-hub/src/lib.rs`, ` M rust/crates/berry-runner/src/ws.rs`,
  ` M rust/scripts/architecture-limits.json`, `?? rust/crates/berry-hub/src/machines_http.rs`.
- Consequence: S-03's "baseline `2da70774` is 17 behind" is resolved at HEAD (line 4
  now reads `2feb1188`); S-14's "no `src/adapters/`" and the credit paragraph listing
  "adapters directory split" in "仍未做" (SYNTHESIS:43) are stale; Wave 3 master backlog
  now includes "四适配器迁入 `berry-runner/src/adapters/{claude,codex,acp,pi}/`" (line 57)
  and A6 (`check-architecture.sh:8,202-217`, `architecture-constitution.md:111`).
- The audit was written at a cadence where parallel sessions commit every few
  minutes. The right fix is procedural: publish with "last verified at <sha>",
  re-check the top list in the same minute as publication, and treat any "no X"
  claim as conditional on that sha. (Verified, not inference, for the commit data.)

### M-2. The decision universe is larger than D1–D13 + A1–A6: the 12-29 evening dialogue-stability decisions conflict with D3
- `Berry-对话不稳全面复盘-2026-12-29.md:373-382` (§9.1, user-authorised "按最彻底、
  架构最好拍板") records six decisions: (1) default **idle-only** upgrade, forced is
  explicit and recorded, graceful drain as the upgrade procedure (`:377`, §4.2 `:280-281`);
  (2) offline/upgrade prompts accepted as durable 202 queue (`:378`); (3) no hard cap on
  long turns (`:379`); (4) DSH warm-process retention policy (`:380`); (5) **no one-time
  production data cleanup** until P1-1 (`:381`); (6) alert quota unchanged until phase/metrics
  (`:382`).
- The redesign itself repeats "自动升级默认 idle" at `Berry-2.0-Rust-架构重做方案-2026-12-29.md:151`.
- D3 (`Berry-2.0架构计划-2026-12-29.md:285`) says Runner upgrade default is
  **`drain-then-upgrade`** (stop dispatching new turns, wait for in-flight turns, then
  swap). That is not "idle only": a drain begins while turns are still running and
  queues new prompts; idle waits until no turn is active. The two are different
  defaults and neither doc says D3 supersedes §9.1 #1.
- None of the four domain reports or SYNTHESIS mention §9.1 at all; the synthesis
  proposes "implement D3/D4 literally" (S-05 Fix, SYNTHESIS:85) without noting the
  opposing recorded owner decision; the proposed Decision Ledger (SYNTHESIS:322, 403)
  is scoped to D1–D13/A1–A6, leaving the six §9.1 decisions untracked in every
  tracker (including "no one-time data cleanup" and "no hard cap on long turns").
- This is a genuine missed decision conflict, not a nit. (Verified from the three
  local plan docs; the mapping "which decision wins" is an open question for the owner.)

### M-3. `A1–A6` collides between L1 mechanical gates and architecture decisions; "zero hits" is literally wrong
- The constitution defines gates "A1–A6" (`rust/docs/architecture-constitution.md:100-111`;
  `rust/scripts/check-architecture.sh:3-8`: A1 deps, A2 web guard, A3 ratchet, A4 doc links,
  A5 single source, A6 adapter layout). The redesign defines **decisions** "A1–A6"
  (`Berry-2.0-Rust-架构重做方案-2026-12-29.md:283-292`: A1 protocol, A2 rollout/naming,
  A3 order, A4 MCP layering, A5 phase-out, A6 SLA).
- The Master Backlog does contain "A1–A5" (line 54), "A5" (lines 96, 99), "A6"
  (lines 57, 101) — as gate labels. SYNTHESIS:35 and 75 say "A1–A6 have zero hits" in
  the Master Backlog. That is a raw-string contradiction, and more importantly a
  Decision Ledger keyed on "A1–A6" will reference the wrong entity unless the ID
  spaces are renamed or prefixed (e.g. DEC-A1 vs GATE-A1).
- The four domain reports did not catch this either (they repeat "A1–A6 zero hits").
  (Verified by `git show HEAD:rust/docs/plans/berry-2.0-master-backlog.md | rg 'A[1-6]'`.)

### M-4. Another live client shadow state is missing from the §12.5 / Wave 5 retirement inventory: `web/src/lib/sessionLastSeen.ts`
- The file still holds the read-state/outbox state machine in the old Web shell:
  localStorage source of truth (`:62-95`), retry timer (`:262`), 5 s tell throttle
  (`:31-32`), cross-tab `storage` listener (`:432-437`) — 22 KB, 20 KB of tests,
  modified 12-29 08:09.
- `Berry-对话未读点了未读-已读确认409与版本号步进-2026-12-29.md:134-139` (§5
  "架构层还欠的（后续）") explicitly says the outbox persistence/scheduling should
  eventually move into `berry-client-core` and be persisted in IndexedDB; the shell
  should only trigger/project. That is the same gap S-18 describes for `sendOutbox.ts`
  and D9, but the audit lists only `sendOutbox.ts`, `message-window-store.ts`,
  `reducerTimeline.ts`, React Query, api client and facade (SYNTHESIS:152, 265), and
  never names `sessionLastSeen.ts`.
- Inference (not proven by running the app): this is a live write path for outbox and
  read-state in core mode, so D9 ("立即停写 ... session/outbox") and the Wave 5
  "no shadow state" exit cannot be declared without retiring or assimilating it.
  (File contents verified; effect on D9 follows from that.)

### M-5. Two same-day reviews in the same folder were left out of the companion scope
- `Berry-对话总是断-中枢重启与启动prune风暴-2026-12-29.md` (9.8 KB) and
  `Berry-对话未读点了未读-已读确认409与版本号步进-2026-12-29.md` (13 KB) are not
  in SYNTHESIS's scope (line 3 lists `Berry-近两日…`, `Berry-对话不稳…`,
  `Berry-Rust切流记录…`, `未完成事项聚合输入…`). `blindspots.md:10` lists the first
  one but only as a lead.
- The unread-409 review has explicit residual items (§5 `:134-143`): outbox state
  machine still in the old shell (M-4); the merge of "message seq" with event seq
  deferred to timeline single-cursor (M7.4); and the read-state rule owner is now in
  Rust. The prune-storm review has a residual slow SQL (hourly prune candidate
  SELECT, `:109`) and an observation item.
- None of these residuals has a row or disposition in the audit. They are smaller than
  S-18/S-23 but are exactly the "unowned residual" class the audit complains about.

### M-6. Docs-governance blind spots: the link gate does not include the stale docs and silently skips missing files
- `check-architecture.sh` A4's `DOC_FILES` (`:268-277`) has 8 entries: `AGENTS.md`,
  `rust/docs/README.md`, `architecture-constitution.md`, `development.md`, `pitfalls.md`,
  the three plans. It does **not** include `rust/docs/architecture.md`,
  `rust/docs/protocol-v1.md`, `rust/deploy/README.md` or `docs/README.md` — the very
  docs S-28 shows are stale. It also `continue`s when a listed file does not exist
  (`:282-283`), so a moved/renamed document passes silently.
- `AGENTS.md:32` repeats the unreproducible "全仓库 141 份文档唯一归口 Backlog"
  claim; `AGENTS.md:34` labels `berry-2.0-rust-redesign.md` as "**Berry 2.0 架构计划**"
  (copy-paste of line 33's label).
- At HEAD (`0864e23a`) the Master Backlog still says "http.rs 棘轮收紧 `4750→4730`"
  (line 57) while `rust/scripts/architecture-limits.json:8` is `3880`; the audit's
  S-28/S-33 checks mention stale docs but not this gate-scope / copy-paste problem.
- These are concrete additions to S-28/S-33, not re-statements. (Verified.)

### M-7. "Directory split" is not the Wave 3 exit condition; A6 checks existence, not modularisation
- `2feb1188` is essentially `git mv` + re-exports + A6 presence check:
  `adapters/acp/mod.rs` 6006 total lines, `codex/mod.rs` 5350, `claude/mod.rs` 3540,
  `pi/mod.rs` 2001; `kit/mod.rs` is still 17 lines of `pub use`; caps in
  `architecture-limits.json` are unchanged for the moved files (e.g. acp 5060
  production lines; codex 5360; claude 3560) and no shared frame decoder exists.
- The redesign Wave 3 exit text (`redesign:274`: "6000 行巨石文件拆解达标（棘轮收紧）")
  is therefore still unmet; A6 only checks file placement.
- SYNTHESIS's S-14 fix wording ("complete adapters directory split and shared frame
  decoders or change DoD") should be re-read at HEAD: directory split is done, the
  substantive part (shared decoders / genuine decomposition) is not. (Verified by
  `ls`/`wc -l`/`git show --stat 2feb1188`.)

### M-8. Minor missed items
- `owner-N` references in the gap plan (e.g. D3 owner-3, D4 owner-8, W0-ops owner-6/13)
  resolve only via `/tmp/berry-event-research-2/owner_items.md`; the plan set and audit
  never define them, so a reader of the canonical repo docs cannot resolve the owner.
- The gap plan's §8 mapping `owner-1/2/6/7/13/4/5 → W0-ops` (local plan `:307`) does
  not say what any owner item is.
- Migration numbering has a pre-existing gap (`0023` absent; `check-migrations.sh:93-96`
  treats gaps as non-fatal). Not a defect, but "migrations 0001–0035" in the audit
  should be read as "highest 0035; 0023 missing".
- `deploy __pycache__` reference in SYNTHESIS line 16/18 was already stale when read
  (git status clean/other files; no untracked `deploy` entry shown at 04:58).

---

## 2. Overclaims / factual inaccuracies in SYNTHESIS (verified against HEAD/commits)

| # | SYNTHESIS claim | What is true at HEAD / at cited commit | Severity |
|---|---|---|---|
| O-1 | "current HEAD `ac6b8198`" (line 14), findings re-anchored there | HEAD is `0864e23a` (04:55:30); `2feb1188`, `c72886cd`, `0864e23a` landed after; see §0 | Material for publication; minor for finding substance |
| O-2 | "`master-backlog` baseline `2da70774` is 14/17 commits behind (line 75)" and "baseline … stale" (S-03) | At HEAD `master-backlog:4` is `2feb1188` (commit `c72886cd` at 04:47:35); baseline issue is fixed | Stale sub-claim; "141" still valid |
| O-3 | S-14 "no `src/adapters/`" / "adapters not split" (lines 128-130); coverage row 15; "W3 partial … add adapters rows" | `2feb1188` landed `src/adapters/{claude,codex,acp,pi}/` and A6; the backlog's "仍未做" removed the adapters bullet. Residual is monolith size / shared decoders / kit shim, not missing directory | Stale; narrow the wording |
| O-4 | "worktree clean except the pre-existing untracked `deploy __pycache__`" (lines 16, 18, 299) | At ~04:50: four modified files + untracked `machines_http.rs`; committed at 04:55:30 as `0864e23a`; then clean. `git status` does not list `deploy __pycache__` | Stale snapshot claim |
| O-5 | "Master Backlog mentions only D1, D7, D12; … A1–A6 have zero hits" (lines 35, 75) | `master-backlog:54,57,96,99,101` contain A1–A5/A5/A6 as L1 gate names; no decision A1–A6 occurrences. Also the text ignores the gate/decision ID collision (M-3) | Wrong literal claim + missed collision |
| O-6 | Light snapshot "`http.rs:3973-4076` (at `4a04f143`; later moved to `fork_http.rs`)" (S-08 line 100, S-21 line 167) | `get_snapshot` stayed in `http.rs`: `http.rs:3751` at `75b819aa`/`ac6b8198`, `:3744` at HEAD; `fork_http.rs` has only fork/rewind/message_cut routes | Wrong attribution (e.g. if someone opens fork_http.rs) |
| O-7 | "No owner/capacity/dependency columns" (S-03, line 75) | Track overview has a `依赖` column (`master-backlog:13-19`); per-row dependencies/owner/capacity are missing | Minor overstatement |
| O-8 | "auto-compact is unconditional constant 900000" (S-26, line 192) | `model_launch.rs:133-143` and `adapters/claude/mod.rs:2824-2836` let machine `settings.json` env or process env override; fallback is 900000. Not model-catalog-derived is the accurate part | Minor wording |
| O-9 | S-06 "runner emits at ~3 min and hub (default 6 min) ~5 min later" (line 90) | Hub `turn_notices.rs:1-16,145-171` and protocol `turn_notices.rs:9-15` share a combined count and code; the runner's 3-min notice sets `sessions.last_event_at` (`store/events.rs:426-430`), so hub `due()` at t=6m sees silent=3m and does NOT fire on its 6-min first threshold. Its first-threshold is bypassed; both sides are next due at ~t=8m (repeat 5m from the 3m line) and can race there. "Double notices" is a repeat-boundary race/bypass, not two first notices | Imprecise mechanism; fix recommendation unaffected |
| O-10 | S-12 "human `http.rs` ratchet 4360" (line 291) | At HEAD ratchet is 3880 (`architecture-limits.json:8`, commit `0864e23a`); Master Backlog line 57 still says 4750→4730 | Stale number, and backlog itself is stale |
| O-11 | "Merged: 36 findings … deduped from 72 raw findings"; Appendix A "all 72 raw findings are accounted for" | Literally true as coverage; however several raw IDs are cross-referenced in more than one merged row with "(part)" (e.g. `blindspots-3` S-04 & S-25, `gap-12`/`backlog-15` S-25 & S-26, `gap-17` S-31 & S-34, `backlog-5` S-03 & S-13 prose), so the map is a covering, not a partition. Fine if labelled | Minor presentation |
| O-12 | "S-01 `require_client` (`http.rs:278-283`)" | At HEAD (0864e23a) `require_client` is `http.rs:270-275`/`277-282`; line drift only. `mcp_http.rs` lines cited remain right | Line drift |
| O-13 | "Worktree clean … local KB master backlog re-synced at 04:40" | Local copy mtime 04:47:34 matches repo HEAD file (diff empty). Correct, but superseded (still identical) | none |

Note: these do not refute the 36 findings. The P0/P1 substance was independently
re-verified (see §4).

---

## 3. Unverified claims (accepted by the audit as facts or left as open; cannot be established from the repo)

1. **Production state claims in the Master Backlog**: `telegram.configured=true` and
   Telegram wired in production `/etc/berry/hub.env` (S-07); `hub-sla.py` installed at
   `/usr/local/sbin/berry-hub-sla` and "实测全绿" (S-22); both Macs on
   `20261230-berry-2.0-final` / "家里机 staged" (S-12); "已上线" for Waves 2–4.
   No repo or local record after 12-29 23:21 confirms any of these. The audit flags
   them as open questions (good), but they remain unverified, and the D1/Telegram case
   has a contrary written record (`Berry-Rust切流记录…:1875`, "Telegram：不接";
   `未完成事项聚合输入…:62`).
2. **The 12-28 restore drill** (`PASS 11 项 / 55 s`, backup `berry-20261228-162726`,
   306 MB, `_sqlx_migrations` max 21) exists only in the local cutover record
   (`Berry-Rust切流记录-2026-12-27.md:1567-1569`) and is not reproducible from repo.
   It covers MySQL + blobs + migrations + row counts + a temporary hub `/health`;
   it predates migrations 0022→0035 and does not test empty-host rebuild or runner
   reconnect (the audit says this). It is also not re-run by the audit (hard rule).
3. **Capacity/disk numbers** (hub 49% of 80 GB / 40 GB free on 12-28; `session_events`
   1.1 GB + 694 MB indexes, messages 140 MB; prune storm) come from local notes,
   are time-sensitive, and no live measurement was possible.
4. **Narwhal/SG asset facts** (UK ISP expiry 2026-12-25, $0.11 balance, SG auto-renew
   ON, `servers.json` line numbers) are from the local `servers.json`, not from the
   provider's API.
5. **Test/CI counts and "green" assertions** in the plans/docs (`cargo test -p
   berry-testkit` 9 green, 303 runner lib tests, 4+2+3+2 golden tests, 36 hub targets,
   `mcp_gateway` tests, etc.) were not run; all audit statements about them are static.
   The 51 "confirmed" verdicts are confirmed by reading committed code, not by
   executing it. (The audit says this globally; it limits confidence in the "tests
   certify flaw" statements only in the sense that the flaw is in the test design, not
   in its pass/fail state.)
6. **"No prompt-injection/exfiltration threat model anywhere"** (S-02) is a scoped grep
   negative over the repo plans and seven local docs; docs outside that set (e.g.
   `docs/privacy.md`, old `docs/guide/*`, other local research files) were not all
   exhaustively checked. One local design doc does call peer reads a "privacy/exfil
   boundary" (`Berry-MCP统一强工具面设计-2026-12-29.md:174`), so the claim "no mention
   anywhere" should stay scoped to "no threat model".
7. **Absence-of-evidence claims**: "no production caller" (`/api/v1/mcp`), "no deploy
   receipt", "no runtime usage in other worktrees" are grep/git-based over this repo
   plus the local record ending 23:21. Undocumented deployments or external callers
   cannot be ruled out (the audit notes medium confidence for such claims).
8. **"141 份文档"**: the audit itself finds the count unreproducible; `AGENTS.md:32`
   still asserts it. No file list exists.
9. **Dialogue-stability production observations** (125 s turn endings, 9,534 thinking
   events / 2 h 46 m without text, 68 min without a stall notice, 176-min queued
   prompt) are cited as the rationale for D7/W5-3; they were not re-measured at HEAD
   and several were addressed by commits already in the repo (`10db730d` etc.).
10. **Runtime stall behavior**: the audit's runner-vs-hub notice analysis is static.
    Whether current production config (env values on both Macs, wall-clock skew)
    produces duplicates is unobserved; no build/test was run (hard rule).
11. **Timeliness of worktree/HEAD**: any statement about "current HEAD" in SYNTHESIS
    (or in this critique) is true only for the commit read; the repo is changing
    every few minutes. At final read, HEAD = `0864e23a`, clean.

---

## 4. Independent spot-checks that passed (confidence anchors)

These were re-read by me at `0864e23a` (or at the stated commit) and corroborate
SYNTHESIS:

- **S-01 (P0)**: `mcp_http.rs:85-95` (`parse_session_kind` from header),
  `:106` `require_client`, `:115` `"protocolVersion":"2024-11-05"`,
  `:172-183` `x-berry-approval-granted`, `:189-193` `x-berry-session-id`,
  `:196-256` `change_title` → unscoped `get_session`/`set_session_title`,
  `:334-356` `goal` → unscoped `get_session_state`, `:417-445` `session_job` →
  `list_session_tasks`; `:357-392` `notify` → `Sinks::All`; `:476` catch-all
  `tool_route_delegated`. `require_client` (`http.rs:270-282`) only refuses
  `session-tools`; `auth.rs:207,211,310` `bot-tools`/`session-tools`/`is_bot_tools`;
  `tests/mcp_gateway.rs:23,37,59` uses `CLIENT_TOKEN` + self-set headers, no negative
  header/authz test. `rg api/v1/mcp` in runner/client-core/web: none.
- **S-04**: `rg fold_delta` → only `effects.rs:86` (inside `SessionCheckpoint::apply`),
  tests, and `berry-testkit/src/trace.rs`; `SessionCheckpoint::apply` (`effects.rs:83-97`)
  keeps only `UpdateTurnLifecycle` + `AdvanceContentRevision`; migrations end at
  `0035`; no `outbox` in migrations; `rebuild_session_state` at `session_state.rs:416`.
- **S-05**: `hub-swap.sh` 324 lines, no window guard (`rg window|override` empty;
  ledger at `:28,38`); `deploy-runner.sh:35`, `publish-runner-build.sh:20`,
  `runner_builds.rs:563` default `resume`; `runner_builds.rs:911-940` idle/soak;
  `prod-smoke.py` referenced only in docs/README, no code call from `deploy-hub.sh`.
- **S-06/S-07**: `turn_notices.rs:59,159` reads `session.last_event_at`; `sessions`
  update at `store/events.rs:426-430` on every append; `DEFAULT_HUB_TURN_STALL_MS=360_000`
  (`hub/config.rs:60,532-534`); `DEFAULT_TURN_STALL_MS=0` (`runner/config.rs:555`) while
  `TurnRunner::new` sets `turn_stall: Some(STALL_FIRST)` (`turn.rs:284`) and `ws.rs:2129-2134`
  only overrides when config > 0; `alerts.rs:30` `RUNNER_OFFLINE_MS = 2*60*1000`;
  `ws_runner.rs:244` silence_limit 45 s; `session_tools.rs:126` `Sinks::All`;
  `alerts.rs` has exactly 5 conditions (`offline_runners`, `prompts_never_taken`,
  `unpaired_turns`, `ingestion_lag`, `http_5xx`).
- **S-08**: wasm pkg 4,802,972 B raw, 951,718 B gzip (-6), last commit `9686a92a`;
  no commits in `2da70774..HEAD` touch pkg; `deploy-web.sh:62` only tsc+vite;
  `rust-check.yml:63-64` only `cargo check --target wasm32`; Web `transport.ts:348,564`
  accepts `light` but no `light:true` caller; `config.ts` uses `rust|on|old|off`.
- **S-15**: `0033_session_tool_records.sql:10-12` old `tools` neither read nor written,
  `:16` `call_id VARCHAR(191)`, `:20` PK; `0035_session_checkpoints.sql` is checkpoints;
  `0033` DDL one-way, no dual-write/reconcile in repo. (Production rehearsal of 0033
  is recorded at `Berry-Rust切流记录…:2305-2312`; that part is verified history, and
  it shows a production apply at 12-29 12:09, which the audit does not contradict.)
- **S-16**: `records.rs:1030-1081` `merge_update` overwrites `input_tokens` /
  `output_tokens` / `total_tokens` whenever any provider number/cost/model_usage/
  cumulative is present (`:1059-1063`); callers `projection.rs:759`, `client-core/state.rs:1363`.
- **S-17**: `rg "serde\(other\)"` → exactly 3 (`event.rs:65`, `event.rs:649`,
  `records.rs:92`); enums `Channel`/`Origin`/`ToolStatus`/`GoalStatus` have no other.
- **S-19**: `berry-domain/src/handshake.rs:20-33` (no `ReconcilingTurns`), `:78-129`
  (`HelloReceived` only from `Connecting`; `HelloAcked` never produced; `Closed` not
  handled; actions returned); `ws_runner.rs:325,583,812` discards with `let _ =`;
  `PromptSubmitted` not fed; `runner_handshakes` only written (`state.rs:334,428,519`).
- **S-22**: `hub-sla.py` = 93 lines; default OK from `/health`; only token/mysql args
  add checks; not installed by `install-self-heal.sh` (which installs watch/backup/alert timers).
- **S-27/S-33**: local KB plan copies are byte-identical to repo, with 4 / 8 / 6 broken
  relative links (checked with the same regex); `rust/docs/README.md:3` still says
  snapshot `c2666813`; `rust/README.md:18-27` lists 9 crates while `rust/crates` has
  13; `rust/README.md:27` says no berry-testkit crate (false); line 19 migrations 0001–0009.
- **S-28/S-34**: `BERRY_TEST_REQUIRED_DB` at `architecture-plan:270`; actual env
  `BERRY_TEST_REQUIRE_DB` (`check.sh:8,40,44,194`); `rust-check.yml:76-77` audit-check
  `continue-on-error: true`; `check.sh` no wasm pkg gate.
- **S-26**: `355b2cee` touches 4 files (+34/-8), no tests; `forget_seed` at
  `session_ops.rs:427-432` called from `ws_runner.rs:1259`; `api-version`/`--version`
  probing absent; auto-compact default 900000 (with machine/env override; see O-8).
- **S-10**: `bots.rs:116` 7-day TTL; `bot-tools` (`auth.rs:207`) passes `require_client`;
  Codex `-c mcp_servers.berry.env.*` at `adapters/codex/mod.rs:4639-4641`; `logout-all`
  revokes `subject_kind='user'` only (`store/auth.rs:320`).
- **Counts**: 4 domain reports raw = 72 (gap 18, redo 22, backlog 15, blindspots 17);
  verdict tables give 51 confirmed / 21 adjusted / 0 refuted; merged 36 = 2 P0 + 14 P1
  + 18 P2 + 2 P3. Matches.
- **Source records**: Telegram 12-28 23:50 decision at cutover `:1875`; aggregation
  `:62`; restore drill §47 at `:1567-1569`; production dump/0033 at `:2305-2312`.
  (`Berry-Rust切流记录-2026-12-27.md` ends at line ~2616, 12-29 23:21.)

---

## 5. Confidence assessment

| Area | Confidence | Why |
|---|---|---|
| P0 security findings (S-01, S-02) | **High (static)** | Direct code reads at multiple commits; lines re-verified at HEAD; behavior is evident from handler code and tests. No runtime test; any latent/exploited status depends on deployment (no caller found). |
| P1/P2 code-state findings (S-04…S-36) | **High (static)**, with wording-level caveats above | All spot-checked claims held; caveats are in O-1..O-13, plus line drift from splits. |
| "Current HEAD" / status snapshot | **Low as published; medium after re-anchor** | HEAD moved three times after the anchor (2feb1188, c72886cd, 0864e23a); 3 claims already stale. Any published "current" claim should pin sha. |
| Production claims (Telegram, hub-sla installed, runner builds, "已上线") | **Low** | Repo cannot verify; local records are contradictory for Telegram; open questions are appropriate but unresolved. |
| Backup/DR drill facts | **Medium** | Written local record §47 is specific (11 PASS / 55 s) but not reproducible here and predates current schema. |
| Decision completeness | **Medium** | D1–D13/A1–A6 coverage is thorough, but missing §9.1 decisions (M-2), A1–A6 collision (M-3), and unowned residuals (M-4/M-5) reduce confidence that the "decision ledger" would be complete. |
| Domain-report accuracy / dedup | **High** | Verify corrections were propagated correctly; raw-verdict counts match; only minor cross-referencing and ID-collision issues. |
| Fix recommendations / sequencing | **Medium-high** | Sound in general; some conflict with prior decisions (D3 vs idle-only; "complete adapters directory split" now partly done) and some omit new residuals (M-1…M-7). |

**Bottom line:** the synthesis is a strong, directionally correct audit whose
substance should be kept, but it must not be republished as-is against the current
HEAD. Add M-1 (re-anchor to 0864e23a and downgrade the adapters/baseline/worktree
claims), M-2 (reconcile D3 with the idle-only decision or explicitly supersede it,
and add §9.1 to the decision ledger), M-3 (rename/prefix A1–A6), M-4 (add
`sessionLastSeen.ts` to D9/§12.5), M-5 (add the two omitted reviews' residuals),
M-6 (fix A4 scope/skip-missing and AGENTS.md:32/34), and M-7 (restate Wave 3
residual as shared decoders/modularisation). Its remaining unverified claims are
correctly flagged as open questions and should stay that way until production
receipts exist.

## 6. Concrete amendments to SYNTHESIS (short list)

1. Header/anchor table: replace "current HEAD `ac6b8198`" with `0864e23a` and add
   `2feb1188`, `c72886cd`, `0864e23a`; state "last verified at 0864e23a". Restore the
   "worktree clean" sentence only after re-checking `git status`.
2. S-03: delete "baseline `2da70774` is 14/17 behind" (fixed at `c72886cd`); keep the
   "141" point; change "no dependency columns" to "no per-row owner/acceptance/
   dependency columns (track-level 依赖 column exists)".
3. S-14 / coverage row 15 / §5.3: rewrite residual from "no `src/adapters/`" to
   "directory split + A6 landed (`2feb1188`), but files remain 6006/5350/3540/2001
   lines, kit is 17-line re-export, no shared frame decoders; Wave 3 '6000 行拆解'
   exit unmet".
4. S-08/S-21: remove "later moved to `fork_http.rs`"; `get_snapshot` is `http.rs:3751`
   at `ac6b8198`, `:3744` at HEAD. Add that the `fork_http` split only moved
   fork/rewind routes.
5. S-06: replace "hub ~5 min later" with the exact mechanism: runner's notice resets
   `sessions.last_event_at` and increments shared `turn_stall_notices`; hub's
   first threshold is bypassed, both sides are due at ~8 min and can race; hub
   `append_hub_event` does not notify/push.
6. S-26: "fixed default 900000, overridable by machine settings/process env
   (`model_launch.rs:133-143`), not catalog-derived".
7. S-35/S-33: add "A1–A6 is used for both L1 gates and design decisions; rename one".
8. Decision ledger: add the six §9.1 dialogue-stability decisions and the D3
   contradiction; ask owner which default wins.
9. S-18: add `sessionLastSeen.ts` (localStorage outbox/read-state, retry timer,
   cross-tab storage listener) to shadow-state inventory and §12.5.
10. S-28/S-33: A4 checks only 8 docs and skips missing files
    (`check-architecture.sh:268-277,282-283`); add `architecture.md`/`protocol-v1.md`
    to the gate or report their link status; note `AGENTS.md:32` repeats 141 and
    `AGENTS.md:34` mislabels redesign; note master backlog:57 ratchet text stale
    (actual 3880 at `0864e23a`).
11. Add the two omitted 12-29 reviews as companion documents and trace their
    residuals (outbox state machine, M7.4 timeline merge, hourly prune slow SQL).
12. Traceability: label multi-referenced raw IDs as "covering (part)" instead of a
    partition.

*End of critique.*
