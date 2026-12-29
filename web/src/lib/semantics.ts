/**
 * Berry Core wasm shared semantics (K1-1 / K1-2).
 *
 * The predicates lived in TS (`sessionListOrder.ts`, `sessionAttention.ts`,
 * `sessionInProgress.ts`, `shared/sessionOrder.ts` and the job predicates) are
 * owned by Rust (`berry-protocol::session_order` / `session_attention`, pinned
 * by the golden fixtures). Once the Berry Core wasm module is loaded, its
 * exports are registered here and the shell modules call them; before that —
 * and in unit tests — each module keeps its TS implementation, which the
 * same golden fixtures hold to the Rust answers.
 */

import type { SessionSummary } from '@/types/api'
import { getSessionTitle } from '@/lib/sessionTitle'
import { getWorktreeSessionLabel } from '@/lib/sessionWorktreeLabel'

export interface WasmSemantics {
    /** Sort session rows; `mode` is `summary` | `last-message` | `created`. */
    sortSessionsJson(sessionsJson: string, mode: string, activeFirst: boolean): string
    /** `{unread, attention}` for one row. */
    sessionAttentionJson(
        summaryJson: string,
        lastSeenAt: number,
        manualUnreadGiven: boolean,
        manualUnreadAt: number | null,
        tailFollowed: boolean
    ): string
    /** `live` | `stale` | `none` | null. */
    sessionJobStateJson(summaryJson: string, now: number | null | undefined): string | null
    /** `live` | `stale` | `none` | null for a bare job row. */
    attachedJobClaimJson(jobJson: string, now: number | null | undefined): string | null
    /** Every in-progress boolean of a row at `now`. */
    sessionInProgressJson(summaryJson: string, now: number): string
    /** Row ids kept by the sidebar list rules (K1-2 `session_list`). */
    deduplicateSessionsJson?(rowsJson: string, selected?: string | null): string
    prepareSidebarSessionsJson?(rowsJson: string, selected?: string | null): string
    filterSessionsStatusJson?(rowsJson: string, status: string, selected?: string | null): string
    filterWorkingSessionsJson?(rowsJson: string, selected?: string | null): string
    sessionDedupKeyJson?(rowJson: string): string | null | undefined
    sessionShouldShowJson?(rowJson: string, selected?: string | null): boolean
    sessionIsStubJson?(rowJson: string): boolean
    bucketRunningSessionsJson?(rowsJson: string, mode: string, now: number): string
    /** Session-list search relevance index (`{matchedIds, scores}`). */
    sessionSearchIndexJson?(rowsJson: string, query: string): string
    /** Whether one row matches a search query. */
    sessionSearchMatchesJson?(rowJson: string, query: string): boolean
    /** Directory groups (K1-2 `groupSessionsByDirectory`) as JSON. */
    groupSessionsJson?(rowsJson: string, sort: string, activeFirst: boolean, archivingJson: string, reopeningJson: string): string
    /** Machine groups (K1-2 `groupByMachine`) from directory groups as JSON. */
    groupSessionMachinesJson?(groupsJson: string): string
    /** Shared read-state semantics (`berry_protocol::read_state`). */
    mergeReadStateJson?(currentJson: string | null, incomingJson: string): string
    readStateEffectiveJson?(serverJson: string, pendingJson: string | null): string
    rebaseQueuedReadIntentJson?(queuedJson: string, inFlightJson: string, responseJson: string): string
    readIntentAfterConflictJson?(
        rejectedJson: string,
        authoritativeJson: string,
        restoreJson: string | null,
        attempts: number
    ): string | null
    ackReadStateJson?(currentJson: string, readRevision: number, expectedVersion: number | null): string
}

let wasmSemantics: WasmSemantics | null = null

/** Register the loaded wasm module's exports (no-op for modules without them). */
export function registerWasmSemantics(mod: unknown): void {
    if (!mod || typeof mod !== 'object') return
    const candidate = mod as Partial<WasmSemantics>
    if (
        typeof candidate.sortSessionsJson !== 'function'
        || typeof candidate.sessionAttentionJson !== 'function'
        || typeof candidate.sessionJobStateJson !== 'function'
        || typeof candidate.sessionInProgressJson !== 'function'
    ) {
        return
    }
    wasmSemantics = candidate as WasmSemantics
}

export function getWasmSemantics(): WasmSemantics | null {
    return wasmSemantics
}

/** Test hook: forget the registered wasm module. */
export function resetWasmSemantics(): void {
    wasmSemantics = null
}

/** The slim row fields the shared predicates read; cached per summary object. */
const summaryPayloads = new WeakMap<object, string>()

export function attentionSummaryJson(summary: SessionSummary): string {
    const cached = summaryPayloads.get(summary as unknown as object)
    if (cached !== undefined) return cached
    const raw = summary as unknown as Record<string, unknown>
    const metadata = summary.metadata as unknown as Record<string, unknown> | null | undefined
    const readState = raw.readState as { readRevision?: number; manualUnread?: boolean } | null | undefined
    const job = raw.attachedJob as
        | { status?: string; heartbeatAt?: number; latestRunningHeartbeatAt?: number }
        | null
        | undefined
    const payload = JSON.stringify({
        id: summary.id,
        active: summary.active === true,
        thinking: summary.thinking === true,
        contentRevision: summary.contentRevision ?? 0,
        readState: readState
            ? { readRevision: readState.readRevision ?? 0, manualUnread: readState.manualUnread === true }
            : null,
        pendingRequestKinds: summary.pendingRequestKinds ?? [],
        pendingRequestsCount: summary.pendingRequestsCount ?? 0,
        backgroundTaskCount: summary.backgroundTaskCount ?? 0,
        metadata: metadata && typeof metadata.lifecycleState === 'string'
            ? { lifecycleState: metadata.lifecycleState }
            : null,
        attachedJob: job
            ? {
                status: job.status ?? '',
                heartbeatAt: job.heartbeatAt ?? 0,
                ...(job.latestRunningHeartbeatAt !== undefined
                    ? { latestRunningHeartbeatAt: job.latestRunningHeartbeatAt }
                    : {})
            }
            : null,
        ...(raw.attachedJobState !== undefined ? { attachedJobState: raw.attachedJobState } : {}),
        ...(raw.attachedJobLiveUntil !== undefined ? { attachedJobLiveUntil: raw.attachedJobLiveUntil } : {})
    })
    summaryPayloads.set(summary as unknown as object, payload)
    return payload
}

/** The ordering fields of one row (K1-1 `SessionOrderFields`). */
export function orderFieldsJson(row: {
    id: string
    createdAt?: number
    lastUserMessageAt?: number
    pinned?: boolean
    globalPinned?: boolean
    active?: boolean
    activeAt?: number
    updatedAt?: number
}): Record<string, unknown> {
    return {
        id: row.id,
        ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
        ...(row.lastUserMessageAt !== undefined ? { lastUserMessageAt: row.lastUserMessageAt } : {}),
        ...(row.pinned !== undefined ? { pinned: row.pinned } : {}),
        ...(row.globalPinned !== undefined ? { globalPinned: row.globalPinned } : {}),
        ...(row.active !== undefined ? { active: row.active } : {}),
        ...(row.activeAt !== undefined ? { activeAt: row.activeAt } : {}),
        ...(row.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {})
    }
}

/** The slim row fields the sidebar list rules read; cached per summary object. */
const listRowPayloads = new WeakMap<object, string>()

export function sessionListRowJson(summary: SessionSummary): string {
    const cached = listRowPayloads.get(summary as unknown as object)
    if (cached !== undefined) return cached
    const raw = summary as unknown as Record<string, unknown>
    const meta = raw.metadata as Record<string, unknown> | null | undefined
    const job = raw.attachedJob as
        | { status?: string; heartbeatAt?: number; latestRunningHeartbeatAt?: number }
        | null
        | undefined
    const metadata = meta
        ? {
            ...(meta.path !== undefined ? { path: meta.path } : {}),
            ...(meta.name !== undefined ? { name: meta.name } : {}),
            ...(meta.summary !== undefined ? { summary: meta.summary } : {}),
            ...(meta.promptTitle !== undefined ? { promptTitle: meta.promptTitle } : {}),
            ...(meta.agentSessionId !== undefined ? { agentSessionId: meta.agentSessionId } : {}),
            ...(meta.flavor !== undefined ? { flavor: meta.flavor } : {}),
            ...(meta.machineId !== undefined ? { machineId: meta.machineId } : {}),
            ...(meta.lifecycleState !== undefined ? { lifecycleState: meta.lifecycleState } : {})
        }
        : null
    const payload = JSON.stringify({
        id: summary.id,
        active: summary.active === true,
        thinking: summary.thinking === true,
        pendingRequestsCount: summary.pendingRequestsCount ?? 0,
        backgroundTaskCount: summary.backgroundTaskCount ?? 0,
        pinned: summary.pinned === true,
        globalPinned: summary.globalPinned === true,
        updatedAt: summary.updatedAt ?? 0,
        ...(raw.attachedJobState !== undefined ? { attachedJobState: raw.attachedJobState } : {}),
        ...(raw.attachedJobLiveUntil !== undefined ? { attachedJobLiveUntil: raw.attachedJobLiveUntil } : {}),
        ...(summary.hasConversationContent !== undefined
            ? { hasConversationContent: summary.hasConversationContent === true }
            : {}),
        metadata,
        attachedJob: job
            ? {
                status: job.status ?? '',
                heartbeatAt: job.heartbeatAt ?? 0,
                ...(job.latestRunningHeartbeatAt !== undefined
                    ? { latestRunningHeartbeatAt: job.latestRunningHeartbeatAt }
                    : {})
            }
            : null
    })
    listRowPayloads.set(summary as unknown as object, payload)
    return payload
}

/** A JSON array of the list rows (each already a JSON string): `[row,row]`. */
export function sessionRowsJson(sessions: readonly SessionSummary[]): string {
    return `[${sessions.map((session) => sessionListRowJson(session)).join(',')}]`
}

/** Parse an id array returned by a wasm list-rule export; null when malformed. */
export function parseSessionIds(json: string): string[] | null {
    try {
        const value: unknown = JSON.parse(json)
        if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return null
        return value as string[]
    } catch {
        return null
    }
}

/** Resolve ids back to their row objects, in the order the wasm rule gave. */
export function rowsFromIds<T extends { id: string }>(rows: readonly T[], ids: readonly string[]): T[] {
    const byId = new Map(rows.map((row) => [row.id, row]))
    const out: T[] = []
    for (const id of ids) {
        const row = byId.get(id)
        if (row) out.push(row)
    }
    return out
}

/** The slim row the session-list search scores (K1-2 `session_search`). */
export function sessionSearchRow(summary: SessionSummary, machineLabel: string): Record<string, unknown> {
    const meta = summary.metadata
    const paths = [meta?.path, meta?.worktree?.basePath, meta?.worktree?.worktreePath]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
    return {
        id: summary.id,
        title: getSessionTitle(summary),
        worktreeLabel: getWorktreeSessionLabel(summary) ?? '',
        summary: meta?.summary?.text ?? '',
        flavor: meta?.flavor ?? '',
        machine: machineLabel,
        paths
    }
}

const searchRowPayloads = new WeakMap<object, { label: string; json: string }>()

/** JSON of [`sessionSearchRow`], cached per summary and machine label. */
export function sessionSearchRowJson(summary: SessionSummary, machineLabel: string): string {
    const key = summary as unknown as object
    const cached = searchRowPayloads.get(key)
    if (cached && cached.label === machineLabel) return cached.json
    const json = JSON.stringify(sessionSearchRow(summary, machineLabel))
    searchRowPayloads.set(key, { label: machineLabel, json })
    return json
}
