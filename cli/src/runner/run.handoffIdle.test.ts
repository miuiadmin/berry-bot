import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { startRunnerControlServer } from './controlServer'

// The deferred version handoff: busy (in-flight model streams, management requests,
// a spawn in its bootstrap window) keeps ONE intent and hands off in the quiet window
// that follows — by event or by a short bounded poll — without interrupting anything,
// without a duplicate spawn, and without bypassing the real spawn-failure cooldown.

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    touchRunnerHeartbeat: vi.fn(),
    ensureWatchdogInstalled: vi.fn(async () => 'installed'),
    clearRunnerHeartbeat: vi.fn(),
    getOrCreateMachine: vi.fn(async () => ({ id: 'machine-1' })),
    machineSyncStarted: false,
    spawnHappyCLI: vi.fn(),
    waitForRunnerHandoff: vi.fn(async () => true),
    installedMtime: 1000,
    /** Whether the machine client says model-stream relay calls are under way. */
    relayBusy: false,
    /** The handoff-phase reports the runner asked the machine client to make. */
    reportHandoff: vi.fn(),
    /** Listeners the runner registered for the relay's calls draining (ApiMachineClient.onRelayIdle). */
    relayIdleListeners: [] as Array<() => void>,
    exitCodes: [] as number[],
    debugs: [] as string[],
}))

vi.mock('./watchdog', () => ({
    touchRunnerHeartbeat: mocks.touchRunnerHeartbeat,
    ensureWatchdogInstalled: mocks.ensureWatchdogInstalled,
    clearRunnerHeartbeat: mocks.clearRunnerHeartbeat,
}))
vi.mock('./controlServer', () => ({ startRunnerControlServer: mocks.controlServer }))
vi.mock('./controlClient', () => ({
    isRunnerRunningCurrentlyInstalledHappyVersion: async () => false,
    stopRunner: async () => {},
    getInstalledCliMtimeMs: () => mocks.installedMtime,
    waitForRunnerHandoff: mocks.waitForRunnerHandoff,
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
    readRuntimes: vi.fn(async () => []),
    findRuntime: vi.fn(async () => undefined),
    runtimeAuthHash: () => 'test-auth',
    runtimeMayBeAlive: () => true,
}))
vi.mock('@/runner/orphanReap', () => ({
    reapRunnerSpawnedOrphans: vi.fn(async () => null),
    findStopSessionOrphanTargets: vi.fn(),
    listWindowsProcessesWithCommandLine: vi.fn(),
}))
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: () => false,
    isProcessAlive: () => true,
    getProcessStartMarker: () => 'generation',
    killProcess: vi.fn(async () => true),
    killProcessTreeByPid: vi.fn(async () => true),
    killProcessByChildProcess: vi.fn(async () => true),
}))
vi.mock('@/utils/spawnHappyCLI', () => ({ spawnHappyCLI: mocks.spawnHappyCLI }))
vi.mock('@/api/api', () => ({
    ApiClient: {
        create: async () => ({
            getOrCreateMachine: mocks.getOrCreateMachine,
            machineSyncClient: () => {
                mocks.machineSyncStarted = true
                return {
                    setRPCHandlers: vi.fn(),
                    connect: vi.fn(),
                    shutdown: vi.fn(),
                    updateRunnerState: async () => {},
                    reportSessionChildExited: vi.fn(),
                    hasPendingRelayCalls: () => mocks.relayBusy,
                    reportHandoff: mocks.reportHandoff,
                    onRelayIdle: (listener: () => void) => { mocks.relayIdleListeners.push(listener) },
                }
            },
        }),
    },
}))

import { configuration } from '@/configuration'
import { runnerScope } from './installation'
import { startRunner } from './run'

type RunnerHandlers = Parameters<typeof startRunnerControlServer>[0]

/** The replacements this runner spawned, as (argv, options) pairs. */
function replacementSpawns(): Array<[string[], { env: NodeJS.ProcessEnv }]> {
    return mocks.spawnHappyCLI.mock.calls.map((call) => [call[0] as string[], call[1] as { env: NodeJS.ProcessEnv }])
}

describe('the deferred version handoff', () => {
    let handlers: RunnerHandlers
    /** The control server's handoff request, re-bound to the current runner's handlers. */
    let requestHandoff: () => Promise<'started' | 'already_current' | 'disabled' | 'busy'>
    let runnerPromise: Promise<void>
    let home: string
    let originalStateFile: string
    let captured: Error

    beforeAll(() => {
        home = mkdtempSync(join(tmpdir(), 'berry-bot-handoff-idle-'))
        originalStateFile = configuration.runnerStateFile
        vi.stubEnv('BERRY_RUNNER_HANDOFF_FROM_PID', '')
        // One heartbeat per hour: nothing in these tests comes from the heartbeat's
        // own drift branch; the request path and the intent are what is exercised.
        vi.stubEnv('BERRY_RUNNER_HEARTBEAT_INTERVAL', '3600000')
        vi.stubEnv('BERRY_API_FALLBACK_URLS', '')
        // A short, bounded quiet-window poll and a short failure cooldown, so the
        // waits of the mechanism itself — not their production defaults — are what
        // these tests spend time on.
        vi.stubEnv('BERRY_RUNNER_HANDOFF_IDLE_POLL_MS', '50')
        vi.stubEnv('BERRY_RUNNER_HANDOFF_RETRY_BACKOFF_MS', '1000')
    })

    afterAll(() => {
        vi.unstubAllEnvs()
        Object.defineProperty(configuration, 'runnerStateFile', { value: originalStateFile, configurable: true })
        rmSync(home, { recursive: true, force: true })
    })

    beforeEach(async () => {
        // A manual-stop marker, a state file or an installation journal from the
        // previous runner would make the next one refuse to manage anything.
        rmSync(`${configuration.runnerStateFile}.stopped`, { force: true })
        rmSync(`${configuration.runnerStateFile}.control`, { force: true })
        rmSync(`${configuration.runnerStateFile}.installation.json`, { force: true })
        rmSync(`${configuration.runnerStateFile}.installation.json.lock`, { force: true })
        captured = new Error('runner stopped after control handlers captured')
        handlers = {} as RunnerHandlers
        /** The control server's handoff request, as the CLI's local management socket sends it. */
        requestHandoff = () => handlers.requestHandoff!()
        mocks.controlServer.mockClear()
        mocks.controlServer.mockImplementation(async (capturedHandlers: RunnerHandlers) => {
            handlers = capturedHandlers
            return { port: 0, stop: async () => {} }
        })
        mocks.spawnHappyCLI.mockClear()
        mocks.spawnHappyCLI.mockImplementation(() => ({ pid: 4242 }))
        mocks.waitForRunnerHandoff.mockClear()
        mocks.waitForRunnerHandoff.mockImplementation(async () => true)
        mocks.getOrCreateMachine.mockClear()
        mocks.machineSyncStarted = false
        mocks.installedMtime = 1000
        mocks.relayBusy = false
        mocks.relayIdleListeners.length = 0
        mocks.exitCodes.length = 0
        mocks.debugs.length = 0
        mocks.reportHandoff.mockClear()
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation((() => {
            mocks.exitCodes.push(0)
            throw captured
        }) as never)
    })

    /** Starts this test's runner and waits for its control handlers. */
    async function startTestRunner(): Promise<void> {
        runnerPromise = startRunner()
        await vi.waitFor(() => expect(handlers.requestHandoff).toBeTypeOf('function'))
    }

    afterEach(async () => {
        if (runnerPromise) {
            handlers.requestShutdown()
            await expect(runnerPromise).rejects.toBe(captured)
        }
        if (mocks.exitCodes.length > 0) {
            // A runner that handed its service off leaves its one-second force-exit
            // fallback armed (its cleanup exits early on !ownsService, before the
            // timer is taken down): let it fire into a no-op exit, never into the
            // next test's mock.
            vi.mocked(process.exit).mockImplementation((() => undefined) as never)
            await new Promise((resolve) => setTimeout(resolve, 1_150))
        }
        vi.restoreAllMocks()
    })

    it('keeps the request while model streams are under way, and hands off as soon as they drain — never spawning under them', async () => {
        await startTestRunner()
        // The OTA landed: the installed CLI differs from the one this runner started with.
        mocks.installedMtime = 2000
        // A model stream is under way on the relay.
        mocks.relayBusy = true

        await expect(requestHandoff()).resolves.toBe('busy')
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
        expect(mocks.reportHandoff).toHaveBeenCalledWith('waiting_idle', 'busy')
        // The busy answer stays exactly as it was — but it no longer means "ask again later".
        await expect(requestHandoff()).resolves.toBe('busy')
        await expect(requestHandoff()).resolves.toBe('busy')
        expect(mocks.reportHandoff).toHaveBeenCalledTimes(1)

        // Three quiet-window polls pass under the stream: nothing spawns under it.
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()

        // The stream drains (the event the relay would send).
        mocks.relayBusy = false
        const drainedAt = Date.now()
        for (const listener of mocks.relayIdleListeners) listener()

        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1), { timeout: 5_000 })
        // Immediately: the event found the quiet window, not a five-minute retry.
        expect(Date.now() - drainedAt).toBeLessThan(500)
        const [argv, options] = replacementSpawns()[0]!
        expect(argv).toEqual(['runner', 'start-sync'])
        expect(options.env.BERRY_RUNNER_HANDOFF_FROM_PID).toBe(String(process.pid))
        expect(mocks.reportHandoff).toHaveBeenCalledWith('switching', undefined)
        expect(mocks.waitForRunnerHandoff).toHaveBeenCalledTimes(1)
        await vi.waitFor(() => expect(mocks.exitCodes).toEqual([0]))
        // One handoff is one spawn: nothing follows it.
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
        expect(mocks.waitForRunnerHandoff).toHaveBeenCalledTimes(1)
    })

    it('the bounded poll alone finds the quiet window when no event comes', async () => {
        await startTestRunner()
        mocks.installedMtime = 2000
        mocks.relayBusy = true
        await expect(requestHandoff()).resolves.toBe('busy')

        mocks.relayBusy = false
        // No listener is fired: the short bounded poll is the detector.
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1), { timeout: 5_000 })
        expect(mocks.reportHandoff).toHaveBeenCalledWith('switching', undefined)
        await vi.waitFor(() => expect(mocks.exitCodes).toEqual([0]))
    })

    it('a second click while the first is in flight spawns nothing extra', async () => {
        await startTestRunner()
        mocks.installedMtime = 2000
        await expect(requestHandoff()).resolves.toBe('started')
        // The 20 ms window is still open: a second click sees the attempt in flight.
        await expect(requestHandoff()).resolves.toBe('busy')
        // And a third through the same fence.
        await expect(requestHandoff()).resolves.toBe('busy')

        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1), { timeout: 5_000 })
        expect(mocks.waitForRunnerHandoff).toHaveBeenCalledTimes(1)
        await vi.waitFor(() => expect(mocks.exitCodes).toEqual([0]))
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
    })

    it('a click after a failed spawn is kept behind the failure cooldown, never bypassing it, and is served when the cooldown ends', async () => {
        await startTestRunner()
        mocks.installedMtime = 2000
        // The first attempt's replacement does not start: a real failure, with its cooldown.
        mocks.spawnHappyCLI.mockImplementation(() => { throw new Error('no replacement today') })
        await expect(requestHandoff()).resolves.toBe('started')
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1))
        await vi.waitFor(() => expect(mocks.reportHandoff).toHaveBeenCalledWith('unknown', 'other'))
        expect(mocks.exitCodes).toEqual([])
        expect(mocks.debugs.some((line) => line.includes('Failed to spawn replacement runner'))).toBe(true)

        // The cooldown (1 s here) is not bypassed by an explicit ask: the answer is
        // 'busy', the intent is kept behind it, and nothing is spawned meanwhile.
        mocks.spawnHappyCLI.mockImplementation(() => ({ pid: 4242 }))
        mocks.relayBusy = false
        await expect(requestHandoff()).resolves.toBe('busy')
        expect(mocks.reportHandoff).toHaveBeenCalledWith('waiting_idle', 'other')
        await new Promise((resolve) => setTimeout(resolve, 300))
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)

        // The cooldown ends: the kept intent hands off in the quiet window that follows.
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(2), { timeout: 5_000 })
        expect(mocks.reportHandoff).toHaveBeenCalledWith('switching', undefined)
        await vi.waitFor(() => expect(mocks.exitCodes).toEqual([0]))
        expect(mocks.waitForRunnerHandoff).toHaveBeenCalledTimes(1)
    })

    it('a replacement that never registers keeps the runner alive behind the cooldown and reports the failure', async () => {
        await startTestRunner()
        mocks.installedMtime = 2000
        mocks.waitForRunnerHandoff.mockImplementation(async () => false)
        await expect(requestHandoff()).resolves.toBe('started')
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1))
        // The runner re-acquired the lock and stays alive: no exit, one failure report.
        await vi.waitFor(() => expect(mocks.reportHandoff).toHaveBeenCalledWith('unknown', 'other'))
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(mocks.exitCodes).toEqual([])
        expect(mocks.debugs.some((line) => line.includes('did not register within 30s'))).toBe(true)
        // The cooldown holds the next ask off too.
        await expect(requestHandoff()).resolves.toBe('busy')
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
    })

    it('a request whose drift heals inside the 20 ms window spawns nothing', async () => {
        await startTestRunner()
        mocks.installedMtime = 2000
        await expect(requestHandoff()).resolves.toBe('started')
        // The drift heals before the window's timer fires (an install rolled back).
        mocks.installedMtime = 1000
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
        expect(mocks.reportHandoff).not.toHaveBeenCalledWith('switching')
        expect(mocks.debugs.some((line) => line.includes('Version handoff no longer needed'))).toBe(true)
    })

    it('a kept intent is cancelled when the drift heals, and can be armed afresh afterwards', async () => {
        await startTestRunner()
        mocks.installedMtime = 2000
        mocks.relayBusy = true
        await expect(requestHandoff()).resolves.toBe('busy')
        expect(mocks.reportHandoff).toHaveBeenCalledWith('waiting_idle', 'busy')

        // The drift heals while the intent waits: cancelled, no spawn, ever.
        mocks.installedMtime = 1000
        await vi.waitFor(() => expect(mocks.debugs.some((line) => line.includes('Deferred version handoff cancelled'))).toBe(true))
        mocks.relayBusy = false
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
        expect(mocks.reportHandoff).toHaveBeenCalledTimes(1)

        // A fresh request arms a fresh intent, and that one hands off.
        mocks.installedMtime = 2000
        mocks.relayBusy = true
        await expect(requestHandoff()).resolves.toBe('busy')
        mocks.relayBusy = false
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1), { timeout: 5_000 })
        await vi.waitFor(() => expect(mocks.exitCodes).toEqual([0]))
    })

    it('a kept intent is cancelled by a manual stop and reported as manual, without a spawn', async () => {
        await startTestRunner()
        mocks.installedMtime = 2000
        mocks.relayBusy = true
        await expect(requestHandoff()).resolves.toBe('busy')

        writeFileSync(`${configuration.runnerStateFile}.stopped`, String(Date.now()), { flag: 'wx', mode: 0o600 })
        await vi.waitFor(() => expect(mocks.reportHandoff).toHaveBeenCalledWith('manual', undefined))
        expect(mocks.debugs.some((line) => line.includes('Deferred version handoff cancelled: manual stop'))).toBe(true)
        mocks.relayBusy = false
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
        expect(existsSync(`${configuration.runnerStateFile}.stopped`)).toBe(true)
    })

    it('under a storm of repeated clicks and drain events, exactly one replacement is spawned', async () => {
        await startTestRunner()
        mocks.installedMtime = 2000
        mocks.relayBusy = true

        // A burst of requests while busy.
        const answers = await Promise.all(Array.from({ length: 8 }, () => requestHandoff()))
        expect(answers.every((answer) => answer === 'busy')).toBe(true)
        expect(mocks.reportHandoff).toHaveBeenCalledTimes(1)

        // A burst of drain events while the stream is still under way: a look under
        // a stream never spawns, and the burst of looks collapses into one.
        for (let i = 0; i < 30; i++) {
            for (const listener of mocks.relayIdleListeners) listener()
            if (i % 3 === 0) void requestHandoff()
            await new Promise((resolve) => setTimeout(resolve, 2))
        }
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
        expect(mocks.reportHandoff).toHaveBeenCalledTimes(1)

        // The stream settles: one handoff, one spawn, no matter how many asked.
        mocks.relayBusy = false
        for (const listener of mocks.relayIdleListeners) listener()
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1), { timeout: 5_000 })
        await vi.waitFor(() => expect(mocks.exitCodes).toEqual([0]))
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
        expect(mocks.waitForRunnerHandoff).toHaveBeenCalledTimes(1)
        expect(mocks.reportHandoff).toHaveBeenCalledTimes(2)
    })

    it('a disabled handoff answers disabled and never arms an intent, even with drift', async () => {
        // The opt-out is set while this runner runs: the answer is disabled, and no
        // intent is kept — draining afterwards spawns nothing and reports nothing.
        vi.stubEnv('BERRY_DISABLE_VERSION_HANDOFF', '1')
        try {
            await startTestRunner()
            mocks.installedMtime = 2000
            mocks.relayBusy = true
            await expect(requestHandoff()).resolves.toBe('disabled')
            mocks.relayBusy = false
            await new Promise((resolve) => setTimeout(resolve, 150))
            expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
            expect(mocks.reportHandoff).not.toHaveBeenCalled()
            expect(mocks.debugs.some((line) => line.includes('one intent kept'))).toBe(false)
        } finally {
            vi.stubEnv('BERRY_DISABLE_VERSION_HANDOFF', '')
        }
    })

    it('a desktop-owned installation is never handed off by this path, even with drift', async () => {
        // The desktop owns the service journal before this runner starts: the answer
        // is disabled, and no intent is kept.
        vi.stubEnv('BERRY_AGENT_DISTRIBUTION', 'desktop')
        try {
            writeFileSync(`${configuration.runnerStateFile}.installation.json`, JSON.stringify({
                format: 1, scope: runnerScope('machine'), owner: 'desktop', generation: 1, enabled: true, remoteAccess: true,
            }))
            await startTestRunner()
            mocks.installedMtime = 2000
            await expect(requestHandoff()).resolves.toBe('disabled')
            mocks.relayBusy = false
            await new Promise((resolve) => setTimeout(resolve, 150))
            expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
            expect(mocks.reportHandoff).not.toHaveBeenCalled()
        } finally {
            vi.stubEnv('BERRY_AGENT_DISTRIBUTION', '')
        }
    })
})
