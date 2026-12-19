import type { CodexRuntimeRecord } from '@/codex/shared/registry'

export type ReapOrphanedCodexRuntimeDeps = {
    isProcessAlive: (pid: number) => boolean
    getProcessStartMarker: (pid: number) => string | null | undefined
    killTree: (pid: number) => Promise<boolean>
    saveRuntime: (record: CodexRuntimeRecord) => Promise<void>
}

function markerProvenDead(
    pid: number,
    expectedMarker: string | undefined,
    deps: Pick<ReapOrphanedCodexRuntimeDeps, 'isProcessAlive' | 'getProcessStartMarker'>
): 'dead' | 'alive' | 'unknown' {
    if (!deps.isProcessAlive(pid)) return 'dead'
    const current = deps.getProcessStartMarker(pid)
    if (current === null || current === undefined) return 'unknown'
    if (!expectedMarker || current !== expectedMarker) return 'dead'
    return 'alive'
}

/**
 * Clean up Codex shared-runtime records whose wrapper process is gone but
 * whose owned app-server child is still alive (the orphan case `codex/shared`
 * refuses to cold-resume until someone stops it).
 *
 * The durable binding still says `active: true`, so Runner's probe loop used
 * to answer `still_alive` forever and the Hub could never confirm the old
 * resume stopped. Kill only a process whose recorded start marker still
 * matches, then retire the binding in the durable registry; any missing or
 * unreadable marker fails closed.
 */
export async function reapOrphanedCodexRuntimeServers(
    runtimes: CodexRuntimeRecord[],
    sessionId: string,
    deps: ReapOrphanedCodexRuntimeDeps
): Promise<boolean> {
    let sawTarget = false
    for (const runtime of runtimes) {
        const binding = runtime.sessions[sessionId]
        if (!binding?.active) continue
        sawTarget = true

        // The wrapper that owned this runtime must be conclusively gone.
        if (deps.isProcessAlive(runtime.pid)) {
            const wrapperMarker = deps.getProcessStartMarker(runtime.pid)
            if (wrapperMarker === null || wrapperMarker === undefined) return false
            if (wrapperMarker === runtime.marker) return false
        }

        if (typeof runtime.serverPid === 'number' && runtime.serverPid > 0) {
            const serverState = markerProvenDead(runtime.serverPid, runtime.serverMarker, deps)
            if (serverState === 'unknown') return false
            if (serverState === 'alive') {
                const killed = await deps.killTree(runtime.serverPid)
                if (!killed || deps.isProcessAlive(runtime.serverPid)) return false
            }
        }

        const retired: CodexRuntimeRecord = {
            ...runtime,
            pendingCreations: [],
            sessions: Object.fromEntries(Object.entries(runtime.sessions).map(([id, entry]) => [
                id,
                entry.active ? { ...entry, active: false } : entry,
            ])),
        }
        try {
            await deps.saveRuntime(retired)
        } catch {
            return false
        }
    }
    return sawTarget
}
