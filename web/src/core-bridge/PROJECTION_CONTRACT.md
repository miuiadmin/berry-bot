# Core bridge projection contract (K1-3)

> Rule: **桥接不得自行近似协议字段（the bridge must not approximate a protocol field）.**
> A legacy field the old Web reads is either the protocol field itself (mapped
> one-to-one, under its legacy name and shape) or a legacy-only derived value
> (todos, background list, prompt wait…). When the value the old shell needs
> does not exist in the protocol yet, it is **added to the protocol** (DTO
> field / endpoint), not re-derived in the bridge from an older, similar
> field. `scripts/check-pitfalls.ts` rule `no-bridge-protocol-approximation`
> fails CI on the retired shapes (see the end of this file).

All paths are under `web/src/core-bridge/`.

## Protocol fields the bridge reads (not approximates)

| Legacy field | Protocol source | Rule in `projections.ts` | Test |
|---|---|---|---|
| `SessionSummary.lastUserMessageAt` | `SessionDto.lastUserMessageAt` (protocol-v1 §15.3; migration 0021) | `dto.lastUserMessageAt ?? undefined` — never `updatedAt` / `lastEventAt` | `projections.test.ts` “carries the hub lastUserMessageAt as the list ordering clock, never lastEventAt” |
| `contentRevision`, `session.seq` | `SessionDto.transcriptSeq` (§15.3 / §19.3; migration 0017) | `min(lastSeq || view.lastSeq, transcriptSeq)`; an older hub without `transcriptSeq` falls back to the head | `projections.test.ts` “takes the content revision from the last transcript row seen…” + K1-3 block |
| `readState.readRevision` | `SessionDto.lastReadSeq` (§19.4) | `dto.lastReadSeq ?? 0` | `projections.test.ts` K1-3 block; `bridge.test.ts` read-state list fallback |
| `readState.manualUnread` | `SessionDto.manualUnread` (§19.4; migration 0018) | `dto.manualUnread === true` | `projections.test.ts` K1-3 block |
| `readState.version` | `SessionDto.readStateVersion` (§19.4) | `dto.readStateVersion`; fallback `epoch * 1e9 + lastReadSeq` only when the hub states no version | `projections.test.ts` K1-3 block; `bridge.test.ts` |
| `SessionSummary.unreadCount` / list item `unreadCount` | `SessionDto.unreadCount` (§15.3) | `dto.unreadCount ?? 0` | `projections.test.ts` K1-3 block |
| `active` | `SessionDto.availability` (§19.3) | `availability.state === 'ready'`; inference from `thinking`/online machines only when the hub states no availability | `projections.test.ts` “availability: the hub decides whether a session is attached” |
| `thinking` | `SessionDto.thinking` + `activeTurnId` (§19.3) | hub’s `thinking`/`activeTurn*`; view only when it read further in the same epoch | `projections.test.ts` “lets whichever of the DTO and the view read further…” |
| `activeAt`, `activeTurnStartedAt` | `SessionDto.activeTurnStartedAt` (§19.3) | from the active turn | `projections.test.ts` “a row of a session that was never opened says from the hub DTO alone whether it is running” |
| `globalPinned` | `metadata.globalPinned` (protocol-v1 §19.3; mirrored by column `global_pinned`, migration 0026) | `dto.globalPinned === true` from `metadata` | `projections.test.ts` “keeps the two pin scopes apart…” |
| `pinned`, `pinnedAt`, `titleLocked`, `permissionMode`, `interactionMode` | same-named `SessionDto` fields (§12 / §15) | direct | `projections.test.ts` “projects DTO + SessionView + context…” |
| `modelReasoningEffort` / `effort` | `metadata.modelReasoningEffort` / `metadata.effort` (§19.3; column `reasoning_effort` mirrors) | `sessionEfforts` reads both names | `projections.test.ts` “reads the session's reasoning level under the name each flavor's picker reads” |
| `updatedAt` | `SessionDto.lastEventAt ?? SessionDto.updatedAt` | direct | `projections.test.ts` “falls back to the usage model…” |
| `contentRevision` on a live event row | event’s `seq` (journal `(epoch, seq)`) | `events.ts` `emitReceived` | `events.test.ts` |
| timeline page rows (message / toolCall → `tool-call:` / toolResult → `tool-result:` + `image:` / reasoning → `live-stream:`) | `GET /api/v1/sessions/{id}/timeline` rows (§20; migration 0024) | `facade.ts` `legacyRowsFromTimeline`; no `/messages` or `/transcript` second read | `facade.test.ts` messages-pagination block; `timeline-invariants.test.ts` |
| paging cursors `nextBefore*` / `nextAfter*` / `snapshotHead*` | timeline `nextBefore` / `nextAfter` / `head` (`epoch:seq`, §20) | `facade.ts` `getMessagesHandler` maps them; `nextBeforeAt` clamped to the requested `beforeAt` so the old window’s `(at, seq)` compare stays monotonic | `facade.test.ts`; `timeline-invariants.test.ts` |

## Legacy-only derived fields (allowed to be computed)

These shapes exist **only** in the old shell; they are built from protocol
records, not from older approximations of a protocol field:

- `todos` / `todoProgress` ← `SessionView.plan.entries`
- `backgroundTaskCount` / `backgroundTasks` ← `SessionView.background`
- `pendingRequests*` / `agentState.requests` ← `SessionView.pendingPermissions` + `questions`
- `promptWait` ← `SessionView.waiting`
- `metadata.lifecycleState` ← `SessionDto.status` (`archived`) / active turn (`running` / `idle`)
- `metadataVersion` / `agentStateVersion` / `todosUpdatedAt` — legacy version stamps
  (`dto.updatedAt` / `dto.lastSeq` / `0`), read by old components only.

## Retired approximations (must not come back — enforced by the lint rule)

| Retired | Replaced by |
|---|---|
| `lastUserMessageAt = updatedAt` (or `lastEventAt`) | `SessionDto.lastUserMessageAt` |
| `contentRevision = lastSeq` | `SessionDto.transcriptSeq` |
| `readState.version = lastReadSeq` / no version | `SessionDto.readStateVersion` (+ `manualUnread`) |
| `active` = `thinking` / online machine inference always | `SessionDto.availability` (inference only when absent) |
| `BEFORE_ANY_SEQ` cursor sentinel + two-request page (`/messages` + `/transcript` merged in the bridge) | `GET /api/v1/sessions/{id}/timeline` single `(epoch, seq)` cursor (M7.4) |

## Lint

`scripts/check-pitfalls.ts` → rule `no-bridge-protocol-approximation`
(scans `web/src/core-bridge/**`, tests excluded):

- the `BEFORE_ANY_SEQ` sentinel;
- `lastUserMessageAt` assigned from `updatedAt` / `lastEventAt` / `createdAt`;
- `contentRevision` assigned from `.lastSeq`.

Its tests live in `scripts/check-pitfalls.test.ts`; `bun run check:pitfalls`
runs it in CI next to the other pitfall rules.
