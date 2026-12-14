import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * A runner asked to stop while the hub cannot be reached.
 *
 * The stop tells the hub the runner is shutting down, bounded to three seconds. The runner also keeps a
 * one-second fallback that forces exit code 1 when a start malfunctions before the cleanup can run at all.
 * With the hub away the three seconds are longer than the one, so the fallback wins: the stop ends as
 * exit code 1. That is on purpose (decided 2026-12-06): each of the two lines this runner was merged
 * from ended the same way on its own, and having the stop wait out the three seconds instead is a design
 * change still to be made or not. What must hold is that it is an honest exit 1 — the log says the
 * cleanup did not finish, not that the startup malfunctioned — and never a silent hang; and that a hub
 * that answers still gives a clean stop (the last test of run.launchHandover.test.ts).
 *
 * The stand-in for the machine client answers the runner-state update after three seconds, as the real
 * one does on a socket the hub does not answer (it waits out its own deadline).
 */

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    reapOrphans: vi.fn<typeof import('./orphanReap')['reapRunnerSpawnedOrphans']>(),
    kill: vi.fn(),
    isProcessAlive: vi.fn<(pid: number) => boolean>(() => true),
    spawnHappyCLI: vi.fn(),
    /** Every runner-state update the runner asked for: when, and when it was answered (null while it waits). */
    stateUpdates: [] as Array<{ askedAt: number; answeredAt: number | null }>,
    /** Every exit the runner asked for: the code, and when. The mock does not end the process. */
    exits: [] as Array<{ code: number; at: number }>,
    debugs: [] as string[],
}))

vi.mock('./controlServer', () => ({ startRunnerControlServer: mocks.controlServer }))
vi.mock('./controlClient', () => ({
    isRunnerRunningCurrentlyInstalledHappyVersion: async () => false,
    stopRunner: async () => {},
    getInstalledCliMtimeMs: () => undefined,
    waitForRunnerHandoff: async () => false,
    cleanupRunnerState: async () => {},
}))
vi.mock('@/persistence', async importOriginal => ({
    ...await importOriginal<typeof import('@/persistence')>(),
    acquireRunnerLock: async () => ({}),
    releaseRunnerLock: async () => {},
}))
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: async () => ({ machineId: 'machine' }) }))
vi.mock('@/ui/logger', () => ({
    logger: {
        debug: (...args: unknown[]) => { mocks.debugs.push(args.map(String).join(' ')) },
        debugLargeJson: () => {},
        warn: () => {},
    },
}))
vi.mock('@/ui/doctor', () => ({ getEnvironmentInfo: () => ({}) }))
vi.mock('@/agent/agentAvailability', () => ({ getAgentAvailability: () => ({ available: true }), agentUnavailableMessage: () => '' }))
vi.mock('@/modules/common/cursorModelsPrewarm', () => ({ scheduleCursorModelsPrewarm: () => {} }))
vi.mock('@/codex/shared/registry', () => ({
    readRuntimes: async () => [],
    findRuntime: async () => undefined,
    runtimeAuthHash: () => 'test-auth',
    runtimeMayBeAlive: () => true,
}))
vi.mock('@/runner/orphanReap', () => ({
    reapRunnerSpawnedOrphans: mocks.reapOrphans,
    findStopSessionOrphanTargets: vi.fn(),
    listWindowsProcessesWithCommandLine: vi.fn(),
}))
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: () => false,
    isProcessAlive: mocks.isProcessAlive,
    getProcessStartMarker: () => 'generation',
    getProcessThreadGroupId: () => null,
    killProcess: mocks.kill,
    killProcessTreeByPid: mocks.kill,
    killProcessByChildProcess: mocks.kill,
}))
vi.mock('@/utils/spawnHappyCLI', () => ({ spawnHappyCLI: mocks.spawnHappyCLI }))
vi.mock('@/api/api', () => ({
    ApiClient: {
        create: async () => ({
            getOrCreateMachine: async () => ({ id: 'machine-1' }),
            machineSyncClient: () => ({
                setRPCHandlers: vi.fn(),
                connect: vi.fn(),
                shutdown: vi.fn(),
                updateRunnerState: () => {
                    const asked = { askedAt: Date.now(), answeredAt: null as number | null }
                    mocks.stateUpdates.push(asked)
                    return new Promise<void>((resolve) => setTimeout(() => { asked.answeredAt = Date.now(); resolve() }, 3_000))
                },
                reportSessionChildExited: vi.fn(),
            }),
        }),
    },
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

type RunnerHandlers = Parameters<typeof import('./controlServer')['startRunnerControlServer']>[0]

describe('a runner asked to stop while the hub cannot be reached', () => {
    let handlers: RunnerHandlers
    let runnerPromise: Promise<void>
    let home: string
    let originalStateFile: string

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'berry-bot-stop-hub-away-'))
        originalStateFile = configuration.runnerStateFile
        handlers = {} as RunnerHandlers
        mocks.controlServer.mockImplementation(async (capturedHandlers: RunnerHandlers) => {
            handlers = capturedHandlers
            return { port: 0, stop: async () => {} }
        })
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            mocks.exits.push({ code: code ?? 0, at: Date.now() })
            return undefined as never
        }) as never)
        vi.stubEnv('BERRY_RUNNER_HANDOFF_FROM_PID', '')
        vi.stubEnv('BERRY_RUNNER_HEARTBEAT_INTERVAL', '3600000')
        vi.stubEnv('BERRY_DISABLE_VERSION_HANDOFF', '1')
        vi.stubEnv('BERRY_API_FALLBACK_URLS', '')
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        runnerPromise = startRunner()
        await vi.waitFor(() => { expect(handlers.requestShutdown).toBeTypeOf('function') })
    })

    afterAll(async () => {
        // The mock's exit does not end the process, so the first cleanup runs on to its end by itself.
        await runnerPromise
        vi.mocked(process.exit).mockImplementation(() => undefined as never)
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        Object.defineProperty(configuration, 'runnerStateFile', { value: originalStateFile, configurable: true })
        rmSync(home, { recursive: true, force: true })
    })

    it('ends by its one-second fallback — exit code 1, said in the log as a cleanup that did not finish — while the three-second wait for the hub is still on', async () => {
        const updatesBefore = mocks.stateUpdates.length
        const debugsBefore = mocks.debugs.length
        const askedAt = Date.now()
        handlers.requestShutdown()

        // A second, and the hundred milliseconds the fallback gives the logs to flush.
        await vi.waitFor(() => { expect(mocks.exits).toHaveLength(1) }, { timeout: 3_000, interval: 20 })
        expect(mocks.exits[0]!.code).toBe(1)
        const waited = mocks.exits[0]!.at - askedAt
        expect(waited).toBeGreaterThanOrEqual(1_000)
        expect(waited).toBeLessThan(2_000)

        // The hub has not answered: the stop's runner-state update is still waiting, as it would be for three seconds.
        const stopUpdate = mocks.stateUpdates.at(-1)!
        expect(mocks.stateUpdates.length).toBe(updatesBefore + 1)
        expect(stopUpdate.askedAt - askedAt).toBeLessThan(200)
        expect(stopUpdate.answeredAt).toBeNull()

        // The log says what happened: the cleanup began and had not finished in time. It does not call it a start that malfunctioned,
        // and does not claim the cleanup completed.
        const lines = mocks.debugs.slice(debugsBefore)
        expect(lines.some((line) => line.includes('Starting proper cleanup'))).toBe(true)
        expect(lines.some((line) => line.includes('The cleanup has not finished one second after the shutdown was asked for'))).toBe(true)
        expect(lines.some((line) => line.includes('forcing exit with code 1'))).toBe(true)
        expect(lines.some((line) => line.includes('Startup malfunctioned'))).toBe(false)
        expect(lines.some((line) => line.includes('Cleanup completed'))).toBe(false)
    })
})
