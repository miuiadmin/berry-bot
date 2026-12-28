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
