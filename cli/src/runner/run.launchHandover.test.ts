import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { BERRY_HUB_ENTRY_ENV, BERRY_MODEL_LAUNCH_ENV, BERRY_MODEL_LAUNCH_VIA_STDIN_ENV } from '@/agentModelConfig/sessionLaunch'
import { handLaunchPlanToWrapper, hubEntriesForSession, launchPlanStdio } from '@/agentModelConfig/launchHandover'
import { BERRY_HUB_ENTRIES_ENV } from '@/agentModelConfig/launchResolution'
import type { startRunnerControlServer } from './controlServer'

// How the runner starts a session's wrapper, exercised through the real runner closure.
// The hub's plan carries the session's token: it goes in over the wrapper's standard
// input and never into its environment, which the operating system keeps as it was at
// exec for as long as the process lives, readable by any process of the same user.

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    readRuntimes: vi.fn(),
    findRuntime: vi.fn(),
    reapOrphans: vi.fn<typeof import('./orphanReap')['reapRunnerSpawnedOrphans']>(),
    kill: vi.fn(),
    isProcessAlive: vi.fn<(pid: number) => boolean>(() => true),
    spawnHappyCLI: vi.fn(),
    warn: vi.fn(),
    debugs: [] as string[],
    /** Every exit the runner asked for, in order (the mock throws instead of exiting). */
    exitCodes: [] as number[],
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
        warn: mocks.warn,
    },
}))
vi.mock('@/ui/doctor', () => ({ getEnvironmentInfo: () => ({}) }))
vi.mock('@/agent/agentAvailability', () => ({ getAgentAvailability: () => ({ available: true }), agentUnavailableMessage: () => '' }))
vi.mock('@/modules/common/cursorModelsPrewarm', () => ({ scheduleCursorModelsPrewarm: () => {} }))
vi.mock('@/codex/shared/registry', () => ({
    readRuntimes: mocks.readRuntimes,
    findRuntime: mocks.findRuntime,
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
                updateRunnerState: async () => {},
                reportSessionChildExited: vi.fn(),
            }),
        }),
    },
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

type RunnerHandlers = Parameters<typeof startRunnerControlServer>[0]
type SpawnOptions = { stdio: unknown; env: NodeJS.ProcessEnv }

const TOKEN = 'sess-token-0123456789abcdef'
const HUB_ENTRY = 'https://hub.example.com'
const PLAN = {
    catalogRevision: 7,
    claude: {
        sourceId: 'src_bbbbbbbb',
        baseUrl: 'https://gw-b.example.com',
        env: { ANTHROPIC_MODEL: 'made-up-model' },
        keyHere: false,
    },
    relay: { token: TOKEN, sources: ['src_bbbbbbbb'] },
}

/** The pipe the runner writes the plan into, as a child's `stdin`: what was written, whether it was ended; an error can be made to come out of it. */
type FakeStdin = EventEmitter & {
    written: string[]
    ended: boolean
    failWith: NodeJS.ErrnoException | null
    writableFinished: boolean
    /** The wrapper has not read its pipe yet: the write stays unfinished until `take()`. */
    held: boolean
    end: (...args: unknown[]) => void
    /** The wrapper reads its pipe dry: the unfinished write finishes. */
    take: () => void
}
function makeFakeStdin(): FakeStdin {
    const stdin = new EventEmitter() as FakeStdin
    stdin.written = []
    stdin.ended = false
    stdin.failWith = null
    stdin.writableFinished = false
    stdin.held = false
    const heldCallbacks: Array<(error?: NodeJS.ErrnoException | null) => void> = []
    stdin.take = () => {
        stdin.writableFinished = true
        for (const callback of heldCallbacks.splice(0)) callback()
    }
    stdin.end = (...args: unknown[]) => {
        stdin.written.push(...args.filter((arg): arg is string => typeof arg === 'string'))
        stdin.ended = true
        // As Node does: the callback once the write is finished, with the error when it has broken.
        const callback = args.find((arg): arg is (error?: NodeJS.ErrnoException | null) => void => typeof arg === 'function')
        if (callback) {
            if (stdin.held) heldCallbacks.push(callback)
            else process.nextTick(() => {
                if (stdin.failWith) callback(stdin.failWith)
                else {
                    stdin.writableFinished = true
                    callback()
                }
            })
        }
        if (stdin.failWith) {
            const error = stdin.failWith
            process.nextTick(() => stdin.emit('error', error))
        }
    }
    return stdin
}

type FakeChild = EventEmitter & { pid: number; stdin: FakeStdin; stderr: EventEmitter }

function makeFakeChild(pid: number): FakeChild {
    const child = new EventEmitter() as FakeChild
    child.pid = pid
    child.stderr = new EventEmitter()
    child.stdin = makeFakeStdin()
    return child
}

describe('the runner hands a session its launch plan on standard input', () => {
    let handlers: RunnerHandlers
    let runnerPromise: Promise<void>
    let home: string
    let captured: Error
    let originalStateFile: string

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'berry-bot-launch-handover-'))
        originalStateFile = configuration.runnerStateFile
        captured = new Error('runner stopped after control handlers captured')
        handlers = {} as RunnerHandlers
        mocks.controlServer.mockImplementation(async (capturedHandlers: RunnerHandlers) => {
            handlers = capturedHandlers
            return { port: 0, stop: async () => {} }
        })
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            mocks.exitCodes.push(code ?? 0)
            throw captured
        }) as never)
        vi.stubEnv('BERRY_RUNNER_HANDOFF_FROM_PID', '')
        vi.stubEnv('BERRY_RUNNER_HEARTBEAT_INTERVAL', '3600000')
        vi.stubEnv('BERRY_DISABLE_VERSION_HANDOFF', '1')
        vi.stubEnv('BERRY_API_FALLBACK_URLS', '')
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        runnerPromise = startRunner()
        await vi.waitFor(() => expect(handlers.spawnSession).toBeTypeOf('function'))
    })

    afterAll(async () => {
        handlers.requestShutdown()
        await expect(runnerPromise).rejects.toBe(captured)
        // The runner's own fallback — to exit for real a second after a shutdown was asked for —
        // is let go into the mock before the mock goes, so that it never reaches the test worker.
        vi.mocked(process.exit).mockImplementation(() => undefined as never)
        await new Promise((resolve) => setTimeout(resolve, 1_500))
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        Object.defineProperty(configuration, 'runnerStateFile', { value: originalStateFile, configurable: true })
        rmSync(home, { recursive: true, force: true })
    })

    beforeEach(() => {
        vi.clearAllMocks()
        mocks.debugs.length = 0
        mocks.exitCodes.length = 0
        mocks.readRuntimes.mockResolvedValue([])
        mocks.findRuntime.mockResolvedValue(undefined)
        mocks.reapOrphans.mockResolvedValue(null)
        mocks.kill.mockResolvedValue(true)
        mocks.isProcessAlive.mockImplementation(() => true)
        mocks.spawnHappyCLI.mockImplementation(() => { throw new Error('no child queued for spawn') })
    })

    // The spawn registers its child asynchronously (workspace validation runs
    // first), so the confirming webhook is retried until the awaiter resolves.
    async function confirmSpawn(spawnPromise: Promise<unknown>, sessionId: string, pid: number): Promise<void> {
        const metadata = {
            path: home,
            host: 'localhost',
            machineId: 'machine',
            hostPid: pid,
            startedBy: 'runner',
            lifecycleState: 'running',
        }
        let settled = false
        void spawnPromise.then(() => { settled = true }, () => { settled = true })
        const deadline = Date.now() + 4_000
        while (!settled && Date.now() < deadline) {
            handlers.onHappySessionWebhook(sessionId, metadata as never)
            await new Promise(resolve => setTimeout(resolve, 10))
        }
        if (!settled) throw new Error(`Spawn ${sessionId} was not confirmed by webhook`)
    }

    async function spawnWithPlan(spawn: { sessionId: string; hubEntry: string; pid: number; launch?: typeof PLAN } = { sessionId: 'sess-plan', hubEntry: HUB_ENTRY, pid: 7100 }): Promise<{ child: FakeChild; options: SpawnOptions; result: unknown }> {
        const child = makeFakeChild(spawn.pid)
        mocks.spawnHappyCLI.mockImplementation(() => child)
        const spawnPromise = handlers.spawnSession({
            directory: home,
            agent: 'claude',
            existingSessionId: spawn.sessionId,
            launch: 'launch' in spawn ? spawn.launch : PLAN,
            hubEntry: spawn.hubEntry,
        })
        await confirmSpawn(spawnPromise, spawn.sessionId, spawn.pid)
        const result = await spawnPromise
        const options = mocks.spawnHappyCLI.mock.calls.at(-1)![1] as SpawnOptions
        return { child, options, result }
    }

    it('a session with a plan gets it on a pipe, ended; its environment has the entry but no plan and no token', async () => {
        const { child, options, result } = await spawnWithPlan()

        expect(result).toEqual({ type: 'success', sessionId: 'sess-plan' })
        // Standard input is the pipe the plan is written into.
        expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe'])
        expect(child.stdin.written.join('')).toBe(JSON.stringify(PLAN))
        expect(child.stdin.ended).toBe(true)
        // The environment the child is started with: the hub's entry (no secret), the mark that says the
        // plan is on standard input, and no plan.
        expect(BERRY_MODEL_LAUNCH_ENV in options.env).toBe(false)
        expect(options.env[BERRY_HUB_ENTRY_ENV]).toBe(HUB_ENTRY)
        expect(options.env[BERRY_MODEL_LAUNCH_VIA_STDIN_ENV]).toBe('1')
        const environment = JSON.stringify(options.env)
        expect(environment).not.toContain(TOKEN)
        expect(environment).not.toContain('"relay"')
        expect(mocks.warn).not.toHaveBeenCalled()
    })

    it('a session without a plan is started as before: nothing on its standard input and no mark; where the runner has an entry to name, it is named', async () => {
        const child = makeFakeChild(7101)
        mocks.spawnHappyCLI.mockImplementation(() => child)
        // On the primary entry, which is the runner's only one here.
        const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-plain', hubEntry: configuration.apiUrl })
        await confirmSpawn(spawnPromise, 'sess-plain', 7101)
        await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-plain' })

        const options = mocks.spawnHappyCLI.mock.calls.at(-1)![1] as SpawnOptions
        expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
        expect(BERRY_MODEL_LAUNCH_ENV in options.env).toBe(false)
        // Nothing on standard input means no mark saying there is.
        expect(BERRY_MODEL_LAUNCH_VIA_STDIN_ENV in options.env).toBe(false)
        expect(child.stdin.ended).toBe(false)
        // The hub's entry is named all the same: a session started without a plan may be switched to a gateway of
        // another machine later, and the plan the hub then sends is built on this. With the primary entry alone there is no table.
        expect(options.env[BERRY_HUB_ENTRY_ENV]).toBe(configuration.apiUrl)
        expect(BERRY_HUB_ENTRIES_ENV in options.env).toBe(false)

        // No entry given — a session the runner's control server starts: the runner's own is named all the
        // same, the one its entry manager is on (OPT-10), so that it starts on the entry that works; and with
        // the primary entry alone there is no table.
        const bare = makeFakeChild(7102)
        mocks.spawnHappyCLI.mockImplementation(() => bare)
        const bareSpawn = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-bare' })
        await confirmSpawn(bareSpawn, 'sess-bare', 7102)
        const bareOptions = mocks.spawnHappyCLI.mock.calls.at(-1)![1] as SpawnOptions
        expect(bareOptions.env[BERRY_HUB_ENTRY_ENV]).toBe(configuration.apiUrl)
        expect(BERRY_HUB_ENTRIES_ENV in bareOptions.env).toBe(false)
        expect(BERRY_MODEL_LAUNCH_VIA_STDIN_ENV in bareOptions.env).toBe(false)
        expect(bareOptions.stdio).toEqual(['ignore', 'pipe', 'pipe'])
    })

    it('a pipe that cannot take the plan is said in one line (never the plan), and the session still starts', async () => {
        const child = makeFakeChild(7102)
        child.stdin.failWith = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
        mocks.spawnHappyCLI.mockImplementation(() => child)
        const spawnPromise = handlers.spawnSession({
            directory: home,
            agent: 'claude',
            existingSessionId: 'sess-broken-pipe',
            launch: PLAN,
            hubEntry: HUB_ENTRY,
        })
        await confirmSpawn(spawnPromise, 'sess-broken-pipe', 7102)
        await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-broken-pipe' })
        await vi.waitFor(() => expect(mocks.warn).toHaveBeenCalledOnce())
        const warning = String(mocks.warn.mock.calls[0]![0])
        expect(warning).toMatch(/launch plan could not be handed over/)
        expect(warning).toMatch(/EPIPE/)
        expect(warning).not.toContain(TOKEN)
        // The plan is in no environment either way.
        expect(BERRY_MODEL_LAUNCH_ENV in (mocks.spawnHappyCLI.mock.calls.at(-1)![1] as SpawnOptions).env).toBe(false)
    })

    describe('and the hub has fallback entries', () => {
        const primary = configuration.apiUrl
        const FALLBACKS = 'https://a.example.com, https://b.example.com/'

        afterEach(() => {
            vi.stubEnv('BERRY_API_FALLBACK_URLS', '')
        })

        it('the whole table goes along in BERRY_HUB_ENTRIES: the entry the session is on first, then the rest of the runner\'s ring', async () => {
            vi.stubEnv('BERRY_API_FALLBACK_URLS', FALLBACKS)
            const onPrimary = await spawnWithPlan({ sessionId: 'sess-on-primary', hubEntry: primary, pid: 7110 })
            expect(JSON.parse(onPrimary.options.env[BERRY_HUB_ENTRIES_ENV]!)).toEqual([primary, 'https://a.example.com', 'https://b.example.com'])
            // It holds addresses only: no plan, no token.
            expect(onPrimary.options.env[BERRY_HUB_ENTRIES_ENV]).not.toContain(TOKEN)
            expect(onPrimary.options.env[BERRY_HUB_ENTRIES_ENV]).not.toContain('"relay"')

            // The runner rotated to a fallback: a session started then is built on that entry, which goes first.
            const onFallback = await spawnWithPlan({ sessionId: 'sess-on-fallback', hubEntry: 'https://a.example.com', pid: 7111 })
            expect(JSON.parse(onFallback.options.env[BERRY_HUB_ENTRIES_ENV]!)).toEqual(['https://a.example.com', primary, 'https://b.example.com'])
        })

        it('a session started without a plan gets the table and the entry too: it may be switched to a gateway of another machine later', async () => {
            vi.stubEnv('BERRY_API_FALLBACK_URLS', FALLBACKS)
            // The runner is on a fallback, and this session gets no plan now.
            const plain = await spawnWithPlan({ sessionId: 'sess-no-plan-on-fallback', hubEntry: 'https://a.example.com', pid: 7113, launch: undefined })
            expect(JSON.parse(plain.options.env[BERRY_HUB_ENTRIES_ENV]!)).toEqual(['https://a.example.com', primary, 'https://b.example.com'])
            expect(plain.options.env[BERRY_HUB_ENTRY_ENV]).toBe('https://a.example.com')
            // No plan: nothing on standard input, no mark.
            expect((plain.options.stdio as string[])[0]).toBe('ignore')
            expect(BERRY_MODEL_LAUNCH_VIA_STDIN_ENV in plain.options.env).toBe(false)
        })

        it('with the primary entry alone the variable is not set: nothing changes for such a session', async () => {
            const { options } = await spawnWithPlan({ sessionId: 'sess-one-entry', hubEntry: primary, pid: 7112 })
            expect(BERRY_HUB_ENTRIES_ENV in options.env).toBe(false)
        })

        it('the table is put together from the entry the session is on and the runner\'s ring', () => {
            const ring = { primaryUrl: 'https://hub.example.com', fallbackUrlsEnv: FALLBACKS }
            expect(hubEntriesForSession({ hubEntry: 'https://hub.example.com', ...ring })).toEqual(['https://hub.example.com', 'https://a.example.com', 'https://b.example.com'])
            expect(hubEntriesForSession({ hubEntry: 'https://b.example.com', ...ring })).toEqual(['https://b.example.com', 'https://hub.example.com', 'https://a.example.com'])
            // Without the entry the session is on, the ring as it is; an entry outside the ring still goes first.
            expect(hubEntriesForSession(ring)).toEqual(['https://hub.example.com', 'https://a.example.com', 'https://b.example.com'])
            expect(hubEntriesForSession({ hubEntry: 'https://elsewhere.example.com/', ...ring })).toEqual(['https://elsewhere.example.com', 'https://hub.example.com', 'https://a.example.com', 'https://b.example.com'])
            // One entry, repeats, blanks: no table.
            expect(hubEntriesForSession({ hubEntry: 'https://hub.example.com', primaryUrl: 'https://hub.example.com', fallbackUrlsEnv: undefined })).toBeUndefined()
            expect(hubEntriesForSession({ hubEntry: 'https://hub.example.com', primaryUrl: 'https://hub.example.com', fallbackUrlsEnv: ' https://hub.example.com/ , , ' })).toBeUndefined()
        })
    })
    it('a runner that stops while a plan is still being written waits for the write before it exits — past its own one-second force-exit: the wrapper reads its pipe dry after more than a second, and the stop still ends as a stop', async () => {
        // Last test of this runner: it asks it to stop.
        const child = makeFakeChild(7120)
        child.stdin.held = true
        mocks.spawnHappyCLI.mockImplementation(() => child)
        const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-slow-pipe', launch: PLAN, hubEntry: HUB_ENTRY })
        await confirmSpawn(spawnPromise, 'sess-slow-pipe', 7120)
        await spawnPromise
        let exited = false
        void runnerPromise.then(() => { exited = true }, () => { exited = true })

        handlers.requestShutdown()
        await vi.waitFor(() => { expect(mocks.debugs.some((line) => line.includes('Starting proper cleanup'))).toBe(true) })
        // Longer than the runner's own fallback gives (one second, then a hundred milliseconds): a big plan is
        // still going into a wrapper that boots slowly. The runner keeps waiting for the write.
        await new Promise((resolve) => setTimeout(resolve, 1_600))
        expect(mocks.exitCodes).toEqual([])
        expect(mocks.debugs.some((line) => line.includes('Startup malfunctioned'))).toBe(false)
        expect(mocks.debugs.some((line) => line.includes('Cleanup completed'))).toBe(false)
        expect(exited).toBe(false)

        // The wrapper reads its pipe dry — the whole plan is there — and says so, as wrappers do; the runner goes as a stop.
        child.stdin.take()
        child.stderr.emit('data', Buffer.from(`[model-launch] launch plan read from standard input: ${Buffer.byteLength(JSON.stringify(PLAN))} bytes\n`))
        await vi.waitFor(() => { expect(exited).toBe(true) }, { timeout: 5_000 })
        expect(child.stdin.written.join('')).toBe(JSON.stringify(PLAN))
        expect(child.stdin.writableFinished).toBe(true)
        // The first exit the runner asks for is the stop itself (the mock throws where a real exit would end
        // the process, and the runner's last-resort catch then asks for another: that is the harness, not the runner).
        expect(mocks.exitCodes[0]).toBe(0)
        expect(mocks.debugs.some((line) => line.includes('Cleanup completed'))).toBe(true)
    })

})

/**
 * What the operating system kept of a live process's initial environment,
 * read once the process is running (its marker is in what is shown): right
 * after the spawn nothing of it is there yet. macOS shows it after the command
 * line (`ps -E`) and only for processes of binaries that are not Apple's own —
 * which is why the processes here run on the test's own runtime —; Linux keeps
 * it in a file of its own.
 */
async function processEnvironmentOf(pid: number, marker: string): Promise<string | null> {
    const read = (): string => {
        if (process.platform === 'linux') {
            try { return readFileSync(`/proc/${pid}/environ`, 'utf8') } catch { return '' }
        }
        try { return execFileSync('ps', ['-E', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' }) } catch { return '' }
    }
    const deadline = Date.now() + 5_000
    for (;;) {
        const kept = read()
        if (kept.includes(marker)) return kept
        if (Date.now() > deadline) return null
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
}

const describeWhereTheOsShowsIt = ['darwin', 'linux'].includes(process.platform) ? describe : describe.skip

describeWhereTheOsShowsIt('a real wrapper process started the way the runner starts one', () => {
    const children: ChildProcess[] = []
    const dirs: string[] = []
    /** Reads its standard input to its end into a file, then stays alive: what a wrapper does with the plan first. */
    const READER = "const fs=require('node:fs');const chunks=[];process.stdin.on('data',c=>chunks.push(c));process.stdin.on('end',()=>fs.writeFileSync(process.env.BERRY_LAUNCH_PROBE_OUT,Buffer.concat(chunks)));setInterval(()=>{},1000)"
    const STAYS_ALIVE = "setInterval(()=>{},1000)"

    async function stop(child: ChildProcess): Promise<void> {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL')
            await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 2_000) })
        }
    }

    afterAll(async () => {
        for (const child of children) await stop(child)
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('gets the plan on its standard input, and what the OS kept of its environment holds no plan and no token', async (ctx) => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-launch-real-'))
        dirs.push(dir)
        const env = { PATH: '/usr/bin:/bin', BERRY_LAUNCH_PROBE: '1', BERRY_LAUNCH_PROBE_OUT: join(dir, 'plan.txt') }

        // Control, the old way: a process started with the plan in its environment does show it.
        const old = spawn(process.execPath, ['-e', STAYS_ALIVE], { stdio: 'ignore', env: { ...env, [BERRY_MODEL_LAUNCH_ENV]: JSON.stringify(PLAN) } })
        children.push(old)
        const keptOld = await processEnvironmentOf(old.pid!, 'BERRY_LAUNCH_PROBE=')
        if (keptOld === null) {
            await stop(old)
            ctx.skip()
            return
        }
        expect(keptOld).toContain(`${BERRY_MODEL_LAUNCH_ENV}=`)
        expect(keptOld).toContain('"relay"')
        await stop(old)

        const child = spawn(process.execPath, ['-e', READER], { stdio: [launchPlanStdio(PLAN), 'ignore', 'ignore'], env })
        children.push(child)
        handLaunchPlanToWrapper(child, PLAN)
        await vi.waitFor(() => {
            expect(existsSync(join(dir, 'plan.txt'))).toBe(true)
            expect(readFileSync(join(dir, 'plan.txt'), 'utf8')).toBe(JSON.stringify(PLAN))
        }, { timeout: 10_000, interval: 20 })

        // The process is alive and past its reading: this is its initial environment, not a transient one.
        const kept = await processEnvironmentOf(child.pid!, 'BERRY_LAUNCH_PROBE=')
        expect(kept).not.toBeNull()
        expect(kept).not!.toContain(`${BERRY_MODEL_LAUNCH_ENV}=`)
        expect(kept).not.toContain('"relay"')
        expect(kept).not.toContain(TOKEN)
    })

    it('a wrapper without a plan gets nothing on its standard input', () => {
        expect(launchPlanStdio(undefined)).toBe('ignore')
        expect(launchPlanStdio(PLAN)).toBe('pipe')
    })

    it('a plan that cannot be written at all still ends the pipe: the wrapper is never left waiting for its end', () => {
        const stdin = makeFakeStdin()
        const warn = vi.fn()
        // Nothing the hub sends looks like this, but what cannot be written must not hang the session.
        handLaunchPlanToWrapper({ stdin } as unknown as ChildProcess, { not: 1n }, { warn })
        expect(stdin.ended).toBe(true)
        expect(stdin.written).toEqual([])
        expect(warn).toHaveBeenCalledOnce()
        expect(String(warn.mock.calls[0]![0])).toMatch(/launch plan could not be handed over .*\(TypeError\)/)
    })

    it('a child without a pipe (started without a plan) is left alone', () => {
        const warn = vi.fn()
        handLaunchPlanToWrapper({ stdin: null } as unknown as ChildProcess, PLAN, { warn })
        expect(warn).not.toHaveBeenCalled()
    })

})
