import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodexRuntimeRecord } from '@/codex/shared/registry'
import type { startRunnerControlServer } from './controlServer'

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    readRuntimes: vi.fn(),
    findRuntime: vi.fn(),
    saveRuntime: vi.fn(),
    runtimeControl: vi.fn(),
    reapOrphans: vi.fn<typeof import('./orphanReap')['reapRunnerSpawnedOrphans']>(),
    kill: vi.fn(),
    isProcessAlive: vi.fn<(pid: number) => boolean>(),
    getProcessStartMarker: vi.fn<(pid: number) => string | null>(),
}))

vi.mock('./controlServer', () => ({ startRunnerControlServer: mocks.controlServer }))
vi.mock('./controlClient', () => ({
    isRunnerRunningCurrentlyInstalledHappyVersion: async () => false,
    stopRunner: async () => {},
}))
vi.mock('@/persistence', async importOriginal => ({
    ...await importOriginal<typeof import('@/persistence')>(),
    acquireRunnerLock: async () => ({}),
}))
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: async () => ({ machineId: 'machine' }) }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), debugLargeJson: vi.fn(), info: vi.fn(), warn: vi.fn() } }))
vi.mock('@/ui/doctor', () => ({ getEnvironmentInfo: () => ({}) }))
vi.mock('@/codex/shared/registry', () => ({
    readRuntimes: mocks.readRuntimes,
    findRuntime: mocks.findRuntime,
    saveRuntime: mocks.saveRuntime,
    runtimeAuthHash: () => 'test-auth',
    runtimeMayBeAlive: (record: CodexRuntimeRecord) =>
        mocks.isProcessAlive(record.pid) || Boolean(record.serverPid && mocks.isProcessAlive(record.serverPid)),
}))
vi.mock('@/codex/shared/frontend', () => ({
    runtimeControl: mocks.runtimeControl,
}))
vi.mock('@/runner/orphanReap', () => ({
    reapRunnerSpawnedOrphans: mocks.reapOrphans,
    findStopSessionOrphanTargets: vi.fn(),
}))
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: () => false,
    isProcessAlive: (pid: number) => mocks.isProcessAlive(pid),
    getProcessStartMarker: (pid: number) => mocks.getProcessStartMarker(pid),
    killProcess: mocks.kill,
    killProcessTreeByPid: mocks.kill,
    killProcessByChildProcess: mocks.kill,
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

describe('runner stop confirmation after shared Codex tracking loss', () => {
    let stopSession: Parameters<typeof startRunnerControlServer>[0]['stopSession']
    let reportSession: Parameters<typeof startRunnerControlServer>[0]['onHappySessionWebhook']
    let record: CodexRuntimeRecord
    let home: string
    const originalStateFile = configuration.runnerStateFile

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'berry-bot-stop-confirm-'))
        const captured = new Error('control handlers captured before runner networking')
        mocks.controlServer.mockImplementation(async handlers => {
            stopSession = handlers.stopSession
            reportSession = handlers.onHappySessionWebhook
            throw captured
        })
        // Stop startup at control-server registration. Exercise its real closure
        // without installing process handlers, taking a lock, or connecting a hub.
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(() => { throw captured })
        vi.stubEnv('BERRY_RUNNER_HANDOFF_FROM_PID', '')
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        writeFileSync(join(home, 'runner.json.verified-exits.json'), JSON.stringify(['exited']))
        // Seed the runner's recovered shared-session map from a live Codex
        // runtime binding for `recovered-session` during startup.
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.getProcessStartMarker.mockReturnValue('generation')
        mocks.readRuntimes.mockResolvedValue([{
            id: 'recovered-runtime', pid: 42, marker: 'generation', endpoint: 'unused',
            command: 'codex', args: [], codexHome: home, hub: configuration.apiUrl, authHash: 'test-auth',
            sessions: { 'recovered-session': { threadId: 'thread', namespace: 'test', active: true } },
        }])
        try {
            await expect(startRunner()).rejects.toBe(captured)
            expect(stopSession!).toBeTypeOf('function')
        } finally {
            vi.restoreAllMocks()
            vi.unstubAllEnvs()
        }
    })

    // The captured control handler still reads the service stop fence; keep it in this fixture
    // until all invocations finish, even when another worker stops the shared test process.
    afterAll(() => {
        Object.defineProperty(configuration, 'runnerStateFile', { value: originalStateFile, configurable: true })
        rmSync(home, { recursive: true, force: true })
    })

    beforeEach(() => {
        vi.clearAllMocks()
        record = {
            id: 'runtime', pid: 42, marker: 'generation', endpoint: 'unused',
            command: 'codex', args: [], codexHome: home,
            hub: configuration.apiUrl, authHash: 'test-auth',
            pendingCreations: [],
            sessions: { target: { threadId: 'thread', namespace: 'test', active: false } },
        }
        mocks.readRuntimes.mockResolvedValue([record])
        mocks.findRuntime.mockResolvedValue(undefined)
        mocks.saveRuntime.mockResolvedValue(undefined)
        mocks.runtimeControl.mockResolvedValue({ stopped: true })
        mocks.reapOrphans.mockResolvedValue(null)
        mocks.kill.mockResolvedValue(true)
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.getProcessStartMarker.mockReturnValue('generation')
    })

    it('confirms the last inactive root without tracking or an exit tombstone', async () => {
        await expect(stopSession('target')).resolves.toBe('stopped')
        expect(mocks.reapOrphans).toHaveBeenCalledWith('target', expect.any(Object))
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('also confirms an inactive root while preserving a live sibling', async () => {
        record.sessions.sibling = { threadId: 'other', namespace: 'test', active: true }
        await expect(stopSession('target')).resolves.toBe('stopped')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('does not treat an active root as stopped when runtime control is unavailable', async () => {
        record.sessions.target.active = true
        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.reapOrphans).not.toHaveBeenCalled()
    })

    it('does not infer success from an absent binding', async () => {
        record.sessions = {}
        await expect(stopSession('target')).resolves.toBe('unknown')
    })

    it('lets verified exit confirm stop despite an unrelated protected wrapper', async () => {
        record.sessions = {}
        reportSession('other', { hostPid: 4242, startedBy: 'terminal', capabilities: { concurrentClients: true } } as Parameters<typeof reportSession>[1])
        await expect(stopSession('exited')).resolves.toBe('already_gone')
        await expect(stopSession('target')).resolves.toBe('unknown')
    })

    it('still refuses when the orphan sweep cannot establish exit', async () => {
        mocks.reapOrphans.mockResolvedValue('still_alive')
        await expect(stopSession('target')).resolves.toBe('still_alive')
    })

    it('does not use a binding from another hub or auth namespace', async () => {
        record.hub = 'another-hub'
        await expect(stopSession('target')).resolves.toBe('unknown')
        record.hub = configuration.apiUrl
        record.authHash = 'another-auth'
        await expect(stopSession('target')).resolves.toBe('unknown')
    })

    it('keeps raw PID confirmation fail-closed without a start marker', async () => {
        await expect(stopSession('PID-42')).resolves.toBe('unknown')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('reaps an orphaned app-server when its shared runtime wrapper is gone', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        const alive = new Set([43])
        mocks.isProcessAlive.mockImplementation(pid => alive.has(pid))
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 43 ? 'server-generation' : null)
        mocks.kill.mockImplementation(async (pid: number) => {
            alive.delete(pid)
            return true
        })

        await expect(stopSession('target')).resolves.toBe('stopped')
        expect(mocks.kill).toHaveBeenCalledWith(43, false, undefined, undefined)
        expect(mocks.saveRuntime).toHaveBeenCalledWith(expect.objectContaining({
            sessions: expect.objectContaining({
                target: expect.objectContaining({ active: false })
            }),
            pendingCreations: []
        }))
    })

    it('retires a dead app-server generation on a recycled PID without killing it', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        mocks.isProcessAlive.mockImplementation(pid => pid === 43)
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 43 ? 'recycled-generation' : null)

        await expect(stopSession('target')).resolves.toBe('stopped')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).toHaveBeenCalledWith(expect.objectContaining({
            sessions: expect.objectContaining({
                target: expect.objectContaining({ active: false })
            })
        }))
    })

    it('fails closed when the orphaned app-server start marker cannot be read', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        mocks.isProcessAlive.mockImplementation(pid => pid === 43)
        mocks.getProcessStartMarker.mockReturnValue(null)

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('fails closed when the shared runtime wrapper marker cannot be verified', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.getProcessStartMarker.mockReturnValue(null)

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('retires an active binding with no live wrapper or app-server process', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        mocks.isProcessAlive.mockReturnValue(false)

        await expect(stopSession('target')).resolves.toBe('stopped')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).toHaveBeenCalledWith(expect.objectContaining({
            sessions: expect.objectContaining({
                target: expect.objectContaining({ active: false })
            })
        }))
    })

    it('fails closed when the orphaned app-server marker is missing', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        mocks.isProcessAlive.mockImplementation(pid => pid === 43)
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 43 ? 'some-marker' : null)

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('fails closed when the wrapper marker is empty', async () => {
        record.marker = ''
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.getProcessStartMarker.mockReturnValue('generation')

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('fails closed when the orphaned runtime has no serverPid', async () => {
        record.sessions.target.active = true
        mocks.isProcessAlive.mockImplementation(pid => pid === 42)

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('does not reap an orphaned runtime that still has an active sibling binding', async () => {
        record.sessions.target.active = true
        record.sessions.sibling = { threadId: 'other', namespace: 'test', active: true }
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        mocks.isProcessAlive.mockImplementation(pid => pid === 43)
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 43 ? 'server-generation' : null)

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('fails closed when killing the orphan app-server fails or throws', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        const alive = new Set([43])
        mocks.isProcessAlive.mockImplementation(pid => alive.has(pid))
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 43 ? 'server-generation' : null)
        mocks.kill.mockRejectedValueOnce(new Error('kill failed'))

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('fails closed when retiring the runtime binding cannot be persisted', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        const alive = new Set([43])
        mocks.isProcessAlive.mockImplementation(pid => alive.has(pid))
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 43 ? 'server-generation' : null)
        mocks.kill.mockImplementation(async (pid: number) => {
            alive.delete(pid)
            return true
        })
        mocks.saveRuntime.mockRejectedValueOnce(new Error('disk full'))

        await expect(stopSession('target')).resolves.toBe('still_alive')
    })

    it('recovers a live shared wrapper when runtime control fails', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        mocks.findRuntime.mockResolvedValue(record)
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))
        const alive = new Set([42, 43])
        mocks.isProcessAlive.mockImplementation(pid => alive.has(pid))
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 42 ? 'generation' : 'server-generation')
        mocks.kill.mockImplementation(async (pid: number) => {
            alive.delete(pid)
            return true
        })

        await expect(stopSession('target')).resolves.toBe('stopped')
        expect(mocks.kill).toHaveBeenCalledWith(42, false, undefined, undefined)
        expect(mocks.saveRuntime).toHaveBeenCalledWith(expect.objectContaining({
            sessions: expect.objectContaining({
                target: expect.objectContaining({ active: false })
            }),
            pendingCreations: []
        }))
    })

    it('keeps a live shared wrapper with an active sibling when control fails', async () => {
        record.sessions.target.active = true
        record.sessions.sibling = { threadId: 'other', namespace: 'test', active: true }
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        mocks.findRuntime.mockResolvedValue(record)
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 42 ? 'generation' : 'server-generation')

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('keeps a live shared wrapper with unconfirmed creations when control fails', async () => {
        record.sessions.target.active = true
        record.pendingCreations = ['unknown-thread']
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        mocks.findRuntime.mockResolvedValue(record)
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 42 ? 'generation' : 'server-generation')

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('fails closed when an owned runtime still has unconfirmed creations', async () => {
        record.sessions.target.active = true
        record.pendingCreations = ['pending-thread']
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        const alive = new Set([43])
        mocks.isProcessAlive.mockImplementation(pid => alive.has(pid))
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 43 ? 'server-generation' : null)
        mocks.kill.mockImplementation(async (pid: number) => {
            alive.delete(pid)
            return true
        })

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('retires an attached runtime binding without killing when its wrapper is gone', async () => {
        const attached: CodexRuntimeRecord = {
            ...record,
            kind: 'attached',
            command: '',
            args: [],
            pendingCreations: ['keep-me'],
            sessions: { target: { threadId: 'thread', namespace: 'test', active: true } },
        }
        delete attached.serverPid
        delete attached.serverMarker
        mocks.findRuntime.mockResolvedValue(attached)
        mocks.readRuntimes.mockResolvedValue([attached])
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))
        mocks.isProcessAlive.mockReturnValue(false)

        await expect(stopSession('target')).resolves.toBe('stopped')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).toHaveBeenCalledWith(expect.objectContaining({
            sessions: expect.objectContaining({
                target: expect.objectContaining({ active: false })
            }),
            pendingCreations: ['keep-me']
        }))
    })

    it('reaps from a fresh registry snapshot when runtime control fails and the wrapper died', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        const stale = { ...record, serverPid: 99, serverMarker: 'stale-server' }
        mocks.findRuntime.mockResolvedValue(stale)
        mocks.readRuntimes.mockResolvedValue([record])
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))
        const alive = new Set([43])
        mocks.isProcessAlive.mockImplementation(pid => alive.has(pid))
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 43 ? 'server-generation' : null)
        mocks.kill.mockImplementation(async (pid: number) => {
            alive.delete(pid)
            return true
        })

        await expect(stopSession('target')).resolves.toBe('stopped')
        expect(mocks.kill).toHaveBeenCalledWith(43, false, undefined, undefined)
        expect(mocks.kill).not.toHaveBeenCalledWith(99, false, undefined, undefined)
        expect(mocks.saveRuntime).toHaveBeenCalledWith(expect.objectContaining({
            serverPid: 43,
            sessions: expect.objectContaining({
                target: expect.objectContaining({ active: false })
            })
        }))
    })

    it('reaps a fresh snapshot whose wrapper PID was recycled after control failed', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        mocks.findRuntime.mockResolvedValue(record)
        mocks.readRuntimes.mockResolvedValue([record])
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))
        const alive = new Set([42, 43])
        mocks.isProcessAlive.mockImplementation(pid => alive.has(pid))
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 42 ? 'recycled-wrapper' : 'server-generation')
        mocks.kill.mockImplementation(async (pid: number) => {
            alive.delete(pid)
            return true
        })

        await expect(stopSession('target')).resolves.toBe('stopped')
        expect(mocks.kill).toHaveBeenCalledWith(43, false, undefined, undefined)
        expect(mocks.kill).not.toHaveBeenCalledWith(42, false, undefined, undefined)
    })

    it('recovers from a fresh registry snapshot when control fails and the wrapper is alive', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        const stale: CodexRuntimeRecord = {
            ...record,
            sessions: {
                target: { threadId: 'thread', namespace: 'test', active: true },
                staleSibling: { threadId: 'other', namespace: 'test', active: true },
            },
        }
        mocks.findRuntime.mockResolvedValue(stale)
        mocks.readRuntimes.mockResolvedValue([record])
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))
        const alive = new Set([42, 43])
        mocks.isProcessAlive.mockImplementation(pid => alive.has(pid))
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 42 ? 'generation' : 'server-generation')
        mocks.kill.mockImplementation(async (pid: number) => {
            alive.delete(pid)
            return true
        })

        await expect(stopSession('target')).resolves.toBe('stopped')
        expect(mocks.kill).toHaveBeenCalledWith(42, false, undefined, undefined)
        expect(mocks.kill).toHaveBeenCalledWith(43, false, undefined, undefined)
    })

    it('refuses recovery when the fresh registry snapshot gained an active sibling', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        const stale: CodexRuntimeRecord = {
            ...record,
            sessions: { target: { threadId: 'thread', namespace: 'test', active: true } },
        }
        const fresh: CodexRuntimeRecord = {
            ...record,
            sessions: {
                target: { threadId: 'thread', namespace: 'test', active: true },
                sibling: { threadId: 'other', namespace: 'test', active: true },
            },
        }
        mocks.findRuntime.mockResolvedValue(stale)
        mocks.readRuntimes.mockResolvedValue([fresh])
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 42 ? 'generation' : 'server-generation')

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('refuses recovery when the fresh registry snapshot gained unconfirmed creations', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        const stale: CodexRuntimeRecord = { ...record, pendingCreations: [] }
        const fresh: CodexRuntimeRecord = { ...record, pendingCreations: ['new-pending'] }
        mocks.findRuntime.mockResolvedValue(stale)
        mocks.readRuntimes.mockResolvedValue([fresh])
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.getProcessStartMarker.mockImplementation(pid => pid === 42 ? 'generation' : 'server-generation')

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('keeps fail-closed when the registry is unreadable after runtime control fails', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        mocks.findRuntime.mockResolvedValue(record)
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))
        mocks.readRuntimes.mockRejectedValue(new Error('corrupt registry'))

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('keeps fail-closed when the fresh snapshot wrapper marker is unreadable after control fails', async () => {
        record.sessions.target.active = true
        record.serverPid = 43
        record.serverMarker = 'server-generation'
        mocks.findRuntime.mockResolvedValue(record)
        mocks.readRuntimes.mockResolvedValue([record])
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.getProcessStartMarker.mockReturnValue(null)

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
    })

    it('confirms stop and remembers a tombstone when control fails and the fresh binding is gone', async () => {
        const sessionId = 'target-gone'
        const stale: CodexRuntimeRecord = {
            ...record,
            sessions: { [sessionId]: { threadId: 'thread', namespace: 'test', active: true } },
        }
        const fresh: CodexRuntimeRecord = { ...record, sessions: {} }
        mocks.findRuntime.mockResolvedValue(stale)
        mocks.readRuntimes.mockResolvedValue([fresh])
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))

        await expect(stopSession(sessionId)).resolves.toBe('stopped')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
        expect(JSON.parse(readFileSync(join(home, 'runner.json.verified-exits.json'), 'utf8'))).toContain(sessionId)
    })

    it('confirms stop and remembers a tombstone when control fails and the fresh binding is inactive', async () => {
        const sessionId = 'target-inactive'
        const stale: CodexRuntimeRecord = {
            ...record,
            sessions: { [sessionId]: { threadId: 'thread', namespace: 'test', active: true } },
        }
        const fresh: CodexRuntimeRecord = {
            ...record,
            sessions: { [sessionId]: { threadId: 'thread', namespace: 'test', active: false } },
        }
        mocks.findRuntime.mockResolvedValue(stale)
        mocks.readRuntimes.mockResolvedValue([fresh])
        mocks.runtimeControl.mockRejectedValue(new Error('control timed out'))

        await expect(stopSession(sessionId)).resolves.toBe('stopped')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(mocks.saveRuntime).not.toHaveBeenCalled()
        expect(JSON.parse(readFileSync(join(home, 'runner.json.verified-exits.json'), 'utf8'))).toContain(sessionId)
    })

    it('fails closed on unreadable strict registry when non-strict read shows an active Codex binding', async () => {
        record.sessions.target.active = true
        mocks.findRuntime.mockResolvedValue(undefined)
        mocks.readRuntimes.mockImplementation(async (options?: { strict?: boolean }) => {
            if (options?.strict) throw new Error('corrupt registry')
            return [record]
        })

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.reapOrphans).not.toHaveBeenCalled()
    })

    it('fails closed on unreadable strict registry when non-strict read shows shared root siblings', async () => {
        record.sessions.target = { threadId: 'thread', namespace: 'test', active: false }
        record.sessions.sibling = { threadId: 'other', namespace: 'test', active: true }
        mocks.findRuntime.mockResolvedValue(undefined)
        mocks.readRuntimes.mockImplementation(async (options?: { strict?: boolean }) => {
            if (options?.strict) throw new Error('corrupt registry')
            return [record]
        })

        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.reapOrphans).not.toHaveBeenCalled()
    })

    it('preserves the non-Codex stop behavior when the strict registry is unreadable', async () => {
        mocks.findRuntime.mockResolvedValue(undefined)
        mocks.readRuntimes.mockImplementation(async (options?: { strict?: boolean }) => {
            if (options?.strict) throw new Error('corrupt registry')
            return []
        })

        await expect(stopSession('plain-non-codex')).resolves.toBe('unknown')
    })

    it('fails closed on unreadable strict registry for a recovered shared Codex session', async () => {
        mocks.findRuntime.mockResolvedValue(undefined)
        mocks.readRuntimes.mockImplementation(async (options?: { strict?: boolean }) => {
            if (options?.strict) throw new Error('corrupt registry')
            return []
        })

        await expect(stopSession('recovered-session')).resolves.toBe('still_alive')
        expect(mocks.reapOrphans).not.toHaveBeenCalled()
    })
})
