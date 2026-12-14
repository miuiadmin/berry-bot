import { useCallback, useSyncExternalStore } from 'react'
import { hashKey, useQueryClient } from '@tanstack/react-query'
import type { AttachedJob, AttachedJobPrimaryState } from '@berry/protocol'
import type { SessionsResponse } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'

const SESSIONS_QUERY_HASH = hashKey(queryKeys.sessions)

function selectAttachedJob(data: SessionsResponse | undefined, sessionId: string): AttachedJob | null {
    return data?.sessions.find((summary) => summary.id === sessionId)?.attachedJob ?? null
}

/** What a list row says about its job: the raw projection plus the hub's verdict. */
export type SessionListJobRow = {
    attachedJob: AttachedJob | null
    attachedJobState?: AttachedJobPrimaryState
    attachedJobLiveUntil?: number | null
}

const NO_JOB_ROW: SessionListJobRow = { attachedJob: null }

function selectJobRow(data: SessionsResponse | undefined, sessionId: string): SessionListJobRow {
    const row = data?.sessions.find((summary) => summary.id === sessionId)
    if (!row) return NO_JOB_ROW
    return {
        attachedJob: row.attachedJob ?? null,
        ...(row.attachedJobState !== undefined
            ? {
                attachedJobState: row.attachedJobState,
                attachedJobLiveUntil: row.attachedJobLiveUntil ?? null
            }
            : {})
    }
}

/** Metadata booleans, not the row object: `useSyncExternalStore` compares
 *  snapshots by identity, and a fresh object per read would loop. */
function sameJobRow(a: SessionListJobRow, b: SessionListJobRow): boolean {
    return a.attachedJob === b.attachedJob
        && a.attachedJobState === b.attachedJobState
        && (a.attachedJobLiveUntil ?? null) === (b.attachedJobLiveUntil ?? null)
}

function useSessionListJobSnapshot<T>(
    sessionId: string,
    select: (row: SessionListJobRow) => T,
    same: (a: T, b: T) => boolean
): T {
    const queryClient = useQueryClient()
    const subscribe = useCallback((onChange: () => void) => (
        queryClient.getQueryCache().subscribe((event) => {
            if (event.query.queryHash === SESSIONS_QUERY_HASH) onChange()
        })
    ), [queryClient])
    // Cached so `getSnapshot` is stable between unrelated notifications: the
    // row object only changes when the cache writes a new one.
    let last: { row: SessionListJobRow; value: T } | undefined
    const getSnapshot = useCallback(() => {
        const row = selectJobRow(queryClient.getQueryData<SessionsResponse>(queryKeys.sessions), sessionId)
        if (!last || !sameJobRow(last.row, row)) {
            last = { row, value: select(row) }
        }
        return last.value
    }, [queryClient, sessionId, select, same])
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * `SessionSummary.attachedJob` for one session, read reactively from the
 * session-list cache the sidebar / bootstrap / SSE patches keep fresh.
 *
 * The full `Session` detail the header renders carries no attached job, so the
 * delete-confirm copy reads it from the list row instead. Observe-only: it
 * subscribes to the cache and never adds a query observer, so mounting it in
 * the header never fetches the list nor changes how the list query refetches.
 * Returns null when the cache has no row for the session; the hub's 409
 * fallback covers that case.
 */
export function useSessionListAttachedJob(sessionId: string): AttachedJob | null {
    const select = useCallback((row: SessionListJobRow) => row.attachedJob, [])
    return useSessionListJobSnapshot(sessionId, select, Object.is)
}

/**
 * The same row, with the hub's opt-in verdict (`?jobStates=true`) when the list
 * read that filled the cache asked for it — so the header answers "is this
 * session busy?" with the hub's word instead of computing liveness itself.
 */
export function useSessionListJobRow(sessionId: string): SessionListJobRow {
    const select = useCallback((row: SessionListJobRow) => row, [])
    return useSessionListJobSnapshot(sessionId, select, sameJobRow)
}
