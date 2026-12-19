import type { CodexRuntimeRecord } from '@/codex/shared/registry'

export type CodexRuntimeRecoveryDeps = {
    isProcessAlive: (pid: number) => boolean
    getProcessStartMarker: (pid: number) => string | null | undefined
    killTree: (pid: number) => Promise<boolean>
    saveRuntime: (record: CodexRuntimeRecord) => Promise<void>
    onFailure?: (runtime: CodexRuntimeRecord, reason: string) => void
}

type ProcessMarkerState = 'dead' | 'alive' | 'unknown'

function markerState(
    pid: number,
    expectedMarker: string | undefined,
    deps: Pick<CodexRuntimeRecoveryDeps, 'isProcessAlive' | 'getProcessStartMarker'>
): ProcessMarkerState {
    if (!deps.isProcessAlive(pid)) return 'dead'
    const current = deps.getProcessStartMarker(pid)
    if (current === null || current === undefined) return 'unknown'
    // A record without a generation marker cannot prove the alive PID is the
    // process the record wrote about; fail closed rather than guess.
    if (!expectedMarker) return 'unknown'
    return current === expectedMarker ? 'alive' : 'dead'
}

function hasActiveSibling(runtime: CodexRuntimeRecord, sessionId: string): boolean {
    return Object.entries(runtime.sessions).some(([id, binding]) => id !== sessionId && binding.active)
}

function retireSessionBinding(runtime: CodexRuntimeRecord, sessionId: string): CodexRuntimeRecord {
    const binding = runtime.sessions[sessionId]
    if (!binding) return runtime
    return {
        ...runtime,
        pendingCreations: [],
        sessions: {
            ...runtime.sessions,
            [sessionId]: { ...binding, active: false },
        },
    }
}

async function bestEffortKill(pid: number, deps: CodexRuntimeRecoveryDeps): Promise<boolean> {
    try {
        const killed = await deps.killTree(pid)
        return killed && !deps.isProcessAlive(pid)
    } catch {
        return false
    }
}

async function persistRetired(record: CodexRuntimeRecord, deps: CodexRuntimeRecoveryDeps): Promise<boolean> {
    try {
        await deps.saveRuntime(record)
        return true
    } catch {
        return false
    }
}

/**
 * Clean up a Codex shared-runtime record whose wrapper process is gone but
 * whose owned app-server child is still alive (the orphan case `codex/shared`
 * refuses to cold-resume until someone stops it).
 *
 * The durable binding still says `active: true`, so Runner's probe loop used
 * to answer `still_alive` forever and the Hub could never confirm the old
 * resume stopped. Only retire the binding after proving every recorded
 * process of this runtime is dead; missing markers, live sibling bindings and
 * unknown owned servers fail closed. Only the target session's binding is
 * retired; unrelated bindings and pending creations are left untouched.
 */
export async function reapOrphanedCodexRuntimeServers(
    runtimes: CodexRuntimeRecord[],
    sessionId: string,
    deps: CodexRuntimeRecoveryDeps
): Promise<boolean> {
    let sawTarget = false
    for (const runtime of runtimes) {
        const binding = runtime.sessions[sessionId]
        if (!binding?.active) continue
        sawTarget = true

        if (runtime.kind === 'attached') {
            deps.onFailure?.(runtime, 'attached runtime is not an owned orphan')
            return false
        }
        if (hasActiveSibling(runtime, sessionId)) {
            deps.onFailure?.(runtime, 'runtime has another active session binding')
            return false
        }
        if (typeof runtime.serverPid !== 'number' || runtime.serverPid <= 0) {
            deps.onFailure?.(runtime, 'owned runtime has no recorded serverPid')
            return false
        }

        // The wrapper that owned this runtime must be conclusively gone.
        if (deps.isProcessAlive(runtime.pid)) {
            const wrapperMarker = deps.getProcessStartMarker(runtime.pid)
            if (wrapperMarker === null || wrapperMarker === undefined || !runtime.marker) {
                deps.onFailure?.(runtime, 'wrapper marker is unreadable or missing')
                return false
            }
            if (wrapperMarker === runtime.marker) {
                deps.onFailure?.(runtime, 'wrapper generation is still alive')
                return false
            }
            // Marker mismatch: the recorded wrapper generation is dead (PID reuse).
        }

        const serverState = markerState(runtime.serverPid, runtime.serverMarker, deps)
        if (serverState === 'unknown') {
            deps.onFailure?.(runtime, 'owned app-server marker is unreadable or missing')
            return false
        }
        if (serverState === 'alive') {
            if (!await bestEffortKill(runtime.serverPid, deps)) {
                deps.onFailure?.(runtime, 'owned app-server did not stop')
                return false
            }
        }

        const retired = retireSessionBinding(runtime, sessionId)
        if (!await persistRetired(retired, deps)) {
            deps.onFailure?.(runtime, 'failed to persist retired runtime binding')
            return false
        }
    }
    return sawTarget
}

/**
 * Recover a shared runtime whose wrapper is alive but whose control gateway
 * failed to stop the root. Only terminate it when this runtime has no other
 * active bindings and no unconfirmed creation; all marker checks happen
 * before the first signal, and a missing/unreadable marker fails closed.
 */
export async function recoverStuckSharedRuntime(
    runtime: CodexRuntimeRecord,
    sessionId: string,
    deps: CodexRuntimeRecoveryDeps
): Promise<boolean> {
    const binding = runtime.sessions[sessionId]
    if (!binding?.active) return false
    if (runtime.kind === 'attached') {
        deps.onFailure?.(runtime, 'attached runtime cannot be terminated by the runner')
        return false
    }
    if (hasActiveSibling(runtime, sessionId)) {
        deps.onFailure?.(runtime, 'runtime has another active session binding')
        return false
    }
    if (runtime.pendingCreations?.length) {
        deps.onFailure?.(runtime, 'runtime has unconfirmed creations')
        return false
    }
    if (!runtime.marker || !deps.isProcessAlive(runtime.pid)) {
        deps.onFailure?.(runtime, 'wrapper is not alive or has no recorded marker')
        return false
    }
    if (typeof runtime.serverPid !== 'number' || runtime.serverPid <= 0) {
        deps.onFailure?.(runtime, 'owned runtime has no recorded serverPid')
        return false
    }
    const wrapperMarker = deps.getProcessStartMarker(runtime.pid)
    if (wrapperMarker === null || wrapperMarker === undefined) {
        deps.onFailure?.(runtime, 'wrapper marker is unreadable')
        return false
    }
    if (wrapperMarker !== runtime.marker) {
        deps.onFailure?.(runtime, 'wrapper generation changed before recovery')
        return false
    }

    let serverNeedsKill = false
    if (typeof runtime.serverPid === 'number' && runtime.serverPid > 0) {
        const serverState = markerState(runtime.serverPid, runtime.serverMarker, deps)
        if (serverState === 'unknown') {
            deps.onFailure?.(runtime, 'owned app-server marker is unreadable or missing')
            return false
        }
        serverNeedsKill = serverState === 'alive'
    }

    if (!await bestEffortKill(runtime.pid, deps)) {
        deps.onFailure?.(runtime, 'wrapper did not stop')
        return false
    }
    if (serverNeedsKill && typeof runtime.serverPid === 'number' && runtime.serverPid > 0
        && deps.isProcessAlive(runtime.serverPid)) {
        if (!await bestEffortKill(runtime.serverPid, deps)) {
            deps.onFailure?.(runtime, 'owned app-server did not stop after wrapper termination')
            return false
        }
    }
    if (typeof runtime.serverPid === 'number' && runtime.serverPid > 0 && deps.isProcessAlive(runtime.serverPid)) {
        deps.onFailure?.(runtime, 'owned app-server is still alive')
        return false
    }

    const retired = retireSessionBinding(runtime, sessionId)
    if (!await persistRetired(retired, deps)) {
        deps.onFailure?.(runtime, 'failed to persist retired runtime binding')
        return false
    }
    return true
}
