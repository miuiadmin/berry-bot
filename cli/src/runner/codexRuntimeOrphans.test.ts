import { describe, expect, it, vi } from 'vitest'
import type { CodexRuntimeRecord } from '@/codex/shared/registry'
import {
    reapOrphanedCodexRuntimeServers,
    recoverStuckSharedRuntime,
    type CodexRuntimeRecoveryDeps,
} from './codexRuntimeOrphans'

function ownedRuntime(overrides: Partial<CodexRuntimeRecord> = {}): CodexRuntimeRecord {
    return {
        id: 'runtime',
        pid: 42,
        marker: 'wrapper-generation',
        serverPid: 43,
        serverMarker: 'server-generation',
        endpoint: 'unused',
        command: 'codex',
        args: [],
        codexHome: '/tmp/codex-home',
        hub: 'http://hub',
        authHash: 'auth',
        sessions: {
            target: { threadId: 'thread', namespace: 'ns', active: true },
        },
        ...overrides,
    }
}

function attachedRuntime(overrides: Partial<CodexRuntimeRecord> = {}): CodexRuntimeRecord {
    const record = ownedRuntime({ kind: 'attached', command: '', args: [], ...overrides })
    delete record.serverPid
    delete record.serverMarker
    return record
}

type KillHook = (
    pid: number,
    alive: Set<number>,
    markers: Map<number, string | null | undefined>
) => boolean | Promise<boolean>

function depsFixture(options: {
    alive?: number[]
    markers?: Record<number, string | null | undefined>
    onKill?: KillHook
    saveError?: Error
} = {}) {
    const alive = new Set<number>(options.alive ?? [42, 43])
    const markers = new Map<number, string | null | undefined>(
        Object.entries(options.markers ?? {}).map(([pid, marker]) => [Number(pid), marker])
    )
    const killed: number[] = []
    const saved: CodexRuntimeRecord[] = []
    const failures: Array<{ runtime: CodexRuntimeRecord; reason: string }> = []
    const killTree = vi.fn(async (pid: number) => {
        killed.push(pid)
        if (options.onKill) return await options.onKill(pid, alive, markers)
        alive.delete(pid)
        return true
    })
    const saveRuntime = vi.fn(async (record: CodexRuntimeRecord) => {
        if (options.saveError) throw options.saveError
        saved.push(record)
    })
    const deps: CodexRuntimeRecoveryDeps = {
        isProcessAlive: (pid) => alive.has(pid),
        getProcessStartMarker: (pid) => markers.has(pid) ? markers.get(pid) : null,
        killTree,
        saveRuntime,
        onFailure: (runtime, reason) => { failures.push({ runtime, reason }) },
    }
    return { deps, alive, markers, killed, saved, failures, killTree, saveRuntime }
}

describe('reapOrphanedCodexRuntimeServers', () => {
    it('kills a live owned app-server and retires only the target binding', async () => {
        const record = ownedRuntime({
            sessions: {
                target: { threadId: 'thread', namespace: 'ns', active: true },
                other: { threadId: 'other', namespace: 'ns', active: false },
            },
            pendingCreations: [],
        })
        const { deps, killed, saved, failures } = depsFixture({
            alive: [43],
            markers: { 43: 'server-generation' },
        })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(true)
        expect(killed).toEqual([43])
        expect(failures).toEqual([])
        expect(saved).toHaveLength(1)
        expect(saved[0]!.sessions.target!.active).toBe(false)
        expect(saved[0]!.sessions.other!.active).toBe(false)
        expect(saved[0]!.pendingCreations).toEqual([])
    })

    it('fails closed for an owned runtime with unconfirmed creations without clearing them', async () => {
        const record = ownedRuntime({ pendingCreations: ['pending-thread'] })
        const { deps, killed, saved, failures } = depsFixture({
            alive: [43],
            markers: { 43: 'server-generation' },
        })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/unconfirmed creations/)
    })

    it('retires a recycled dead app-server generation without signaling it', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved } = depsFixture({
            alive: [43],
            markers: { 43: 'recycled-generation' },
        })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(true)
        expect(killed).toEqual([])
        expect(saved[0]!.sessions.target!.active).toBe(false)
    })

    it('fails closed when the owned app-server marker is unreadable', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved, failures } = depsFixture({
            alive: [43],
            markers: { 43: null },
        })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/app-server marker/)
    })

    it('fails closed when the owned runtime has no recorded serverPid', async () => {
        const record = ownedRuntime({ serverPid: undefined, serverMarker: undefined })
        const { deps, killed, saved, failures } = depsFixture({ alive: [] })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/no recorded serverPid/)
    })

    it('fails closed when the wrapper marker is unreadable', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: null, 43: 'server-generation' },
        })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/wrapper marker/)
    })

    it('fails closed when the wrapper generation is still alive', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
        })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/wrapper generation/)
    })

    it('retires an attached runtime binding without killing when its wrapper is gone', async () => {
        const record = attachedRuntime({ pendingCreations: ['keep-me'] })
        const { deps, killed, saved, failures } = depsFixture({ alive: [] })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(true)
        expect(killed).toEqual([])
        expect(failures).toEqual([])
        expect(saved).toHaveLength(1)
        expect(saved[0]!.sessions.target!.active).toBe(false)
        expect(saved[0]!.pendingCreations).toEqual(['keep-me'])
    })

    it('retires an attached runtime binding when the wrapper PID was recycled', async () => {
        const record = attachedRuntime()
        const { deps, killed, saved } = depsFixture({
            alive: [42],
            markers: { 42: 'recycled-wrapper' },
        })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(true)
        expect(killed).toEqual([])
        expect(saved[0]!.sessions.target!.active).toBe(false)
    })

    it('fails closed for an attached runtime whose wrapper is still alive', async () => {
        const record = attachedRuntime()
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42],
            markers: { 42: 'wrapper-generation' },
        })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/wrapper generation/)
    })

    it('fails closed for an attached runtime whose wrapper marker is unreadable', async () => {
        const record = attachedRuntime()
        const { deps, killed, saved } = depsFixture({
            alive: [42],
            markers: { 42: null },
        })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
    })

    it('fails closed for an attached runtime with an active sibling', async () => {
        const record = attachedRuntime({
            sessions: {
                target: { threadId: 'thread', namespace: 'ns', active: true },
                sibling: { threadId: 'other', namespace: 'ns', active: true },
            },
        })
        const { deps, killed, saved } = depsFixture({ alive: [] })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
    })

    it('fails closed when the retired binding cannot be persisted', async () => {
        const record = ownedRuntime()
        const { deps, killed, failures } = depsFixture({
            alive: [43],
            markers: { 43: 'server-generation' },
            saveError: new Error('disk full'),
        })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([43])
        expect(failures.at(-1)!.reason).toMatch(/persist/)
    })

    it('returns false when no runtime has an active target binding', async () => {
        const record = ownedRuntime({
            sessions: { target: { threadId: 'thread', namespace: 'ns', active: false } },
        })
        const { deps, saved } = depsFixture({ alive: [] })

        await expect(reapOrphanedCodexRuntimeServers([record], 'target', deps)).resolves.toBe(false)
        expect(saved).toEqual([])
    })
})

describe('recoverStuckSharedRuntime', () => {
    it('kills the wrapper then the matching server generation and retires the binding', async () => {
        const record = ownedRuntime({ pendingCreations: [] })
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(true)
        expect(killed).toEqual([42, 43])
        expect(failures).toEqual([])
        expect(saved).toHaveLength(1)
        expect(saved[0]!.sessions.target!.active).toBe(false)
        expect(saved[0]!.pendingCreations).toEqual([])
    })

    it('fails closed for an attached runtime', async () => {
        const record = attachedRuntime()
        const { deps, killed, saved, failures } = depsFixture({ alive: [42] })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/attached runtime/)
    })

    it('fails closed with an active sibling binding', async () => {
        const record = ownedRuntime({
            sessions: {
                target: { threadId: 'thread', namespace: 'ns', active: true },
                sibling: { threadId: 'other', namespace: 'ns', active: true },
            },
        })
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/active session binding/)
    })

    it('fails closed when pendingCreations is non-empty', async () => {
        const record = ownedRuntime({ pendingCreations: ['pending'] })
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/unconfirmed creations/)
    })

    it('fails closed when serverPid is missing', async () => {
        const record = ownedRuntime({ serverPid: undefined, serverMarker: undefined })
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42],
            markers: { 42: 'wrapper-generation' },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/no recorded serverPid/)
    })

    it('fails closed when the wrapper is not alive', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved } = depsFixture({
            alive: [43],
            markers: { 43: 'server-generation' },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
    })

    it('fails closed when the wrapper marker is unreadable', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: null, 43: 'server-generation' },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/wrapper marker/)
    })

    it('fails closed when the wrapper generation changed before recovery', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'other-wrapper', 43: 'server-generation' },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/generation changed/)
    })

    it('fails closed when killing the wrapper throws', async () => {
        const record = ownedRuntime()
        const { deps, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
            onKill: (pid) => {
                if (pid === 42) throw new Error('kill failed')
                return true
            },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/wrapper did not stop/)
    })

    it('fails closed when killing the wrapper returns false', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
            onKill: () => false,
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([42])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/wrapper did not stop/)
    })

    it('fails closed when the wrapper process survives the kill signal', async () => {
        const record = ownedRuntime()
        const { deps, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
            onKill: () => true,
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/wrapper did not stop/)
    })

    it('fails closed when the server marker is unreadable before recovery', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: null },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/app-server marker/)
    })

    it('fails closed when the server marker is missing on a live server', async () => {
        const record = ownedRuntime({ serverMarker: undefined })
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/app-server marker/)
    })

    it('retires a recycled server PID without signaling it after killing the wrapper', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'recycled-server' },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(true)
        expect(killed).toEqual([42])
        expect(saved).toHaveLength(1)
        expect(saved[0]!.sessions.target!.active).toBe(false)
    })

    it('re-reads the server marker after killing the wrapper and skips a changed generation', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
            onKill: (pid, alive, markers) => {
                alive.delete(pid)
                if (pid === 42) markers.set(43, 'new-generation')
                return true
            },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(true)
        expect(killed).toEqual([42])
        expect(failures).toEqual([])
        expect(saved[0]!.sessions.target!.active).toBe(false)
    })

    it('fails closed when the server marker turns unreadable after killing the wrapper', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
            onKill: (pid, alive, markers) => {
                alive.delete(pid)
                if (pid === 42) markers.set(43, null)
                return true
            },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([42])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/app-server marker/)
    })

    it('fails closed when the server marker is undefined after killing the wrapper', async () => {
        const record = ownedRuntime()
        const { deps, killed, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
            onKill: (pid, alive, markers) => {
                alive.delete(pid)
                if (pid === 42) markers.set(43, undefined)
                return true
            },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([42])
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/app-server marker/)
    })

    it('fails closed when killing the server throws', async () => {
        const record = ownedRuntime()
        const { deps, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
            onKill: (pid, alive) => {
                if (pid === 43) throw new Error('server kill failed')
                alive.delete(pid)
                return true
            },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/app-server did not stop/)
    })

    it('fails closed when killing the server returns false', async () => {
        const record = ownedRuntime()
        const { deps, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
            onKill: (pid, alive) => {
                if (pid === 43) return false
                alive.delete(pid)
                return true
            },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/app-server did not stop/)
    })

    it('fails closed when the server is still alive after a successful kill return', async () => {
        const record = ownedRuntime()
        const { deps, saved, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
            onKill: (pid, alive) => {
                if (pid === 43) return true
                alive.delete(pid)
                return true
            },
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(saved).toEqual([])
        expect(failures[0]!.reason).toMatch(/app-server did not stop/)
    })

    it('fails closed when persisting the retired binding throws', async () => {
        const record = ownedRuntime()
        const { deps, killed, failures } = depsFixture({
            alive: [42, 43],
            markers: { 42: 'wrapper-generation', 43: 'server-generation' },
            saveError: new Error('disk full'),
        })

        await expect(recoverStuckSharedRuntime(record, 'target', deps)).resolves.toBe(false)
        expect(killed).toEqual([42, 43])
        expect(failures.at(-1)!.reason).toMatch(/persist/)
    })
})
