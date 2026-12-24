import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { BerryMode } from './types'

const GLM = 'newapi/glm-5.3'
const GLM_FLASH = 'newapi/glm-5.3-flash'
const BERRY_ROW_ID = 'berry-bot-berry-row-1'
// Pinned by the resolveBerryDataDir mock below — the launcher test only
// asserts that every spawn carries the SAME isolated data dir lever.
const EXPECTED_DATA_DIR = '/mock-home/.berry-bot/berry-data/berry-bot-berry-row-1'

const harness = vi.hoisted(() => ({
    backend: null as Record<string, ReturnType<typeof vi.fn>> | null,
    // Every backend the factory created, in order — respawn tests assert on
    // the individual instances (first = startup, second = respawned).
    backends: [] as Array<Record<string, ReturnType<typeof vi.fn>>>,
    // Every createBerryBackend(env, opts) call, in order.
    createCalls: [] as Array<{ env?: unknown; opts?: { model?: string; dataDir?: string } }>,
    newSessionConfig: null as unknown,
    prompts: [] as unknown[][],
    loadError: null as Error | null,
    loadSupported: true,
    // Set while suppressUpdatesDuring's callback runs; lets the loadSession
    // mock record whether it executed inside the suppression window.
    insideSuppress: false,
    loadInsideSuppress: null as boolean | null,
    suppressCalls: 0,
    titleListener: null as ((update: { title?: unknown }) => void) | null,
    modelOption: null as { id: string; category?: string; currentValue?: string } | null,
    modelsMetadata: null as {
        availableModels: Array<{ modelId: string; name?: string }>
        currentModelId: string | null
    } | null,
    setConfigOptionCalls: [] as Array<{ sessionId: string; configId: string; value: string }>,
    // Mirrors the backend's advertised promptCapabilities.image gate.
    supportsImages: false,
    // Recorded by the buildBerryPromptContent mock.
    promptContentInputs: [] as Array<{
        text: string
        images: unknown[] | undefined
        sessionId: string | undefined
    }>,
    // Captured constructor args of AcpPermissionHandler.
    permissionHandlerArgs: [] as unknown[][],
    // Backend-death simulation: when set, the (n+1)-th prompt on a backend
    // marks THAT backend's transport dead and throws the transport-death
    // error. The counter is per-backend, so a respawned backend starts
    // healthy — the death does not follow the respawn.
    dieAfterPrompts: null as number | null,
    /** One-shot: the next request is written toward the agent, and the child dies without a sign of the prompt. */
    dieOnWrite: false,
    takenSignHeld: false,
    /** Lets the fake agent show the sign it was holding. */
    releaseSign: null as null | (() => void),
    // One-shot prompt failure that does NOT kill the transport (an ordinary
    // in-band error, e.g. an unknown model).
    promptError: null as Error | null,
    // When set, prompt() parks on this promise — lets tests abort mid-turn.
    promptBlocker: null as null | Promise<void>,
    // When set, cancelPrompt() parks on this promise — lets tests overlap
    // prompt completion with a pending cancel (the queue-reset ordering).
    cancelBlocker: null as null | Promise<void>,
    // askUser escalations routed through the permission handler mock; the
    // per-call handler index proves the CURRENT instance answered.
    askUserCalls: [] as unknown[],
    askUserOutcome: null as unknown,
    askUserHandlerIndex: [] as number[],
    permissionHandlers: [] as unknown[],
    // Recorded by the seedBerryBotMcpBridge mock: [dataDir, server] pairs.
    seedCalls: [] as Array<[string, { command: string; args: string[] }]>,
    // Cross-mock ordering: 'seed' must precede the first 'spawn' (berry
    // reads enabled.yaml at process start).
    spawnOrder: [] as string[]
}))

vi.mock('./utils/berryBackend', () => ({
    createBerryBackend: vi.fn((env?: unknown, opts?: { model?: string; dataDir?: string }) => {
        harness.createCalls.push({ env, opts })
        harness.spawnOrder.push('spawn')
        const state = { prompts: 0, dead: false }
        const backend = {
            initialize: vi.fn(async () => {}),
            supportsLoadSession: vi.fn(() => harness.loadSupported),
            suppressUpdatesDuring: vi.fn(async (fn: () => Promise<unknown>) => {
                harness.suppressCalls += 1
                harness.insideSuppress = true
                try {
                    return await fn()
                } finally {
                    harness.insideSuppress = false
                }
            }),
            newSession: vi.fn(async (config: unknown) => {
                harness.newSessionConfig = config
                return 'berry-session-1'
            }),
            loadSession: vi.fn(async (config: { sessionId: string }) => {
                harness.loadInsideSuppress = harness.insideSuppress
                if (harness.loadError) throw harness.loadError
                // Mirrors the real AcpSdkBackend.loadSession: berry answers
                // session/load with {} and the backend falls back to the
                // REQUESTED id.
                return config.sessionId
            }),
            isTransportAlive: vi.fn(() => !state.dead),
            supportsImagePrompts: vi.fn(() => harness.supportsImages),
            // Shaped like the real one: the record is the launcher's to make (`shouldSend`), the agent's stdin
            // takes the request (`onSent`), and it shows it has the prompt (`onTaken`) — unless a test holds that sign.
            prompt: vi.fn(async (
                _sessionId: string,
                content: unknown[],
                onUpdate: (message: unknown) => void,
                options?: { shouldSend?: () => boolean; timing?: { onSent?: () => void; onTaken?: () => void } },
            ): Promise<boolean> => {
                state.prompts += 1
                if (harness.promptBlocker) {
                    await harness.promptBlocker
                }
                if (options?.shouldSend && !options.shouldSend()) return false
                // The child is already gone when the request is made: nothing is written. (The real transport
                // answers such a request "not dispatched".)
                if (harness.dieAfterPrompts !== null && state.prompts > harness.dieAfterPrompts) {
                    state.dead = true
                    throw deadTransportError()
                }
                options?.timing?.onSent?.()
                if (harness.dieOnWrite) {
                    // Written toward the agent, and it died without a sign of the prompt.
                    harness.dieOnWrite = false
                    state.dead = true
                    throw deadTransportError(undefined, false)
                }
                if (harness.promptError) {
                    const error = harness.promptError
                    harness.promptError = null
                    throw error
                }
                if (harness.takenSignHeld) await new Promise<void>(resolve => { harness.releaseSign = resolve })
                options?.timing?.onTaken?.()
                harness.prompts.push(content)
                onUpdate({ type: 'text', text: 'answer' })
                return true
            }),
            cancelPrompt: vi.fn(async () => {
                if (harness.cancelBlocker) {
                    await harness.cancelBlocker
                }
            }),
            getConfigOptionByCategory: vi.fn(() => harness.modelOption),
            getSessionModelsMetadata: vi.fn(() => harness.modelsMetadata),
            setConfigOption: vi.fn(async (sessionId: string, configId: string, value: string) => {
                harness.setConfigOptionCalls.push({ sessionId, configId, value })
                return {}
            }),
            onStderrError: vi.fn(),
            onPermissionRequest: vi.fn(),
            setSessionInfoUpdateListener: vi.fn((listener: (update: { title?: unknown }) => void) => {
                harness.titleListener = listener
            }),
            disconnect: vi.fn(async () => {})
        }
        harness.backends.push(backend)
        harness.backend = backend
        return backend
    }),
    resolveBerryDataDir: vi.fn(() => EXPECTED_DATA_DIR)
}))

vi.mock('./utils/berryPromptContent', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./utils/berryPromptContent')>()
    return {
        ...actual,
        buildBerryPromptContent: vi.fn(async (
            _backend: unknown,
            text: string,
            images: unknown[] | undefined,
            opts: { sessionId?: string } | undefined
        ) => {
            harness.promptContentInputs.push({ text, images, sessionId: opts?.sessionId })
            const prompt: Array<Record<string, unknown>> = [{ type: 'text', text }]
            if (images && images.length > 0 && harness.supportsImages) {
                for (const image of images) {
                    const attachment = image as { path: string; mimeType: string }
                    prompt.push({ type: 'image', data: `b64:${attachment.path}`, mimeType: attachment.mimeType })
                }
            }
            return prompt
        })
    }
})

vi.mock('./utils/berryMcpSeed', () => ({
    seedBerryBotMcpBridge: vi.fn((dataDir: string, server: { command: string; args: string[] }) => {
        harness.seedCalls.push([dataDir, server])
        harness.spawnOrder.push('seed')
    })
}))

vi.mock('@/codex/utils/buildBerryMcpBridge', () => ({
    buildBerryMcpBridge: vi.fn(async () => ({
        server: { url: 'http://127.0.0.1:0/mcp', stop: vi.fn() },
        mcpServers: {}
    }))
}))

vi.mock('@/modules/common/permission/AcpPermissionHandler', () => ({
    AcpPermissionHandler: class {
        // Index of this instance among all constructions: respawn tests
        // prove the escalation routes to the CURRENT handler.
        readonly instance: number
        constructor(...args: unknown[]) {
            this.instance = harness.permissionHandlers.length
            harness.permissionHandlers.push(this)
            harness.permissionHandlerArgs.push(args)
        }
        // Captured instances: the askUserTool MCP callback routes here.
        async askUser(input: unknown): Promise<unknown> {
            harness.askUserCalls.push(input)
            harness.askUserHandlerIndex.push(this.instance)
            return harness.askUserOutcome ?? { status: 'canceled', reason: 'mock' }
        }
        async cancelAll(): Promise<void> {}
    }
}))

vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: () => null }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }))

import { ACP_INDETERMINATE_SYMBOL, ACP_NOT_DISPATCHED_SYMBOL } from '@/agent/backends/acp/AcpStdioTransport'
import { BerryRemoteLauncher } from './berryRemoteLauncher'

/** The transport's own typed marker for dead-transport failures (process
 *  exit, closed transport, failed stdin write) — what a real dead-child
 *  session/prompt rejection carries. */
function deadTransportError(message = 'ACP process exited (code=1, signal=null)', notDispatched = true): Error {
    const error = new Error(message)
    Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true })
    // A request the transport finds its child already gone rejects as never written; one that was written and
    // then lost the child carries only the indeterminate mark.
    if (notDispatched) Object.defineProperty(error, ACP_NOT_DISPATCHED_SYMBOL, { value: true })
    return error
}

function createQueue() {
    const queue = new MessageQueue2<BerryMode>((m) => JSON.stringify(m))
    return queue
}

/** Session variant whose queue stays open — lets tests exercise the
 * launcher mid-flight (like the real MCP ask tool call would be). */
function createSessionFromQueue(queue: MessageQueue2<BerryMode>, sessionId: string | null = null) {
    const session = {
        path: '/tmp/berry-test',
        logPath: '/tmp/berry-test/berry-bot.log',
        client: {
            rpcHandlerManager: { registerHandler: vi.fn() },
            sessionId: BERRY_ROW_ID,
            getMetadata: vi.fn(() => ({})),
            updateMetadata: vi.fn(),
            sendClaudeSessionMessage: vi.fn(),
            notePromptWritten: vi.fn(() => true),
            notePromptHeld: vi.fn(),
            emitSteerIndeterminate: vi.fn()
        },
        queue,
        sessionId,
        getPermissionMode: () => 'default' as const,
        onThinkingChange: vi.fn(),
        // Mirror AgentSessionBase: the ACP session id becomes the session's
        // persisted id, so a respawn resumes it instead of starting over.
        onSessionFound: vi.fn((id: string) => {
            session.sessionId = id
        }),
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn()
    }
    return session
}

function createSessionWithBatches(batches: Array<[string, BerryMode]>, sessionId: string | null = null) {
    const queue = createQueue()
    for (const [message, mode] of batches) {
        queue.push(message, mode)
    }
    queue.close()
    return createSessionFromQueue(queue, sessionId)
}

function createSession(mode?: BerryMode, sessionId: string | null = null) {
    return createSessionWithBatches([['first', mode ?? {}]], sessionId)
}

describe('BerryRemoteLauncher', () => {
    afterEach(() => {
        harness.backend = null
        harness.backends = []
        harness.createCalls = []
        harness.newSessionConfig = null
        harness.prompts = []
        harness.loadError = null
        harness.loadSupported = true
        harness.insideSuppress = false
        harness.loadInsideSuppress = null
        harness.suppressCalls = 0
        harness.titleListener = null
        harness.modelOption = null
        harness.modelsMetadata = null
        harness.setConfigOptionCalls = []
        harness.supportsImages = false
        harness.promptContentInputs = []
        harness.permissionHandlerArgs = []
        harness.dieAfterPrompts = null
        harness.dieOnWrite = false
        harness.takenSignHeld = false
        harness.releaseSign?.()
        harness.releaseSign = null
        harness.promptError = null
        harness.promptBlocker = null
        harness.cancelBlocker = null
        harness.askUserCalls = []
        harness.askUserOutcome = null
        harness.askUserHandlerIndex = []
        harness.permissionHandlers = []
        harness.seedCalls = []
        harness.spawnOrder = []
    })

    it('creates a fresh ACP session without MCP injection and forwards text prompts', async () => {
        const session = createSession()
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backend?.newSession).toHaveBeenCalledWith({
            cwd: '/tmp/berry-test',
            mcpServers: []
        })
        expect(session.onSessionFound).toHaveBeenCalledWith('berry-session-1')
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(session.sendAgentMessage).toHaveBeenCalledWith({
            type: 'message',
            message: 'answer'
        })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
        expect(harness.backend?.disconnect).toHaveBeenCalled()
    })

    it('spawns the backend with the isolated data dir and the spawn-time model lever', async () => {
        // Berry reads BERRY_AGENT_MODEL/BERRY_AGENT_DATA_DIR only at process
        // spawn; every backend creation must carry both levers.
        const session = createSession({ model: GLM_FLASH })
        const launcher = new BerryRemoteLauncher(session as never, { model: GLM_FLASH })

        await launcher.launch()

        expect(harness.createCalls).toEqual([
            { env: process.env, opts: { model: GLM_FLASH, dataDir: EXPECTED_DATA_DIR } }
        ])
    })

    it('spawns without a model lever when the session has none', async () => {
        const session = createSession()
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.createCalls).toEqual([
            { env: process.env, opts: { model: undefined, dataDir: EXPECTED_DATA_DIR } }
        ])
    })

    it('restores the persisted session through session/load inside suppressUpdatesDuring', async () => {
        // Berry has no session/resume: its restore path is session/load
        // (agentCapabilities.loadSession), which replays the stored history
        // before live attach. The replay must run inside the backend's
        // suppression window so it never reaches the hub transcript.
        const session = createSession(undefined, 'berry-existing-1')
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backend?.loadSession).toHaveBeenCalledWith({
            sessionId: 'berry-existing-1',
            cwd: '/tmp/berry-test',
            mcpServers: []
        })
        expect(harness.loadInsideSuppress).toBe(true)
        expect(harness.suppressCalls).toBe(1)
        expect(harness.backend?.newSession).not.toHaveBeenCalled()
        // session/load returns {} — the requested id is what both sides keep.
        expect(session.onSessionFound).toHaveBeenCalledWith('berry-existing-1')
    })

    it('falls back to a fresh Berry session when session/load fails', async () => {
        const session = createSession(undefined, 'berry-existing-1')
        const launcher = new BerryRemoteLauncher(session as never)
        harness.loadError = new Error('unknown session id')

        await launcher.launch()

        expect(harness.backend?.loadSession).toHaveBeenCalled()
        expect(harness.backend?.newSession).toHaveBeenCalledWith({ cwd: '/tmp/berry-test', mcpServers: [] })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Berry session load failed; starting a new session.'
        })
    })

    it('falls back without probing session/load when the server does not advertise it', async () => {
        const session = createSession(undefined, 'berry-existing-1')
        const launcher = new BerryRemoteLauncher(session as never)
        harness.loadSupported = false

        await launcher.launch()

        expect(harness.backend?.loadSession).not.toHaveBeenCalled()
        expect(harness.backend?.newSession).toHaveBeenCalledWith({ cwd: '/tmp/berry-test', mcpServers: [] })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Berry session load failed; starting a new session.'
        })
    })

    it('does not mirror native session_info_update titles (the Hub owns titles)', async () => {
        const session = createSession()
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        // Berry seeds its native title with the raw first user message;
        // mirroring it would suppress Hub title generation.
        expect(harness.titleListener).toBeNull()
        expect(session.client.sendClaudeSessionMessage).not.toHaveBeenCalled()
    })

    it('never pushes a permission mode onto the agent (no set_mode axis) and scopes grants to the session', async () => {
        // Berry implements neither session/set_mode nor any other runtime
        // mode RPC: the Berry Bot permission bridge is the only live enforcement.
        // The launcher must not try to switch a sandbox axis, and the bridge
        // must treat "allow for session" as allow_once (berry persists
        // allow_always answers stickily in tool-policy.json).
        const session = createSession()
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect('setMode' in (harness.backend ?? {})).toBe(false)
        const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
        const modeFailures = events.filter((call) =>
            String((call[0] as { message?: string } | undefined)?.message ?? '')
                .toLowerCase()
                .includes('mode'))
        expect(modeFailures).toEqual([])
        expect(harness.permissionHandlerArgs).toHaveLength(1)
        expect(harness.permissionHandlerArgs[0][3]).toEqual({ sessionScopedPermissionGrants: true })
        // The bridge still receives the live permission-mode getter.
        expect(typeof harness.permissionHandlerArgs[0][2]).toBe('function')
    })

    it('still sends read-only turns — the Berry Bot permission bridge decides', async () => {
        // The old read-only skip-turn branch bricked sessions whenever the
        // (phantom) sandbox switch failed; with bridge-only enforcement,
        // read-only turns are sent and the classifier denies writes.
        const session = createSessionWithBatches([
            ['first', { permissionMode: 'read-only' }],
            ['second', { permissionMode: 'yolo' }]
        ])
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
    })

    it('reports the spawn-time model lever without touching any config-option surface', async () => {
        // BERRY_AGENT_MODEL at spawn is berry's only model lever; the
        // config-option discovery/switch path was a phantom rail (berry
        // exposes no model config option at all) and is retired.
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        const onConfigDiscovered = vi.fn()
        const session = createSession()
        const launcher = new BerryRemoteLauncher(session as never, { model: GLM_FLASH, onConfigDiscovered })

        await launcher.launch()

        // No probe of the (nonexistent) option face, no switch call — the
        // host is simply told which model the spawn lever set.
        expect(harness.backend?.getConfigOptionByCategory).not.toHaveBeenCalled()
        expect(harness.setConfigOptionCalls).toEqual([])
        expect(onConfigDiscovered).toHaveBeenCalledWith(GLM_FLASH)
    })

    it('does not attempt a model switch for a queued mode.model (no catalog, no rail)', async () => {
        // No model option and no metadata on the wire — with the rail gone a
        // queued mode.model must be ignored: no set_config_option probe, no
        // 'Cannot switch model' event, and the turn still runs.
        harness.modelOption = null
        harness.modelsMetadata = null
        const session = createSessionWithBatches([['first', { model: GLM_FLASH }]])
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toEqual([])
        const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
        const switchFailures = events.filter((call) =>
            String((call[0] as { message?: string } | undefined)?.message ?? '').includes('switch model'))
        expect(switchFailures).toEqual([])
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
    })

    it('ignores an explicit Default (model: null) request — no reset attempt, no event', async () => {
        harness.modelOption = null
        harness.modelsMetadata = null
        const session = createSessionWithBatches([['first', { model: null }]])
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toEqual([])
        const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
        const resetFailures = events.filter((call) =>
            String((call[0] as { message?: string } | undefined)?.message ?? '').includes('Cannot reset'))
        expect(resetFailures).toEqual([])
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('routes image attachments into inline ACP image blocks', async () => {
        // Berry advertises promptCapabilities.image: images ride the queued
        // turn's mode and become {type:'image'} content blocks at prompt
        // time, gated on the backend's advertised capability.
        harness.supportsImages = true
        const images = [{ path: '/uploads/shot.png', mimeType: 'image/png', filename: 'shot.png' }]
        const session = createSessionWithBatches([
            ['look at this', { imageAttachments: images }]
        ])
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.promptContentInputs).toEqual([{
            text: 'look at this',
            images,
            sessionId: BERRY_ROW_ID
        }])
        expect(harness.prompts).toEqual([[
            { type: 'text', text: 'look at this' },
            { type: 'image', data: 'b64:/uploads/shot.png', mimeType: 'image/png' }
        ]])
    })

    it('keeps plain text prompts on turns without images', async () => {
        const session = createSession()
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.promptContentInputs).toEqual([{
            text: 'first',
            images: undefined,
            sessionId: BERRY_ROW_ID
        }])
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('does not register the ListBerryModels catalog RPC (model rail retired)', async () => {
        // The hub route is deleted and berry has nothing to serve a catalog
        // from: the RPC must not be registered at all, so a stale client
        // query gets a clean unregistered-method answer instead of a phantom
        // catalog (or a parked handler that can never resolve).
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.modelsMetadata = {
            availableModels: [{ modelId: GLM, name: 'GLM-5.3' }],
            currentModelId: GLM
        }
        const session = createSession()
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        const registered = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
            .map((call) => call[0])
        expect(registered).not.toContain('listBerryModels')
        // No metadata read either — nothing consumes the (phantom) catalog.
        expect(harness.backends[0].getSessionModelsMetadata).not.toHaveBeenCalled()
    })

    it('respawns the backend and retries the prompt when the ACP process dies mid-session', async () => {
        // First backend survives exactly one prompt; the second prompt finds
        // the subprocess dead (indeterminate transport failure). The launcher
        // must respawn the backend, restore the persisted session through
        // session/load, and deliver the message on the fresh backend instead
        // of wedging the session. (Distinct modes keep the two messages in
        // separate queue batches.)
        harness.dieAfterPrompts = 1
        const session = createSessionWithBatches([
            ['first', { permissionMode: 'yolo' }],
            ['second', {}]
        ])
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backends).toHaveLength(2)
        // The dead backend is disposed exactly once.
        expect(harness.backends[0].disconnect).toHaveBeenCalledTimes(1)
        // The respawn restored the persisted ACP session id on the fresh
        // backend via session/load.
        expect(harness.backends[1].initialize).toHaveBeenCalled()
        expect(harness.backends[1].loadSession).toHaveBeenCalledWith({
            sessionId: 'berry-session-1',
            cwd: '/tmp/berry-test',
            mcpServers: []
        })
        expect(session.onSessionFound).toHaveBeenCalledTimes(2)
        // Every spawn carries the isolated data dir lever.
        expect(harness.createCalls).toHaveLength(2)
        for (const call of harness.createCalls) {
            expect(call.opts?.dataDir).toBe(EXPECTED_DATA_DIR)
        }
        // The retried prompt delivered the second message successfully.
        expect(harness.backends[1].prompt).toHaveBeenCalledWith(
            'berry-session-1',
            [{ type: 'text', text: 'second' }],
            expect.any(Function),
            expect.objectContaining({ shouldSend: expect.any(Function), timing: expect.any(Object) })
        )
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: expect.stringContaining('restarting')
        })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
        // Cleanup tears down the respawned backend.
        expect(harness.backends[1].disconnect).toHaveBeenCalledTimes(1)
    })

    it('starts a fresh session when the respawned backend cannot load the persisted one', async () => {
        // No persisted id at startup (fresh session), so the load error only
        // bites when the respawn tries to load the now-persisted id.
        harness.dieAfterPrompts = 1
        harness.loadError = new Error('session store unavailable')
        const session = createSessionWithBatches([
            ['first', { permissionMode: 'yolo' }],
            ['second', {}]
        ])
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[1].loadSession).toHaveBeenCalled()
        expect(harness.backends[1].newSession).toHaveBeenCalledWith({
            cwd: '/tmp/berry-test',
            mcpServers: []
        })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Berry session load failed; starting a new session.'
        })
        // The retried prompt still ran on the fresh session.
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }], [{ type: 'text', text: 'second' }]])
    })

    it('respawns with the same spawn-time model lever and zero model-switch traffic', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.dieAfterPrompts = 1
        const session = createSessionWithBatches([
            ['first', { model: GLM_FLASH }],
            ['second', {}]
        ])
        const launcher = new BerryRemoteLauncher(session as never, { model: GLM_FLASH })

        await launcher.launch()

        // The fresh child re-applies the model through BERRY_AGENT_MODEL at
        // spawn (both create calls carry the lever); no config-option switch
        // is issued on either backend, and the session-scoped permission
        // grants ride both bridges. There is no sandbox-mode axis or model
        // rail to rebind — the bridge reads the live mode.
        expect(harness.backends).toHaveLength(2)
        expect(harness.createCalls.map((call) => call.opts?.model)).toEqual([GLM_FLASH, GLM_FLASH])
        expect(harness.setConfigOptionCalls).toEqual([])
        expect(harness.permissionHandlerArgs).toHaveLength(2)
        for (const args of harness.permissionHandlerArgs) {
            expect(args[3]).toEqual({ sessionScopedPermissionGrants: true })
        }
    })

    it('does not respawn when the prompt failure is not a transport death', async () => {
        // An in-band JSON-RPC error on a live transport (e.g. unknown model)
        // must not spawn a replacement process.
        harness.promptError = new Error('unknown model option')
        const session = createSession()
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backends).toHaveLength(1)
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Berry prompt failed: unknown model option'
        })
    })

    it('does not respawn on a plain JSON-RPC error whose text merely mentions "process exited"', async () => {
        // Regression: the old raw-text gate matched this LIVE backend's
        // agent-side error and needlessly respawned a healthy transport. Only
        // the transport's typed indeterminate marker may trigger a respawn.
        harness.promptError = new Error(
            'session/prompt failed: the agent process exited unexpectedly while handling the turn (-32603)'
        )
        const session = createSession()
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backends).toHaveLength(1)
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: expect.stringContaining('Berry prompt failed')
        })
        const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
        const restarts = events.filter((call) =>
            String((call[0] as { message?: string } | undefined)?.message ?? '')
                .toLowerCase()
                .includes('restart'))
        expect(restarts).toEqual([])
    })

    it('reports the failure without a second respawn when the retried prompt fails again', async () => {
        // Every prompt attempt dies (dieAfterPrompts = 0): the respawn runs
        // once, its retry fails, and the error is reported — no respawn cycle.
        // Nothing reached the agent either time, so the prompt is handed back, not reported as a failed turn.
        harness.dieAfterPrompts = 0
        const session = createSessionWithBatches([['first', {}]])
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backends).toHaveLength(2)
        expect(session.sendSessionEvent).not.toHaveBeenCalledWith({
            type: 'message',
            message: expect.stringContaining('Berry prompt failed')
        })
        // Not consumed, and not kept as "outcome unknown": the hub still holds it as waiting, for whoever brings the
        // session up next. Nothing is said of a retry this launcher will not make — its queue here is closed.
        expect(session.sendSessionEvent).not.toHaveBeenCalledWith({
            type: 'message',
            message: expect.stringContaining('Berry could not be reached')
        })
        expect(session.client.notePromptHeld).toHaveBeenCalledWith([])
        expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
    })

    it('does not tell the hub "consumed" until Berry shows it has the prompt', async () => {
        harness.takenSignHeld = true
        const queue = createQueue()
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        const session = createSessionFromQueue(queue)
        const launcher = new BerryRemoteLauncher(session as never)
        const launched = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.backend?.newSession).toHaveBeenCalled())
            queue.push('first', {}, 'first-id')
            await vi.waitFor(() => expect(harness.backend?.prompt).toHaveBeenCalledOnce())
            expect(session.client.notePromptWritten).toHaveBeenCalledExactlyOnceWith(['first-id'], 'first', undefined, undefined, undefined)
            await new Promise<void>(resolve => setTimeout(resolve, 50))
            expect(consumed).not.toHaveBeenCalled()

            harness.releaseSign?.()
            await vi.waitFor(() => expect(consumed).toHaveBeenCalledExactlyOnceWith(['first-id']))
        } finally {
            harness.releaseSign?.()
            queue.close()
            await launched
        }
    })

    it('says when Berry has sent nothing for minutes of a turn, instead of a turn that only spins', async () => {
        // The backend measures the silence and speaks through the hook the launcher hands it with the send
        // (`PromptDelivery` `onStall`): what is said is the agent's name and how long.
        harness.takenSignHeld = true
        const queue = createQueue()
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        const session = createSessionFromQueue(queue)
        const launcher = new BerryRemoteLauncher(session as never)
        const launched = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.backend?.newSession).toHaveBeenCalled())
            queue.push('first', {}, 'first-id')
            await vi.waitFor(() => expect(harness.backend?.prompt).toHaveBeenCalledOnce())
            const options = harness.backend!.prompt.mock.calls[0]![3] as { timing: { onStall?: (silentMs: number) => void } }
            options.timing.onStall!(4 * 60_000)
            expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('Berry has sent nothing for 4 minutes and the turn is still open')
            })
            // The notice is all: the prompt is neither consumed nor held by it, and goes out once.
            expect(consumed).not.toHaveBeenCalled()
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()

            harness.releaseSign?.()
            await vi.waitFor(() => expect(consumed).toHaveBeenCalledExactlyOnceWith(['first-id']))
            expect(harness.backend?.prompt).toHaveBeenCalledOnce()
        } finally {
            harness.releaseSign?.()
            queue.close()
            await launched
        }
    })

    it('brings a fresh Berry up but does not send the prompt again when the dead one may have read it', async () => {
        // The request was written toward the agent, and the child died without any sign of the prompt. The launcher
        // used to send it again on the fresh agent — twice run, whenever the first had in fact read it.
        harness.dieOnWrite = true
        const session = createSessionWithBatches([['first', {}]], 'berry-persisted')
        // The batch needs its id from the hub for this to be the real situation.
        session.queue.reset()
        session.queue.push('first', {}, 'first-id')
        session.queue.close()
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[1].loadSession).toHaveBeenCalledWith({ sessionId: 'berry-persisted', cwd: '/tmp/berry-test', mcpServers: [] })
        expect(harness.backends[1].prompt).not.toHaveBeenCalled()
        expect(session.client.emitSteerIndeterminate).toHaveBeenCalledExactlyOnceWith(['first-id'])
        // Not consumed and not "never left": the record stays one a later process looks up in Berry's own session.
        expect(session.client.notePromptHeld).not.toHaveBeenCalled()
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: expect.stringContaining('not being sent again on a guess')
        })
        expect(session.sendSessionEvent).not.toHaveBeenCalledWith({
            type: 'message',
            message: expect.stringContaining('Berry prompt failed')
        })
    })

    it('keeps the session alive when a stop arrives while the queue is idle', async () => {
        // Regression (ported from dsh): after the abort swapped in a fresh
        // AbortController, re-reading this.abortController.signal saw the
        // replacement (never aborted) and mistook the aborted idle wait for
        // a closed queue — the loop broke and a Stop on an IDLE session
        // killed the whole session instead of just cancelling the turn.
        const queue = new MessageQueue2<BerryMode>((m) => JSON.stringify(m))
        const session = createSessionFromQueue(queue)
        const launcher = new BerryRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.backend?.newSession).toHaveBeenCalled())

        // Stop while the loop is parked on the empty queue.
        await launcher.kill()

        // The session survives: a message sent after the stop still runs.
        queue.push('after-stop', {})
        queue.close()
        await done

        expect(harness.backends).toHaveLength(1)
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'after-stop' }]])
    })

    it('drops a follow-up queued before the stop when the prompt finishes before the cancel', async () => {
        // The queue reset must happen synchronously, BEFORE the cancel
        // awaits (ported from dsh): the in-flight prompt can complete while
        // cancelPrompt is still on the wire, and a follow-up queued ahead of
        // the stop must already be gone when the loop comes back — not run
        // after the user already saw "Session aborted".
        let releasePrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releasePrompt = resolve })
        let releaseCancel!: () => void
        harness.cancelBlocker = new Promise((resolve) => { releaseCancel = resolve })
        const queue = new MessageQueue2<BerryMode>((m) => JSON.stringify(m))
        queue.push('first', {})
        const session = createSessionFromQueue(queue)
        const launcher = new BerryRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.backend?.prompt).toHaveBeenCalled())

        // Queued BEFORE the stop — must be dropped, not run.
        queue.push('second', {})

        const killPromise = launcher.kill()
        // The prompt settles while the cancel is still pending; the loop
        // returns to the queue in that window.
        releasePrompt()
        releaseCancel()
        await killPromise

        queue.close()
        await done

        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'message', message: 'Session aborted' })
    })

    it('seeds the berry-bot MCP bridge into the isolated dataDir before the first spawn', async () => {
        // Berry reads enabled.yaml only at process start: the bridge URL
        // must be on disk BEFORE spawnBackend() runs, in the per-row
        // dataDir, carrying the absolute bridge command and the --tools
        // whitelist that includes ask_user_question.
        const { buildBerryMcpBridge } = await import('@/codex/utils/buildBerryMcpBridge')
        const stop = vi.fn()
        vi.mocked(buildBerryMcpBridge).mockResolvedValueOnce({
            server: { url: 'http://127.0.0.1:9/mcp', stop },
            mcpServers: {
                berry: {
                    command: '/usr/local/bin/berry-bot',
                    args: [
                        'mcp',
                        '--url',
                        'http://127.0.0.1:9/mcp',
                        '--tools',
                        'ask_user_question,skill_lookup',
                        '--berry-session-id',
                        'berry-bot-berry-row-1'
                    ],
                    tools: {}
                }
            }
        } as never)
        const session = createSession()
        const launcher = new BerryRemoteLauncher(session as never)

        await launcher.launch()

        expect(buildBerryMcpBridge).toHaveBeenCalledWith(session.client, {
            enableChangeTitle: false,
            skillLookup: { workingDirectory: '/tmp/berry-test', flavor: 'berry' },
            askUserTool: { escalate: expect.any(Function) }
        })
        expect(harness.spawnOrder).toEqual(['seed', 'spawn'])
        expect(harness.seedCalls).toHaveLength(1)
        const [dataDir, server] = harness.seedCalls[0]
        expect(dataDir).toBe(EXPECTED_DATA_DIR)
        expect(server.command).toBe('/usr/local/bin/berry-bot')
        const toolsIndex = server.args.indexOf('--tools')
        expect(toolsIndex).toBeGreaterThan(-1)
        expect(server.args[toolsIndex + 1]).toContain('ask_user_question')
        // The bridge server is torn down with the launcher.
        expect(stop).toHaveBeenCalled()
    })

    it('keeps session/load and session/new free of mcpServers (ACP -32602 boundary)', async () => {
        // Even with a non-empty bridge config seeded, the ACP mounts must
        // stay empty: berry's ACP face rejects non-empty mcpServers with
        // -32602 (the enabled.yaml plugin row is the only MCP carrier).
        const { buildBerryMcpBridge } = await import('@/codex/utils/buildBerryMcpBridge')
        const bridge = {
            server: { url: 'http://127.0.0.1:9/mcp', stop: vi.fn() },
            mcpServers: {
                berry: { command: '/usr/local/bin/berry-bot', args: ['mcp', '--url', 'http://127.0.0.1:9/mcp'], tools: {} }
            }
        } as never
        vi.mocked(buildBerryMcpBridge).mockResolvedValueOnce(bridge)
        vi.mocked(buildBerryMcpBridge).mockResolvedValueOnce(bridge)
        const session = createSession(undefined, 'berry-existing-1')
        await new BerryRemoteLauncher(session as never).launch()

        expect(harness.backends[0].loadSession).toHaveBeenCalledWith({
            sessionId: 'berry-existing-1',
            cwd: '/tmp/berry-test',
            mcpServers: []
        })
        // The load-failure fallback path stays empty too.
        harness.loadError = new Error('stale session')
        const session2 = createSession(undefined, 'berry-existing-2')
        await new BerryRemoteLauncher(session2 as never).launch()

        expect(harness.backends[1].loadSession).toHaveBeenCalled()
        expect(harness.backends[1].newSession).toHaveBeenCalledWith({ cwd: '/tmp/berry-test', mcpServers: [] })
    })

    it('routes the MCP ask_user_question escalation through the permission bridge', async () => {
        // Berry ships no native ask-user tool at all — the bridge tool is
        // the only way its model can ask the user, escalating through the
        // CURRENT permission handler so every client renders the
        // interactive AskUserQuestion card. The captured askUserTool
        // callback is what the MCP server invokes.
        const { buildBerryMcpBridge } = await import('@/codex/utils/buildBerryMcpBridge')
        let escalate: ((input: unknown) => Promise<unknown>) | undefined
        vi.mocked(buildBerryMcpBridge).mockImplementationOnce(
            async (_client: unknown, options?: { askUserTool?: { escalate: (input: unknown) => Promise<unknown> } }) => {
                escalate = options?.askUserTool?.escalate
                return {
                    server: { url: 'http://127.0.0.1:9/mcp', stop: vi.fn() },
                    mcpServers: {}
                } as never
            }
        )
        harness.askUserOutcome = { status: 'answered', answers: [{ id: 'q1', selected: ['Yes'] }] }
        const queue = createQueue()
        queue.push('first', {})
        const session = createSessionFromQueue(queue)
        const launcher = new BerryRemoteLauncher(session as never)

        // Keep the launcher alive: cleanup() drops the permission handler at
        // session end, so the escalation is exercised mid-flight like the
        // real MCP tool call would be.
        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        expect(escalate).toBeInstanceOf(Function)
        const questions = { questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }] }
        const outcome = await escalate!(questions)
        expect(harness.askUserCalls).toEqual([questions])
        expect(outcome).toEqual({ status: 'answered', answers: [{ id: 'q1', selected: ['Yes'] }] })

        queue.close()
        await done

        // After cleanup the handler is gone: the closure degrades to a
        // canceled outcome instead of throwing.
        expect(await escalate!({ questions: [] })).toEqual({
            status: 'canceled',
            reason: 'Berry session is not established'
        })
    })

    it('routes the escalation to the respawned permission handler after a backend restart', async () => {
        // The escalate closure reads the live field: a mid-session respawn
        // swaps the permission handler, and a later ask_user_question must
        // reach the replacement (bound to the fresh transport), never the
        // corpse.
        const { buildBerryMcpBridge } = await import('@/codex/utils/buildBerryMcpBridge')
        let escalate: ((input: unknown) => Promise<unknown>) | undefined
        vi.mocked(buildBerryMcpBridge).mockImplementationOnce(
            async (_client: unknown, options?: { askUserTool?: { escalate: (input: unknown) => Promise<unknown> } }) => {
                escalate = options?.askUserTool?.escalate
                return {
                    server: { url: 'http://127.0.0.1:9/mcp', stop: vi.fn() },
                    mcpServers: {}
                } as never
            }
        )
        harness.askUserOutcome = { status: 'answered', answers: [{ id: 'q1', selected: ['Yes'] }] }
        // First backend survives exactly one prompt; the second dies and
        // triggers the respawn path.
        harness.dieAfterPrompts = 1
        const queue = createQueue()
        queue.push('first', { permissionMode: 'yolo' })
        queue.push('second', {})
        const session = createSessionFromQueue(queue)
        const launcher = new BerryRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
        expect(harness.permissionHandlerArgs).toHaveLength(2)

        const questions = { questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }] }
        const outcome = await escalate!(questions)
        // The CURRENT (second) handler answered, not the dead one.
        expect(harness.askUserCalls).toEqual([questions])
        expect(harness.askUserHandlerIndex).toEqual([1])
        expect(outcome).toEqual({ status: 'answered', answers: [{ id: 'q1', selected: ['Yes'] }] })

        queue.close()
        await done
    })
})
