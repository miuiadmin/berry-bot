import type { SessionSummary } from '@/types/api'
import { hasRunningAttachedJob } from '@/lib/sessionInProgress'
import { getWasmSemantics, parseSessionIds, rowsFromIds, sessionListRowJson, sessionRowsJson } from '@/lib/semantics'
import { sessionMatchesQuery } from '@/lib/sessionListSearch'
import { hasSessionTitleSignal } from '@/lib/sessionTitle'

export { sessionMatchesQuery } from '@/lib/sessionListSearch'

export const MACHINE_LOCAL_AGENT_FLAVORS = new Set(['codex', 'claude', 'pi', 'opencode'])

export function getSessionDedupKey(session: SessionSummary): string | null {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.sessionDedupKeyJson === 'function') {
        try {
            return wasm.sessionDedupKeyJson(sessionListRowJson(session)) ?? null
        } catch {
            /* fall back to the TS rule */
        }
    }
    const agentId = session.metadata?.agentSessionId?.trim()
    if (!agentId) return null
    // Scope by flavor: agentSessionId is flattened from native ids and can retain a
    // stale cross-flavor value (codexSessionId ?? claudeSessionId ?? ...).
    const flavor = session.metadata?.flavor ?? 'unknown'
    // These native ids live in one machine's local store, and the hub keeps
    // sessions recorded on different machines apart: hiding one behind the
    // other would make an imported session look deleted.
    const machineId = MACHINE_LOCAL_AGENT_FLAVORS.has(flavor) ? session.metadata?.machineId : undefined
    return machineId ? `${flavor}:${machineId}:${agentId}` : `${flavor}:${agentId}`
}

export function deduplicateSessionsByAgentId(sessions: SessionSummary[], selectedSessionId?: string | null): SessionSummary[] {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.deduplicateSessionsJson === 'function') {
        try {
            const ids = parseSessionIds(wasm.deduplicateSessionsJson(
                sessionRowsJson(sessions),
                selectedSessionId ?? null
            ))
            if (ids) return rowsFromIds(sessions, ids)
        } catch {
            /* fall back to the TS rule */
        }
    }
    const byAgentId = new Map<string, SessionSummary[]>()
    const result: SessionSummary[] = []

    for (const session of sessions) {
        const dedupKey = getSessionDedupKey(session)
        if (!dedupKey) {
            result.push(session)
            continue
        }
        const group = byAgentId.get(dedupKey)
        if (group) {
            group.push(session)
        } else {
            byAgentId.set(dedupKey, [session])
        }
    }

    for (const group of byAgentId.values()) {
        group.sort((a, b) => {
            // Active session always wins — it's the live connection
            if (a.active !== b.active) return a.active ? -1 : 1
            // Among inactive duplicates, keep the selected one visible
            if (a.id === selectedSessionId) return -1
            if (b.id === selectedSessionId) return 1
            // Preserve an explicit pin when otherwise choosing by recency
            if (Boolean(a.globalPinned) !== Boolean(b.globalPinned)) return a.globalPinned ? -1 : 1
            if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
            return b.updatedAt - a.updatedAt
        })
        const winner = group[0]!
        result.push(winner)
        // Hub skips merge when two rows stay active — keep job-bearing losers so the
        // outliving meter is not hidden behind a jobless duplicate winner.
        // A second live Claude row is a real process the hub will not merge;
        // hiding it would leave no way to reach (or stop) it.
        for (const duplicate of group.slice(1)) {
            if (hasRunningAttachedJob(duplicate) || (duplicate.active && duplicate.metadata?.flavor === 'claude')) {
                result.push(duplicate)
            }
        }
    }

    return result
}

export function isSidebarEmptySessionStub(session: SessionSummary): boolean {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.sessionIsStubJson === 'function') {
        try {
            return wasm.sessionIsStubJson(sessionListRowJson(session))
        } catch {
            /* fall back to the TS rule */
        }
    }
    if (session.active || session.hasConversationContent) return false
    const meta = session.metadata
    if (!meta) return true
    if (meta.agentSessionId?.trim()) return false
    if (hasSessionTitleSignal(session)) return false
    return true
}

export function shouldShowSessionInSidebar(session: SessionSummary, selectedSessionId?: string | null): boolean {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.sessionShouldShowJson === 'function') {
        try {
            return wasm.sessionShouldShowJson(sessionListRowJson(session), selectedSessionId ?? null)
        } catch {
            /* fall back to the TS rule */
        }
    }
    if (session.id === selectedSessionId) return true
    // Running attached jobs must survive before the empty-stub filter — a job can
    // register before agentSessionId/name/summary land, and idle agents still
    // need the outliving meter visible in the list.
    if (
        session.active
        || session.pinned
        || session.globalPinned
        || hasRunningAttachedJob(session)
    ) {
        return true
    }
    return !isSidebarEmptySessionStub(session)
}

export function prepareSidebarSessions(sessions: SessionSummary[], selectedSessionId?: string | null): SessionSummary[] {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.prepareSidebarSessionsJson === 'function') {
        try {
            const ids = parseSessionIds(wasm.prepareSidebarSessionsJson(
                sessionRowsJson(sessions),
                selectedSessionId ?? null
            ))
            if (ids) return rowsFromIds(sessions, ids)
        } catch {
            /* fall back to the TS rule */
        }
    }
    return deduplicateSessionsByAgentId(sessions, selectedSessionId)
        .filter(session => shouldShowSessionInSidebar(session, selectedSessionId))
}

export function normalizeSearch(value: string | null | undefined): string {
    return (value ?? '').trim().toLowerCase()
}
