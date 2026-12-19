import { describe, expect, it, spyOn } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Store } from '../store'
import { SyncEngine } from './syncEngine'
import { ArchiveCleanupError } from './archiveCleanupError'
import { RpcRegistry } from '../socket/rpcRegistry'
import { RpcTargetMissingError, RunnerStopRpcError } from './rpcGateway'
import { SessionDeleteConflict } from './sessionDeleteConflict'
import { MACHINE_CAPABILITIES } from '@berry/protocol'
import type { RpcGateway } from './rpcGateway'
import type { ForkArchivedCodexRequest } from '@berry/protocol/apiTypes'

function fixture() {
    const store = new Store(':memory:')
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    const machineId = randomUUID()
    engine.getOrCreateMachine(machineId, { host: 'test', platform: 'win32', happyCliVersion: '1',
        capabilities: [MACHINE_CAPABILITIES.ForkArchivedCodex] }, null, 'ns')
    engine.handleMachineAlive({ machineId, time: Date.now() })
    const source = engine.getOrCreateSession('archived', { path: '/work', host: 'test', machineId, flavor: 'codex',
        lifecycleState: 'archived', archivedBy: 'hub', codexSessionId: 'native-source',
        conversationHistoryTurns: { boundary: 'turn-2' }, conversationHistoryPoints: { boundary: true }
    }, null, 'ns')
    store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'old prompt' } }, 'boundary')
    store.messages.markMessagesInvoked(source.id, ['boundary'], Date.now())
    const rpc = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
    let forks = 0, spawns = 0
    rpc.forkArchivedCodex = async (_machine, request) => {
        forks++
        expect(request.sourceSessionId).toBe(source.id)
        expect(engine.getSession(source.id)?.active).toBe(false)
        expect(engine.getSession(source.id)?.metadata?.lifecycleState).toBe('archived')
        return { nativeSessionId: 'native-child' }
    }
    rpc.spawnSession = async (...args) => {
        spawns++
        const id = args[12]!
        engine.handleSessionAlive({ sid: id, time: Date.now(), mode: 'remote' })
        engine.handleSessionReady({ sid: id, time: Date.now() })
        return { type: 'success', sessionId: id }
    }
    return { engine, store, source, machineId, rpc, counts: () => ({ forks, spawns }) }
}

describe('archived Codex fork coordination', () => {
    it('refuses local resume discovery of a CLI-archived source while its fork child is starting', async () => {
        const f = fixture()
        let entered!: () => void
        const spawning = new Promise<void>(resolve => { entered = resolve })
        let childId = ''
        try {
            const current = f.store.sessions.getSession(f.source.id)!
            f.store.sessions.updateSessionMetadata(f.source.id, { ...current.metadata as object, archivedBy: 'cli' }, current.metadataVersion, 'ns')
            ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            f.rpc.spawnSession = async (...args) => {
                childId = args[12]!
                f.engine.handleSessionAlive({ sid: childId, time: Date.now(), mode: 'remote' })
                entered()
                return { type: 'success', sessionId: childId }
            }
            const pending = f.engine.forkConversation(f.source.id, 'ns')
            await spawning
            expect(f.engine.resolveLocalResumeTarget(f.source.id, 'ns')).toMatchObject({ type: 'error', code: 'resume_unavailable' })
            expect(f.engine.resolveLocalResumeTarget(childId, 'ns')).toMatchObject({ type: 'error', code: 'resume_unavailable' })
            expect(f.engine.getSession(f.source.id)?.active).toBe(false)
            f.engine.handleSessionReady({ sid: childId, time: Date.now() })
            expect((await pending).type).toBe('success')
            expect(f.engine.resolveLocalResumeTarget(f.source.id, 'ns').type).toBe('success')
        } finally { f.engine.stop() }
    })
    it('keeps an unconfirmed resume fenced across sparse metadata and late activation until native ready', async () => {
        const f = fixture()
        try {
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'startup unconfirmed' })
            const result = await f.engine.resumeSession(f.source.id, 'ns')
            expect(result).toMatchObject({ type: 'error', rollbackSafe: false })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toMatchObject({ machineId: f.machineId, nativeSessionId: 'native-source' })
            const current = f.store.sessions.getSession(f.source.id)!
            f.store.sessions.updateSessionMetadata(f.source.id, { path: '/work', host: 'test' }, current.metadataVersion, 'ns')
            ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            f.engine.handleSessionAlive({ sid: f.source.id, time: Date.now(), mode: 'remote' })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            expect(f.counts().forks).toBe(0)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            f.engine.handleSessionReady({ sid: f.source.id, time: Date.now() })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('retains an unconfirmed resume across Hub restart and reconciles only a proven stopped process', async () => {
        const f = fixture()
        let restarted: SyncEngine | undefined
        try {
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'startup unconfirmed' })
            await f.engine.reopenSession(f.source.id, 'ns')
            f.engine.stop()
            restarted = new SyncEngine(f.store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
            expect((await restarted.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const rpc = (restarted as unknown as { rpcGateway: RpcGateway }).rpcGateway
            rpc.stopRunnerSession = async () => 'unknown'
            expect((await restarted.resumeSession(f.source.id, 'ns')).type).toBe('error')
            expect(restarted.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
            rpc.stopRunnerSession = async () => 'already_gone'
            rpc.spawnSession = async () => ({ type: 'error', message: 'confirmed refusal', childStarted: false })
            await restarted.resumeSession(f.source.id, 'ns')
            expect(restarted.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
        } finally { restarted?.stop(); f.engine.stop() }
    })

    it('releases confirmed pre-start failure immediately and permits an archived fork', async () => {
        const f = fixture()
        try {
            const spawn = f.rpc.spawnSession
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'confirmed refusal', childStarted: false })
            await f.engine.reopenSession(f.source.id, 'ns')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
            f.rpc.spawnSession = spawn
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('success')
        } finally { f.engine.stop() }
    })

    it('keeps an unconfirmed resume fenced until archive proves Runner termination', async () => {
        const f = fixture()
        try {
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'startup unconfirmed' })
            await f.engine.resumeSession(f.source.id, 'ns')
            f.rpc.killSession = async () => ({})
            f.rpc.stopRunnerSession = async () => 'unknown'
            const archiveFailure = await f.engine.archiveSession(f.source.id).catch(error => error)
            expect(archiveFailure).toBeInstanceOf(ArchiveCleanupError)
            expect(archiveFailure).toMatchObject({ code: 'archive-cleanup-unconfirmed', status: 409 })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
            f.rpc.stopRunnerSession = async () => 'already_gone'
            await f.engine.archiveSession(f.source.id)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
            expect(f.engine.getSession(f.source.id)?.metadata?.lifecycleState).toBe('archived')
        } finally { f.engine.stop() }
    })

    it.each(['resume', 'reopen'])('rejects a fork while an earlier %s is awaiting startup confirmation', async action => {
        const f = fixture()
        let finish!: () => void
        let spawned!: () => void
        const entered = new Promise<void>(resolve => { spawned = resolve })
        const gate = new Promise<void>(resolve => { finish = resolve })
        f.rpc.spawnSession = async (...args) => {
            spawned()
            await gate
            f.engine.handleSessionAlive({ sid: args[12]!, time: Date.now(), mode: 'remote' })
            f.engine.handleSessionReady({ sid: args[12]!, time: Date.now() })
            return { type: 'success', sessionId: args[12]! }
        }
        try {
            const pending = action === 'resume' ? f.engine.resumeSession(f.source.id, 'ns') : f.engine.reopenSession(f.source.id, 'ns')
            await entered
            const fork = await f.engine.forkConversation(f.source.id, 'ns', 'boundary')
            expect(fork.type).toBe('error')
            expect(f.counts().forks).toBe(0)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            finish()
            expect((await pending).type).toBe('success')
            // The startup lock is released after confirmation, even though the
            // original source is now active.
            expect((await f.engine.reopenSession(f.source.id, 'ns')).type).toBe('success')
        } finally { finish(); f.engine.stop() }
    })

    it.each(['resume', 'reopen'])('coalesces concurrent %s requests so parallel callers share in-flight startup', async action => {
        const f = fixture()
        let finish!: () => void
        let spawned!: () => void
        const entered = new Promise<void>(resolve => { spawned = resolve })
        const gate = new Promise<void>(resolve => { finish = resolve })
        let spawnCount = 0
        f.rpc.spawnSession = async (...args) => {
            spawnCount++
            spawned()
            await gate
            f.engine.handleSessionAlive({ sid: args[12]!, time: Date.now(), mode: 'remote' })
            f.engine.handleSessionReady({ sid: args[12]!, time: Date.now() })
            return { type: 'success', sessionId: args[12]! }
        }
        try {
            const call = () => action === 'resume' ? f.engine.resumeSession(f.source.id, 'ns') : f.engine.reopenSession(f.source.id, 'ns')
            const first = call()
            await entered
            const second = call()
            finish()
            const [r1, r2] = await Promise.all([first, second])
            expect(r1.type).toBe('success')
            expect(r2.type).toBe('success')
            expect(spawnCount).toBe(1)
        } finally { finish(); f.engine.stop() }
    })

    it('releases a fresh ownership rejection so source reconnection cannot trap lifecycle actions', async () => {
        const f = fixture()
        try {
            f.rpc.forkArchivedCodex = async () => {
                f.engine.handleSessionAlive({ sid: f.source.id, time: Date.now(), mode: 'remote' })
                return { error: 'Thread belongs to another Codex runtime', rollbackSafe: true }
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            expect((await f.engine.reopenSession(f.source.id, 'ns')).type).toBe('success')
        } finally { f.engine.stop() }
    })
    it.each(['offline', 'old-runner', 'queued', 'diverged', 'missing-native'])('rejects %s before reserving a child', async condition => {
        const f = fixture()
        try {
            if (condition === 'offline') f.engine.getMachine(f.machineId)!.active = false
            if (condition === 'old-runner') f.engine.getMachine(f.machineId)!.metadata!.capabilities = []
            if (condition === 'queued') f.store.messages.addMessage(f.source.id, { role: 'user', content: 'not invoked' }, 'queued')
            if (condition === 'diverged' || condition === 'missing-native') {
                const current = f.store.sessions.getSession(f.source.id)!
                f.store.sessions.updateSessionMetadata(f.source.id, {
                    ...current.metadata as Record<string, unknown>,
                    ...(condition === 'diverged' ? { conversationHistoryDiverged: true } : { codexSessionId: null })
                }, current.metadataVersion, 'ns')
                ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            expect(f.counts()).toEqual({ forks: 0, spawns: 0 })
        } finally { f.engine.stop() }
    })

    it('refuses an attached runtime source before the other eligibility checks', async () => {
        const f = fixture()
        try {
            const current = f.store.sessions.getSession(f.source.id)!
            f.store.sessions.updateSessionMetadata(f.source.id, {
                ...current.metadata as Record<string, unknown>,
                codexRuntime: { kind: 'attached', bindingId: randomUUID(), state: 'detached' },
                codexSessionId: null
            }, current.metadataVersion, 'ns')
            ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            // The attached refusal must win even though the source would
            // also fail the later eligibility guard (no native session id).
            expect(await f.engine.forkConversation(f.source.id, 'ns')).toEqual({
                type: 'error',
                message: 'Fork external threads in the owning desktop, then use berry-bot attach. The source was not reopened; retry the same fork to reconcile a pending operation.'
            })
            expect(f.counts()).toEqual({ forks: 0, spawns: 0 })
        } finally { f.engine.stop() }
    })

    it('preserves a pending reservation across sparse CLI writes and releases it explicitly after success', async () => {
        const f = fixture()
        try {
            const actual = f.rpc.forkArchivedCodex
            f.rpc.forkArchivedCodex = async (machine, request) => {
                const current = f.store.sessions.getSession(f.source.id)!
                const write = f.store.sessions.updateSessionMetadata(f.source.id,
                    { path: '/work', host: 'test' }, current.metadataVersion, 'ns')
                expect(write.result).toBe('success')
                const saved = f.store.sessions.getSession(f.source.id)!.metadata as Record<string, unknown>
                expect(saved.codexArchivedFork).toBeDefined()
                return actual.call(f.rpc, machine, request)
            }
            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result.type).toBe('success')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
        } finally { f.engine.stop() }
    })
    it('clears a reservation when native validation proves no mutation occurred', async () => {
        const f = fixture()
        try {
            f.rpc.forkArchivedCodex = async () => ({ error: 'Native source history is missing', rollbackSafe: true })
            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result.type).toBe('error')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            expect(f.counts().spawns).toBe(0)
        } finally { f.engine.stop() }
    })
    it('creates one independent child without activating or altering archived source history', async () => {
        const f = fixture()
        try {
            const before = f.store.messages.getAllMessages(f.source.id)
            const result = await f.engine.forkConversation(f.source.id, 'ns', 'boundary')
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            const child = f.engine.getSession(result.sessionId)!
            expect(child.metadata?.forkedFrom).toBe(f.source.id)
            expect(child.metadata?.codexSessionId).toBe('native-child')
            expect(child.active).toBe(true)
            expect(f.engine.getSession(f.source.id)?.active).toBe(false)
            expect(f.engine.getSession(f.source.id)?.metadata?.lifecycleState).toBe('archived')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            expect(f.store.messages.getAllMessages(f.source.id)).toEqual(before)
            expect(f.counts()).toEqual({ forks: 1, spawns: 1 })
        } finally { f.engine.stop() }
    })

    it('persists the reservation after lost native response, blocking reopen and delete until retry', async () => {
        const f = fixture()
        try {
            const actual = f.rpc.forkArchivedCodex
            let firstOperation: string | undefined
            f.rpc.forkArchivedCodex = async (_machine, request) => {
                firstOperation = request.operationId
                throw new Error('connection lost')
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            expect((await f.engine.reopenSession(f.source.id, 'ns')).type).toBe('error')
            expect((await f.engine.resumeSession(f.source.id, 'ns')).type).toBe('error')
            await expect(f.engine.deleteSession(f.source.id)).rejects.toThrow('pending')
            const reserved = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            expect((await f.engine.reopenSession(reserved, 'ns')).type).toBe('error')
            expect((await f.engine.forkConversation(reserved, 'ns')).type).toBe('error')
            const archiveFailure = await f.engine.archiveSession(reserved).catch(error => error)
            expect(archiveFailure).toBeInstanceOf(SessionDeleteConflict)
            expect(archiveFailure).toMatchObject({ code: 'archived_fork_pending' })
            await expect(f.engine.deleteSession(reserved)).rejects.toThrow('pending')
            f.rpc.forkArchivedCodex = async (machine, request) => {
                expect(request.operationId).toBe(firstOperation!)
                return actual.call(f.rpc, machine, request)
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('success')
        } finally { f.engine.stop() }
    })

    it('reconciles a failed launcher and reuses its native child without another fork', async () => {
        const f = fixture()
        try {
            const actual = f.rpc.spawnSession
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'launcher rejected', childStarted: false })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const childId = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            let stopped: string | undefined
            f.rpc.stopRunnerSession = async (_machine, id) => { stopped = id; return 'already_gone' }
            f.rpc.spawnSession = actual
            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result).toEqual({ type: 'success', sessionId: childId })
            expect(stopped).toBe(childId)
            expect(f.counts().forks).toBe(1)
        } finally { f.engine.stop() }
    })

    it('retries an interrupted historical fork with its reserved native boundary after sparse metadata replacement', async () => {
        const f = fixture()
        try {
            let original: ForkArchivedCodexRequest | undefined
            f.rpc.forkArchivedCodex = async (_machine, request) => {
                original = structuredClone(request)
                throw new Error('native response lost')
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns', 'boundary')).type).toBe('error')
            const current = f.store.sessions.getSession(f.source.id)!
            f.store.sessions.updateSessionMetadata(f.source.id, { path: '/work', host: 'test' }, current.metadataVersion, 'ns')
            ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            expect(f.engine.getSession(f.source.id)?.metadata?.conversationHistoryTurns).toBeUndefined()
            f.rpc.forkArchivedCodex = async (_machine, request) => {
                expect(request).toEqual(original!)
                return { nativeSessionId: 'native-child' }
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns', 'boundary')).type).toBe('success')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('does not complete an active child retry until native readiness is confirmed again', async () => {
        const f = fixture()
        try {
            f.rpc.spawnSession = async (...args) => {
                f.engine.handleSessionAlive({ sid: args[12]!, time: Date.now(), mode: 'remote' })
                return { type: 'error', message: 'startup interrupted', childStarted: false }
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const child = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            let completed = false
            const retry = f.engine.forkConversation(f.source.id, 'ns').then(result => { completed = true; return result })
            await new Promise(resolve => setTimeout(resolve, 10))
            expect(completed).toBe(false)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeDefined()
            f.engine.handleSessionReady({ sid: child, time: Date.now() })
            expect(await retry).toEqual({ type: 'success', sessionId: child })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('accepts a late native-ready binding after an ambiguous spawn acknowledgement', async () => {
        const f = fixture()
        try {
            f.rpc.spawnSession = async (...args) => {
                setTimeout(() => {
                    f.engine.handleSessionAlive({ sid: args[12]!, time: Date.now(), mode: 'remote' })
                    f.engine.handleSessionReady({ sid: args[12]!, time: Date.now() })
                }, 10)
                return { type: 'error', message: 'spawn acknowledgement timed out' }
            }
            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result.type).toBe('success')
            expect(f.counts().forks).toBe(1)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('rejects wrong namespace and stale historical boundary before creating reservations', async () => {
        const f = fixture()
        try {
            expect((await f.engine.forkConversation(f.source.id, 'other')).type).toBe('error')
            expect((await f.engine.forkConversation(f.source.id, 'ns', 'missing')).type).toBe('error')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            expect(f.counts()).toEqual({ forks: 0, spawns: 0 })
        } finally { f.engine.stop() }
    })
})

describe('stale Codex resume fence reconciliation', () => {
    function setPending(
        f: ReturnType<typeof fixture>,
        pending: { machineId: string; nativeSessionId: string; startedAt?: number; runnerStartedAt?: number }
    ): void {
        const current = f.store.sessions.getSession(f.source.id)!
        const result = f.store.sessions.updateSessionMetadata(
            f.source.id,
            { ...current.metadata as Record<string, unknown>, codexResumePending: pending },
            current.metadataVersion,
            'ns',
            { touchUpdatedAt: false }
        )
        expect(result.result).toBe('success')
        ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } })
            .sessionCache.refreshSession(f.source.id)
    }

    it.each(['resume', 'reopen'] as const)('releases a fence via %s when the runner generation that took the resume restarted', async action => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 1_000 }
            const spawn = f.rpc.spawnSession
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'startup unconfirmed' })
            await f.engine.resumeSession(f.source.id, 'ns')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toMatchObject({
                machineId: f.machineId, nativeSessionId: 'native-source', runnerStartedAt: 1_000
            })
            // The fence is past the spawn grace, then the runner restarts.
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 120_000,
                runnerStartedAt: 1_000
            })
            machine.runnerState = { status: 'running', startedAt: 2_000 }
            f.rpc.stopRunnerSession = async () => 'unknown'
            f.rpc.spawnSession = spawn
            const result = action === 'resume'
                ? await f.engine.resumeSession(f.source.id, 'ns')
                : await f.engine.reopenSession(f.source.id, 'ns')
            expect(result.type).toBe('success')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('does not trust a runner-generation mismatch during the spawn grace', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 2_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now(),
                runnerStartedAt: 1_000
            })
            f.rpc.stopRunnerSession = async () => 'unknown'
            const result = await f.engine.resumeSession(f.source.id, 'ns')
            expect(result).toMatchObject({ type: 'error', message: 'Codex resume startup is still unconfirmed', code: 'resume_failed' })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
        } finally { f.engine.stop() }
    })

    it('releases a fence older than any Codex startup budget on the same runner', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 1_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 6 * 60_000,
                runnerStartedAt: 1_000
            })
            f.rpc.stopRunnerSession = async () => 'unknown'
            const result = await f.engine.resumeSession(f.source.id, 'ns')
            expect(result.type).toBe('success')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('releases a legacy fence (no timestamps) after the engine spawn grace when a runner answers unknown', async () => {
        const f = fixture()
        try {
            setPending(f, { machineId: f.machineId, nativeSessionId: 'native-source' })
            ;(f.engine as unknown as { codexResumeFenceBootAt: number }).codexResumeFenceBootAt = Date.now() - 120_000
            f.rpc.stopRunnerSession = async () => 'unknown'
            const result = await f.engine.resumeSession(f.source.id, 'ns')
            expect(result.type).toBe('success')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('keeps a legacy fence fenced during the engine spawn grace', async () => {
        const f = fixture()
        try {
            setPending(f, { machineId: f.machineId, nativeSessionId: 'native-source' })
            f.rpc.stopRunnerSession = async () => 'unknown'
            const result = await f.engine.resumeSession(f.source.id, 'ns')
            expect(result).toMatchObject({ type: 'error', message: 'Codex resume startup is still unconfirmed', code: 'resume_failed' })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
        } finally { f.engine.stop() }
    })

    it('archives after the runner answers unknown for a fence older than the stale budget on the same runner', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 1_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 6 * 60_000,
                runnerStartedAt: 1_000
            })
            f.rpc.killSession = async () => ({})
            f.rpc.stopRunnerSession = async () => 'unknown'
            await f.engine.archiveSession(f.source.id)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('archives after a stale fence is proven absent by a newer runner generation', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 1_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 120_000,
                runnerStartedAt: 1_000
            })
            machine.runnerState = { status: 'running', startedAt: 2_000 }
            f.rpc.killSession = async () => ({})
            f.rpc.stopRunnerSession = async () => 'unknown'
            await f.engine.archiveSession(f.source.id)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
            expect(f.engine.getSession(f.source.id)?.metadata?.lifecycleState).toBe('archived')
        } finally { f.engine.stop() }
    })

    it('deletes after a stale fence is proven absent, but refuses a fresh unconfirmed fence', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 1_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now(),
                runnerStartedAt: 1_000
            })
            f.rpc.stopRunnerSession = async () => 'unknown'
            await expect(f.engine.deleteSession(f.source.id)).rejects.toThrow('Codex resume startup is unconfirmed')
            expect(f.engine.getSession(f.source.id)).toBeDefined()

            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 120_000,
                runnerStartedAt: 1_000
            })
            machine.runnerState = { status: 'running', startedAt: 2_000 }
            await f.engine.deleteSession(f.source.id)
            expect(f.engine.getSession(f.source.id)).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('surfaces a typed delete conflict with the pending code for a fresh unconfirmed fence', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 1_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now(),
                runnerStartedAt: 1_000
            })
            f.rpc.stopRunnerSession = async () => 'unknown'
            let thrown: unknown
            try { await f.engine.deleteSession(f.source.id) } catch (error) { thrown = error }
            expect(thrown).toBeInstanceOf(SessionDeleteConflict)
            expect((thrown as SessionDeleteConflict).code).toBe('codex_resume_pending')
        } finally { f.engine.stop() }
    })

    it('keeps a stale fence while the recorded device is offline or unknown', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 1_000 }
            f.rpc.stopRunnerSession = async () => 'unknown'
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 6 * 60_000,
                runnerStartedAt: 1_000
            })
            machine.active = false
            await expect(f.engine.deleteSession(f.source.id)).rejects.toMatchObject({ code: 'codex_resume_pending' })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()

            // Missing machine row: same fail-closed result, no age-based clear.
            setPending(f, {
                machineId: 'missing-machine',
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 6 * 60_000,
                runnerStartedAt: 1_000
            })
            await expect(f.engine.deleteSession(f.source.id)).rejects.toMatchObject({ code: 'codex_resume_pending' })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
        } finally { f.engine.stop() }
    })

    it.each([
        ['timeout', new RunnerStopRpcError(true, new Error('timeout'))],
        ['unavailable', new RunnerStopRpcError(false, new Error('unavailable'))],
        ['target-missing', new RpcTargetMissingError('stop-session', 'socket-disconnected')]
    ])('keeps a stale fence when the runner stop RPC fails (%s)', async (_label, stopError) => {
        const f = fixture()
        const warn = spyOn(console, 'warn').mockImplementation(() => {})
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 2_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 6 * 60_000,
                runnerStartedAt: 1_000
            })
            f.rpc.stopRunnerSession = async () => { throw stopError }
            const result = await f.engine.resumeSession(f.source.id, 'ns')
            expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
            expect(warn).toHaveBeenCalled()
        } finally { warn.mockRestore(); f.engine.stop() }
    })

    it('fails closed on a future-skewed startedAt instead of clearing the fence early', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 1_000 }
            f.rpc.stopRunnerSession = async () => 'unknown'
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() + 10 * 60_000,
                runnerStartedAt: 1_000
            })
            const result = await f.engine.resumeSession(f.source.id, 'ns')
            expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()

            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() + 1_000,
                runnerStartedAt: 1_000
            })
            const again = await f.engine.resumeSession(f.source.id, 'ns')
            expect(again).toMatchObject({ type: 'error', code: 'resume_failed' })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
        } finally { f.engine.stop() }
    })

    it.each([
        ['timeout', new RunnerStopRpcError(true, new Error('timeout')), 'archive-cleanup-timeout', 503],
        ['unavailable', new RpcTargetMissingError('stop-session', 'socket-disconnected'), 'archive-cleanup-unavailable', 503]
    ])('never turns an archive stop %s into success even with a stale fence', async (_label, stopError, code, status) => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 1_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 6 * 60_000,
                runnerStartedAt: 1_000
            })
            f.rpc.killSession = async () => ({})
            f.rpc.stopRunnerSession = async () => { throw stopError }
            const failure = await f.engine.archiveSession(f.source.id).catch(error => error)
            expect(failure).toBeInstanceOf(ArchiveCleanupError)
            expect(failure).toMatchObject({ code, status })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
        } finally { f.engine.stop() }
    })

    it('holds the history-action lock while reconciling a pending fence before forking', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 2_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 120_000,
                runnerStartedAt: 1_000
            })
            let release!: (status: 'already_gone') => void
            let entered!: () => void
            const stopStarted = new Promise<void>(resolve => { entered = resolve })
            let stopCalls = 0
            f.rpc.stopRunnerSession = () => {
                stopCalls++
                entered()
                return new Promise<'already_gone'>(resolve => { release = resolve })
            }
            const forking = f.engine.forkConversation(f.source.id, 'ns')
            await stopStarted
            const second = await f.engine.forkConversation(f.source.id, 'ns')
            expect(second).toEqual({ type: 'error', message: 'Conversation history action already in progress' })
            let deleteError: unknown
            try { await f.engine.deleteSession(f.source.id) } catch (error) { deleteError = error }
            expect(deleteError).toBeInstanceOf(SessionDeleteConflict)
            expect((deleteError as SessionDeleteConflict).code).toBe('history_action_in_flight')
            expect(stopCalls).toBe(1)
            expect(f.counts().forks).toBe(0)
            release('already_gone')
            const result = await forking
            expect(result.type).toBe('success')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('refuses a fork during spawn grace without stopping the starting resume', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 2_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now(),
                runnerStartedAt: 1_000
            })
            let stopCalls = 0
            f.rpc.stopRunnerSession = async () => { stopCalls++; return 'already_gone' }
            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result).toEqual({
                type: 'error',
                message: 'Codex resume startup is unconfirmed; retry resume or archive to confirm its process stopped before forking'
            })
            expect(stopCalls).toBe(0)
            expect(f.counts().forks).toBe(0)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
        } finally { f.engine.stop() }
    })

    it('clears a legacy fence whose timestamps were auto-filled while reconciling', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 1_000 }
            setPending(f, { machineId: f.machineId, nativeSessionId: 'native-source' })
            f.rpc.stopRunnerSession = async () => {
                // Simulate the hub auto-filling the legacy fence's timestamps
                // while the stop RPC was in flight.
                setPending(f, {
                    machineId: f.machineId,
                    nativeSessionId: 'native-source',
                    startedAt: Date.now(),
                    runnerStartedAt: 1_000
                })
                return 'already_gone'
            }
            await f.engine.deleteSession(f.source.id)
            expect(f.engine.getSession(f.source.id)).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('writes only finite non-negative integer fence timestamps', () => {
        const f = fixture()
        try {
            const write = (f.engine as unknown as {
                writeCodexResumePending: (sessionId: string, namespace: string, pending: Record<string, unknown> | undefined) => void
            }).writeCodexResumePending.bind(f.engine)
            write(f.source.id, 'ns', {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: -5,
                runnerStartedAt: Number.POSITIVE_INFINITY
            })
            const sanitized = f.engine.getSession(f.source.id)?.metadata?.codexResumePending
            expect(Number.isInteger(sanitized?.startedAt)).toBe(true)
            expect(sanitized?.startedAt).toBeGreaterThanOrEqual(0)
            expect(sanitized?.runnerStartedAt).toBeUndefined()

            write(f.source.id, 'ns', {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: 123,
                runnerStartedAt: 456
            })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toMatchObject({
                startedAt: 123,
                runnerStartedAt: 456
            })
        } finally { f.engine.stop() }
    })

    it('keeps still_alive blocking even when the fence is old', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 2_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 6 * 60_000,
                runnerStartedAt: 1_000
            })
            f.rpc.stopRunnerSession = async () => 'still_alive'
            const result = await f.engine.resumeSession(f.source.id, 'ns')
            expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
        } finally { f.engine.stop() }
    })

    it('does not clear a newer fence that replaced the one being reconciled', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 2_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 300_000,
                runnerStartedAt: 1_000
            })
            let release!: (status: 'unknown') => void
            f.rpc.stopRunnerSession = () => new Promise<'unknown'>(resolve => { release = resolve })
            const deleting = f.engine.deleteSession(f.source.id)
            await new Promise(resolve => setTimeout(resolve, 0))
            const freshStartedAt = Date.now() + 1
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: freshStartedAt,
                runnerStartedAt: 2_000
            })
            release('unknown')
            await expect(deleting).rejects.toBeInstanceOf(SessionDeleteConflict)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toMatchObject({
                startedAt: freshStartedAt,
                runnerStartedAt: 2_000
            })
        } finally { f.engine.stop() }
    })

    it('reconciles a stale fence before forking instead of refusing forever', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 2_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 120_000,
                runnerStartedAt: 1_000
            })
            f.rpc.stopRunnerSession = async () => 'unknown'
            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result.type).toBe('success')
            expect(f.counts().forks).toBe(1)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('does not allow a stale fence to skip the spawn grace for a new runner generation', async () => {
        const f = fixture()
        try {
            const machine = f.engine.getMachine(f.machineId)!
            machine.runnerState = { status: 'running', startedAt: 2_000 }
            setPending(f, {
                machineId: f.machineId,
                nativeSessionId: 'native-source',
                startedAt: Date.now() - 10_000,
                runnerStartedAt: 1_000
            })
            f.rpc.stopRunnerSession = async () => 'unknown'
            const result = await f.engine.resumeSession(f.source.id, 'ns')
            expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
        } finally { f.engine.stop() }
    })
})
