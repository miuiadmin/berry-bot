import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { HermesMode } from './types'

const GLM = 'newapi:glm-5.3'
const GLM_FLASH = 'newapi:glm-5.3-flash'

const harness = vi.hoisted(() => ({
    // Latest created backend (existing tests assert against it); `backends`
    // records every creation in order so respawn tests can tell the dead
    // backend from its replacement apart.
    backend: null as Record<string, ReturnType<typeof vi.fn>> | null,
    backends: [] as Array<Record<string, ReturnType<typeof vi.fn>>>,
    createCalls: [] as Array<{ env?: Record<string, string | undefined> }>,
    newSessionConfig: null as unknown,
    prompts: [] as unknown[][],
    promptErrorQueue: [] as unknown[],
    /** While set, the fake agent takes a request off stdin but does not show it has the prompt. */
    takenSignHeld: false,
    /** Lets the fake agent show the sign it was holding. */
    releaseSign: null as null | (() => void),
    initializeErrorQueue: [] as unknown[],
    resumeError: null as Error | null,
    resumeSupported: true,
    // When non-empty, each resumeSession() call parks on the next entry
    // (shifted off the front; a resolved entry passes straight through) —
    // lets tests abort inside a chosen respawn window without parking the
    // initial establishment's resume too.
    resumeBlockerQueue: [] as Array<Promise<void>>,
    // Set while suppressUpdatesDuring's callback runs; lets the resumeSession
    // mock record whether it executed inside the suppression window.
    insideSuppress: false,
    resumeInsideSuppress: null as boolean | null,
    suppressCalls: 0,
    titleListener: null as ((update: { title?: unknown }) => void) | null,
    modelOption: null as { id: string; category?: string; currentValue?: string } | null,
    thoughtLevelOption: null as { id: string; category?: string; currentValue?: string } | null,
    modelsMetadata: null as {
        availableModels: Array<{ modelId: string; name?: string }>
        currentModelId: string | null
    } | null,
    setConfigOptionCalls: [] as Array<{ sessionId: string; configId: string; value: string }>,
    setModeCalls: [] as Array<{ sessionId: string; modeId: string; syncThoughtLevel?: boolean }>,
    setModeError: null as Error | null,
    configOptionError: null as Error | null,
    // askUser escalations routed through the permission handler mock.
    askUserCalls: [] as unknown[],
    askUserOutcome: null as unknown,
    // When non-empty, each prompt() call parks on the next entry (shifted
    // off the front) AFTER recording — lets tests act between batches.
    promptBlockerQueue: [] as Array<Promise<void>>,
    // When set, newSession() parks on this promise — lets tests query the
    // catalog RPC while session/new is still pending.
    newSessionBlocker: null as null | Promise<void>,
    // When set, disconnect() parks on this promise — lets tests query the
    // catalog RPC while a respawn is still tearing the dead backend down.
    disconnectBlocker: null as null | Promise<void>,
    // Whether the (mocked) backend advertises promptCapabilities.image.
    imagePrompts: false,
    // Captured current-mode listener of the latest backend.
    modeListener: null as ((update: { sessionId: string | null; currentModeId: string }) => void) | null,
    // What the (mocked) backend reports as the session's current mode.
    currentMode: null as string | null
}))

vi.mock('./utils/hermesBackend', () => ({
    createHermesBackend: vi.fn((env?: unknown) => {
        harness.createCalls.push({ env: env as Record<string, string | undefined> | undefined })
        const backend = {
            initialize: vi.fn(async () => {
                if (harness.initializeErrorQueue.length > 0) {
                    const error = harness.initializeErrorQueue.shift()
                    if (error) throw error
                }
            }),
            supportsSessionResume: vi.fn(() => harness.resumeSupported),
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
                if (harness.newSessionBlocker) {
                    await harness.newSessionBlocker
                }
                return 'hermes-session-1'
            }),
            resumeSession: vi.fn(async (config: { sessionId: string }) => {
                harness.resumeInsideSuppress = harness.insideSuppress
                const blocker = harness.resumeBlockerQueue.shift()
                if (blocker) {
                    await blocker
                }
                if (harness.resumeError) throw harness.resumeError
                return config.sessionId
            }),
            // Shaped like the real one: the record is the launcher's to make (`shouldSend`), the agent's stdin
            // takes the request (`onSent`), and it shows it has the prompt (`onTaken`) — unless a test holds that sign.
            prompt: vi.fn(async (
                _sessionId: string,
                content: unknown[],
                onUpdate: (message: unknown) => void,
                options?: { shouldSend?: () => boolean; timing?: { onSent?: () => void; onTaken?: () => void } },
            ): Promise<boolean> => {
                if (options?.shouldSend && !options.shouldSend()) return false
                // Record every attempt (failed ones too) so respawn tests can
                // prove the SAME batch was retried.
                harness.prompts.push(content)
                const blocker = harness.promptBlockerQueue.shift()
                if (blocker) {
                    await blocker
                }
                options?.timing?.onSent?.()
                if (harness.promptErrorQueue.length > 0) {
                    const error = harness.promptErrorQueue.shift()
                    if (error) throw error
                }
                if (harness.takenSignHeld) await new Promise<void>(resolve => { harness.releaseSign = resolve })
                options?.timing?.onTaken?.()
                onUpdate({ type: 'text', text: 'answer' })
                return true
            }),
            cancelPrompt: vi.fn(async () => {}),
            getConfigOptionByCategory: vi.fn((_sessionId: string, category: string) =>
                category === 'thought_level' ? harness.thoughtLevelOption : harness.modelOption),
            getSessionModelsMetadata: vi.fn(() => harness.modelsMetadata),
            setConfigOption: vi.fn(async (sessionId: string, configId: string, value: string) => {
                harness.setConfigOptionCalls.push({ sessionId, configId, value })
                if (harness.configOptionError) throw harness.configOptionError
                return {}
            }),
            setMode: vi.fn(async (sessionId: string, modeId: string, opts?: { syncThoughtLevel?: boolean }) => {
                harness.setModeCalls.push({ sessionId, modeId, syncThoughtLevel: opts?.syncThoughtLevel })
                if (harness.setModeError) throw harness.setModeError
                return {}
            }),
            onStderrError: vi.fn(),
            onPermissionRequest: vi.fn(),
            supportsImagePrompts: vi.fn(() => harness.imagePrompts),
            setCurrentModeUpdateListener: vi.fn((listener: (update: { sessionId: string | null; currentModeId: string }) => void) => {
                harness.modeListener = listener
            }),
            getSessionCurrentMode: vi.fn(() => harness.currentMode ?? undefined),
            setSessionInfoUpdateListener: vi.fn((listener: (update: { title?: unknown }) => void) => {
                harness.titleListener = listener
            }),
            disconnect: vi.fn(async () => {
                if (harness.disconnectBlocker) {
                    await harness.disconnectBlocker
                }
            })
        }
        harness.backends.push(backend)
        harness.backend = backend
        return backend
    })
}))

vi.mock('@/modules/common/permission/AcpPermissionHandler', () => ({
    AcpPermissionHandler: class {
        // Mirrors the real handler: constructing it registers the backend's
        // permission callback (that registration is what the re-offer-window
        // test observes).
        constructor(
            _session: unknown,
            backend?: { onPermissionRequest?: (handler: (request: unknown) => void) => void }
        ) {
            backend?.onPermissionRequest?.(() => {})
        }
        // Captured instances: the askUserTool MCP callback routes here.
        async askUser(input: unknown): Promise<unknown> {
            harness.askUserCalls.push(input)
            return harness.askUserOutcome ?? { status: 'canceled', reason: 'mock' }
        }
        async cancelAll(): Promise<void> {}
    }
}))

vi.mock('@/codex/utils/buildBerryMcpBridge', () => ({
    buildBerryMcpBridge: vi.fn(async () => ({
        server: { url: 'http://127.0.0.1:0/mcp', stop: vi.fn() },
        mcpServers: {}
    }))
}))

vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: () => null }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }))

import { ACP_INDETERMINATE_SYMBOL, ACP_NOT_DISPATCHED_SYMBOL } from '@/agent/backends/acp/AcpStdioTransport'
import { HermesRemoteLauncher } from './hermesRemoteLauncher'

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

/** Whether `promise` settled within a short window (true) or is still parked
 * (false) — proves a catalog query parks through a blocked window instead of
 * answering a terminal error immediately. */
async function settlesQuickly(promise: Promise<unknown>): Promise<boolean> {
    return await Promise.race([
        promise.then(() => true, () => true),
        new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 25) })
    ])
}

function createSessionFromQueue(queue: MessageQueue2<HermesMode>, sessionId: string | null = null) {
    return {
        path: '/tmp/hermes-test',
        logPath: '/tmp/hermes-test/berry-bot.log',
        client: {
            rpcHandlerManager: { registerHandler: vi.fn() },
            getMetadata: vi.fn(() => ({})),
            updateMetadata: vi.fn(),
            sendClaudeSessionMessage: vi.fn(),
            notePromptWritten: vi.fn(() => true),
            notePromptHeld: vi.fn(),
            emitSteerIndeterminate: vi.fn(),
            flushMetadata: vi.fn(async () => true)
        },
        queue,
        sessionId,
        getPermissionMode: () => 'default' as const,
        onThinkingChange: vi.fn(),
        onSessionFound: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn()
    }
}

function createSessionWithBatches(batches: Array<[string, HermesMode]>, sessionId: string | null = null) {
    const queue = new MessageQueue2<HermesMode>((m) => JSON.stringify(m))
    for (const [message, mode] of batches) {
        queue.push(message, mode)
    }
    queue.close()
    return createSessionFromQueue(queue, sessionId)
}

function createSession(mode?: HermesMode, sessionId: string | null = null) {
    return createSessionWithBatches([['first', mode ?? {}]], sessionId)
}

describe('HermesRemoteLauncher', () => {
    afterEach(() => {
        harness.backend = null
        harness.backends = []
        harness.createCalls = []
        harness.newSessionConfig = null
        harness.prompts = []
        harness.promptErrorQueue = []
        harness.initializeErrorQueue = []
        harness.resumeError = null
        harness.resumeSupported = true
        harness.resumeBlockerQueue = []
        harness.insideSuppress = false
        harness.resumeInsideSuppress = null
        harness.suppressCalls = 0
        harness.titleListener = null
        harness.modelOption = null
        harness.thoughtLevelOption = null
        harness.modelsMetadata = null
        harness.setConfigOptionCalls = []
        harness.setModeCalls = []
        harness.setModeError = null
        harness.configOptionError = null
        harness.newSessionBlocker = null
        harness.disconnectBlocker = null
        harness.askUserCalls = []
        harness.askUserOutcome = null
        harness.promptBlockerQueue = []
        harness.imagePrompts = false
        harness.modeListener = null
        harness.currentMode = null
    })

    it('creates a fresh ACP session and forwards text prompts', async () => {
        const session = createSession()
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backend?.newSession).toHaveBeenCalledWith({
            cwd: '/tmp/hermes-test',
            mcpServers: []
        })
        expect(session.onSessionFound).toHaveBeenCalledWith('hermes-session-1')
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(session.sendAgentMessage).toHaveBeenCalledWith({
            type: 'message',
            message: 'answer'
        })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
        expect(harness.backend?.disconnect).toHaveBeenCalled()
    })

    it('resumes through session/resume inside suppressUpdatesDuring', async () => {
        // Hermes replays the restored transcript on session/resume; the call
        // must run inside the backend's suppression window so the replayed
        // session/update stream never reaches the hub transcript.
        const session = createSession(undefined, 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backend?.resumeSession).toHaveBeenCalledWith({
            sessionId: 'hermes-existing-1',
            cwd: '/tmp/hermes-test',
            mcpServers: [],
            resumeTimeoutMs: 600_000
        })
        expect(harness.resumeInsideSuppress).toBe(true)
        expect(harness.suppressCalls).toBe(1)
        expect(harness.backend?.newSession).not.toHaveBeenCalled()
        expect(session.onSessionFound).toHaveBeenCalledWith('hermes-existing-1')
    })

    it('falls back to a fresh Hermes session when native resume fails', async () => {
        const session = createSession(undefined, 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)
        harness.resumeError = new Error('method not found')

        await launcher.launch()

        expect(harness.backend?.resumeSession).toHaveBeenCalled()
        expect(harness.backend?.newSession).toHaveBeenCalledWith({ cwd: '/tmp/hermes-test', mcpServers: [] })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Hermes session was not found on the agent; starting a new session.'
        })
    })

    it('falls back without probing session/resume when the server does not advertise it', async () => {
        const session = createSession(undefined, 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)
        harness.resumeSupported = false

        await launcher.launch()

        expect(harness.backend?.resumeSession).not.toHaveBeenCalled()
        expect(harness.backend?.newSession).toHaveBeenCalledWith({ cwd: '/tmp/hermes-test', mcpServers: [] })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Hermes session was not found on the agent; starting a new session.'
        })
    })

    it('forks to a fresh session when hermes reports the stored id gone (not_found)', async () => {
        const session = createSession(undefined, 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)
        // hermes answers a resume of an unknown gateway session with an
        // internal error whose data carries the bounded "not_found" reason.
        harness.resumeError = Object.assign(new Error('Internal error'), {
            code: -32603,
            data: { details: 'not_found' }
        })

        await launcher.launch()

        expect(harness.backend?.newSession).toHaveBeenCalledWith({ cwd: '/tmp/hermes-test', mcpServers: [] })
        expect(session.onSessionFound).toHaveBeenCalledWith('hermes-session-1')
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Hermes session was not found on the agent; starting a new session.'
        })
    })

    it('keeps the stored session id and surfaces the error when a resume times out mid-replay', async () => {
        const session = createSessionWithBatches([['hello', {}]], 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)
        harness.resumeError = new Error(`ACP request 'session/resume' timed out after 600000ms`)

        await launcher.launch()

        // No silent fork: the stored hermesSessionId stays, the failure is
        // surfaced (initial establishment, then the per-message respawn
        // attempt), and the batch is dropped rather than run on a fork.
        expect(harness.backends[0].newSession).not.toHaveBeenCalled()
        expect(session.onSessionFound).not.toHaveBeenCalled()
        const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
            .map((call) => String((call[0] as { message?: string } | undefined)?.message ?? ''))
        expect(events.some((message) => message.includes('Hermes resume failed:'))).toBe(true)
        expect(events.some((message) => message.includes('Keeping the previous session'))).toBe(true)
        expect(harness.prompts).toEqual([])
    })

    it('does not mirror native session_info_update titles (the Hub owns titles)', async () => {
        const session = createSession()
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        // Hermes seeds its native title with the raw first user message;
        // mirroring it would suppress Hub title generation.
        expect(harness.titleListener).toBeNull()
        expect(session.client.sendClaudeSessionMessage).not.toHaveBeenCalled()
    })

    it('applies the session permission mode onto the Hermes edit-approval axis at startup', async () => {
        const session = createSession()
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        // The fake session reports 'default'; set_mode is issued once without
        // thought-level syncing (hermes edit modes are not effort values).
        expect(harness.setModeCalls).toEqual([
            { sessionId: 'hermes-session-1', modeId: 'default', syncThoughtLevel: false }
        ])
    })

    it('switches the edit mode per-turn when the queued mode requests yolo', async () => {
        const session = createSessionWithBatches([
            ['first', { permissionMode: 'yolo' }],
            ['second', { permissionMode: 'yolo' }],
            ['third', { permissionMode: 'safe-yolo' }]
        ])
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        // Startup default, then yolo (dont_ask) once — repeated yolo turns do
        // not re-issue set_mode — and finally safe-yolo (accept_edits).
        expect(harness.setModeCalls.map((call) => call.modeId)).toEqual([
            'default',
            'dont_ask',
            'accept_edits'
        ])
    })

    it('degrades gracefully when session/set_mode fails', async () => {
        const session = createSessionWithBatches([['first', { permissionMode: 'yolo' }]])
        const launcher = new HermesRemoteLauncher(session as never)
        harness.setModeError = new Error('method not found: session/set_mode')

        await launcher.launch()

        // The turn still runs: Berry Bot-side auto-approval honors the mode even
        // when the Hermes edit axis cannot be switched.
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: expect.stringContaining('edit mode switch failed')
        })
    })

    it('discovers the current model from the model config option', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        const onConfigDiscovered = vi.fn()
        const session = createSession()
        const launcher = new HermesRemoteLauncher(session as never, { onConfigDiscovered })

        await launcher.launch()

        // No override → no set_config_option call, only discovery.
        expect(harness.setConfigOptionCalls).toEqual([])
        expect(onConfigDiscovered).toHaveBeenCalledWith(GLM)
    })

    it('applies a spawn model override through session/set_config_option', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        const onConfigDiscovered = vi.fn()
        const session = createSession({ model: GLM_FLASH })
        const launcher = new HermesRemoteLauncher(session as never, { model: GLM_FLASH, onConfigDiscovered })

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toEqual([{
            sessionId: 'hermes-session-1',
            configId: 'model',
            value: GLM_FLASH
        }])
        expect(onConfigDiscovered).toHaveBeenCalledWith(GLM_FLASH)
    })

    it('switches the model per-turn when the queued mode requests a different one', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        const session = createSession({ model: GLM_FLASH })
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toEqual([{
            sessionId: 'hermes-session-1',
            configId: 'model',
            value: GLM_FLASH
        }])
        // The prompt still ran after the switch.
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('resets to the server default when Default is requested after a spawn-time override', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        const onConfigDiscovered = vi.fn()
        // Production sequence: spawn with an override, user later picks
        // "Default" in the picker, next message carries model: null.
        const session = createSessionWithBatches([['first', { model: null }]])
        const launcher = new HermesRemoteLauncher(session as never, { model: GLM_FLASH, onConfigDiscovered })

        await launcher.launch()

        expect(harness.setConfigOptionCalls.map((call) => call.value)).toEqual([GLM_FLASH, GLM])
        expect(onConfigDiscovered).toHaveBeenCalledWith(GLM_FLASH)
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('resets to the server default when Default is requested after a per-turn switch', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        const session = createSessionWithBatches([
            ['first', { model: GLM_FLASH }],
            ['second', { model: null }]
        ])
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.setConfigOptionCalls.map((call) => call.value)).toEqual([GLM_FLASH, GLM])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('keeps the running model and reports back when Default is requested but no default was discovered', async () => {
        // No model config option and no metadata: the server never reported a
        // default to reset to.
        harness.modelOption = null
        harness.modelsMetadata = null
        const onModelRollback = vi.fn()
        const session = createSessionWithBatches([
            ['first', { model: GLM_FLASH }],
            ['second', { model: null }]
        ])
        const launcher = new HermesRemoteLauncher(session as never, { onModelRollback })

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toEqual([])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Cannot reset the Hermes model: the agent did not report a default model.'
        })
        // Both prompts still ran.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('keeps the previous model and rolls back when a per-turn switch fails', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.configOptionError = new Error('unknown model option')
        const onModelRollback = vi.fn()
        const session = createSession({ model: GLM_FLASH })
        const launcher = new HermesRemoteLauncher(session as never, { onModelRollback })

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toHaveLength(1)
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Failed to switch Hermes model: unknown model option'
        })
        expect(onModelRollback).toHaveBeenCalledWith(GLM)
        // The prompt still ran with the unchanged model.
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('does not treat an ordinary turn without model metadata as a reset request', async () => {
        // No model option and no metadata: the server never reported a model,
        // so a preference-less turn (mode {}) must run as an ordinary prompt
        // without emitting the reset-failure event.
        harness.modelOption = null
        harness.modelsMetadata = null
        const session = createSession()
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
        const resetFailures = events.filter((call) =>
            String((call[0] as { message?: string } | undefined)?.message ?? '').includes('Cannot reset'))
        expect(resetFailures).toEqual([])
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('applies reasoning effort through the thought_level config option, mapping Default to hermes default', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'default' }
        const session = createSessionWithBatches([
            ['first', { modelReasoningEffort: 'high' }],
            ['second', { modelReasoningEffort: null }]
        ])
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        const effortCalls = harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')
        expect(effortCalls).toEqual([
            { sessionId: 'hermes-session-1', configId: 'reasoning_effort', value: 'high' },
            // null ("Default" in the picker) maps to Hermes's 'default'
            // (reset to the provider default) — not DSH's ''.
            { sessionId: 'hermes-session-1', configId: 'reasoning_effort', value: 'default' }
        ])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('skips reasoning effort with a status note when the model exposes no thought_level option', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.thoughtLevelOption = null
        const onEffortRollback = vi.fn()
        const session = createSessionWithBatches([['first', { modelReasoningEffort: 'high' }]])
        const launcher = new HermesRemoteLauncher(session as never, { onEffortRollback })

        await launcher.launch()

        expect(harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')).toEqual([])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Cannot set reasoning effort: the current Hermes model exposes no thought levels.'
        })
        // Nothing was ever applied: the host drops the preference entirely so
        // subsequent turns stop carrying the effort field.
        expect(onEffortRollback).toHaveBeenCalledWith(undefined)
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('keeps the previous effort and rolls back the host tracking when a per-turn switch fails', async () => {
        // Same contract as the model switch: a failed set_config_option must
        // not leave the hub picker showing the failed value, and later turns
        // must stop re-requesting it — the rollback reports the live value.
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'default' }
        const onEffortRollback = vi.fn()
        const queue = new MessageQueue2<HermesMode>((m) => JSON.stringify(m))
        queue.push('first', { modelReasoningEffort: 'high' })
        const session = createSessionFromQueue(queue)
        const launcher = new HermesRemoteLauncher(session as never, { onEffortRollback })

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        // The second pick fails: the model rejects the effort value.
        harness.configOptionError = new Error('invalid effort value')
        queue.push('second', { modelReasoningEffort: 'ultra' })
        queue.close()
        await done

        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Failed to switch Hermes reasoning effort: invalid effort value'
        })
        // The host is told the LIVE preference ('high' — the last applied
        // value), not the failed 'ultra'.
        expect(onEffortRollback).toHaveBeenCalledWith('high')
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('reports Default (null) as the live preference after a failed reset', async () => {
        // A failed reset-to-Default rolls the host back to the last APPLIED
        // value in the picker's domain: 'default' on the wire reports as
        // null ("Default"), not as the raw wire string.
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'default' }
        const onEffortRollback = vi.fn()
        const queue = new MessageQueue2<HermesMode>((m) => JSON.stringify(m))
        queue.push('first', { modelReasoningEffort: null })
        const session = createSessionFromQueue(queue)
        const launcher = new HermesRemoteLauncher(session as never, { onEffortRollback })

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        harness.configOptionError = new Error('boom')
        queue.push('second', { modelReasoningEffort: 'high' })
        queue.close()
        await done

        expect(onEffortRollback).toHaveBeenCalledWith(null)
    })

    it('re-applies the effort preference on the respawned backend before the retried batch', async () => {
        // The respawned `hermes acp` child must land back on the session's
        // live effort preference (same contract as the model re-apply), so
        // the retried batch does not silently run on the daemon default.
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'default' }
        const queue = new MessageQueue2<HermesMode>((m) => JSON.stringify(m))
        queue.push('first', { modelReasoningEffort: 'high' })
        const session = createSessionFromQueue(queue, 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        // The child dies on the next turn: the respawn re-applies 'high' on
        // the replacement before retrying the batch.
        harness.promptErrorQueue = [deadTransportError()]
        queue.push('second', {})
        queue.close()
        await done

        expect(harness.backends).toHaveLength(2)
        const effortCalls = harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')
        expect(effortCalls).toEqual([
            { sessionId: 'hermes-existing-1', configId: 'reasoning_effort', value: 'high' },
            { sessionId: 'hermes-existing-1', configId: 'reasoning_effort', value: 'high' }
        ])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('drops the effort preference when the respawn re-apply fails', async () => {
        // Drop-on-failure contract: the replacement child is the
        // preference's only chance to re-materialize, so a value it rejects
        // is cleared (host told: undefined) instead of failing every later
        // respawn.
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'default' }
        const onEffortRollback = vi.fn()
        const queue = new MessageQueue2<HermesMode>((m) => JSON.stringify(m))
        queue.push('first', { modelReasoningEffort: 'high' })
        const session = createSessionFromQueue(queue, 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never, { onEffortRollback })

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        harness.promptErrorQueue = [deadTransportError()]
        harness.configOptionError = new Error('model has no such thought level')
        queue.push('second', {})
        queue.close()
        await done

        expect(onEffortRollback).toHaveBeenCalledWith(undefined)
        // Turn 1's apply succeeded; the respawn re-apply threw and dropped.
        const effortCalls = harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')
        expect(effortCalls).toHaveLength(2)
        expect(harness.backends).toHaveLength(2)
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('answers ListHermesModels once a delayed session/new completes', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.modelsMetadata = {
            availableModels: [{ modelId: GLM, name: 'GLM-5.3' }],
            currentModelId: GLM
        }
        // Park session/new: the picker's catalog query arrives while the ACP
        // session is still being created.
        let releaseNewSession!: () => void
        harness.newSessionBlocker = new Promise((resolve) => { releaseNewSession = resolve })
        const session = createSession()
        const launcher = new HermesRemoteLauncher(session as never)

        const done = launcher.launch()
        const registered = await vi.waitFor(() => {
            const call = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
                .find((c) => c[0] === 'listHermesModels')
            expect(call).toBeTruthy()
            return call!
        })

        // The handler is registered before initialization; invoking it while
        // session/new is pending must park on readiness, not fail.
        const pending = (registered[1] as () => Promise<unknown>)()
        releaseNewSession()
        await done

        await expect(pending).resolves.toEqual({
            success: true,
            availableModels: [{ modelId: GLM, name: 'GLM-5.3' }],
            currentModelId: GLM
        })
    })

    it('serves ListHermesModels with the live current model', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.modelsMetadata = {
            availableModels: [
                { modelId: GLM, name: 'GLM-5.3' },
                { modelId: GLM_FLASH, name: 'GLM-5.3 Flash' }
            ],
            currentModelId: GLM
        }
        const session = createSession()
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        const registered = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
            .find((call) => call[0] === 'listHermesModels')
        expect(registered).toBeTruthy()
        const handler = registered![1] as () => Promise<unknown>
        await expect(handler()).resolves.toEqual({
            success: true,
            availableModels: [
                { modelId: GLM, name: 'GLM-5.3' },
                { modelId: GLM_FLASH, name: 'GLM-5.3 Flash' }
            ],
            currentModelId: GLM
        })
    })

    it('parks a ListHermesModels query that arrives during the MCP bridge build, then answers it', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.modelsMetadata = {
            availableModels: [{ modelId: GLM, name: 'GLM-5.3' }],
            currentModelId: GLM
        }
        // Park the bridge build: the picker's catalog query arrives while the
        // bridge HTTP server is still being created — before the first
        // establishment has run at all.
        const { buildBerryMcpBridge } = await import('@/codex/utils/buildBerryMcpBridge')
        let releaseBridge!: () => void
        const bridgeBlocker = new Promise<void>((resolve) => { releaseBridge = resolve })
        vi.mocked(buildBerryMcpBridge).mockImplementationOnce(async () => {
            await bridgeBlocker
            return {
                server: { url: 'http://127.0.0.1:0/mcp', stop: vi.fn() },
                mcpServers: {}
            }
        })
        const session = createSession()
        const launcher = new HermesRemoteLauncher(session as never)

        const done = launcher.launch()
        const registered = await vi.waitFor(() => {
            const call = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
                .find((c) => c[0] === 'listHermesModels')
            expect(call).toBeTruthy()
            return call!
        })

        // While the bridge build is pending the query must PARK on the
        // seeded placeholder readiness — the pre-fix launcher answered a
        // terminal 'Hermes session is not available' error in this window.
        const pending = (registered[1] as () => Promise<unknown>)()
        await expect(settlesQuickly(pending)).resolves.toBe(false)
        releaseBridge()
        await done

        // The first establishment adopts the placeholder and settles it: the
        // parked query now answers with the discovered catalog.
        await expect(pending).resolves.toEqual({
            success: true,
            availableModels: [{ modelId: GLM, name: 'GLM-5.3' }],
            currentModelId: GLM
        })
    })

    it('parks a ListHermesModels query that arrives during respawn teardown, then answers from the replacement', async () => {
        harness.promptErrorQueue = [deadTransportError()]
        harness.modelOption = { id: 'model', category: 'model', currentValue: GLM }
        harness.modelsMetadata = {
            availableModels: [{ modelId: GLM, name: 'GLM-5.3' }],
            currentModelId: GLM
        }
        // The first prompt dies with the transport marker; the dead backend's
        // disconnect parks, so the respawn is mid-teardown (readiness already
        // swapped, replacement not yet established) when the query arrives.
        let releaseDisconnect!: () => void
        harness.disconnectBlocker = new Promise<void>((resolve) => { releaseDisconnect = resolve })
        const session = createSessionWithBatches([['hello', {}]], 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)

        const done = launcher.launch()
        const registered = await vi.waitFor(() => {
            const call = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
                .find((c) => c[0] === 'listHermesModels')
            expect(call).toBeTruthy()
            return call!
        })
        await vi.waitFor(() => {
            const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
            expect(events.some((call) =>
                String((call[0] as { message?: string } | undefined)?.message ?? '').includes('reconnecting'))).toBe(true)
        })

        // Mid-teardown the query must PARK on the fresh pending handshake
        // armed at the top of the respawn — the pre-fix launcher served the
        // settled handshake's dead backend here.
        const pending = (registered[1] as () => Promise<unknown>)()
        await expect(settlesQuickly(pending)).resolves.toBe(false)
        releaseDisconnect()
        await done

        await expect(pending).resolves.toEqual({
            success: true,
            availableModels: [{ modelId: GLM, name: 'GLM-5.3' }],
            currentModelId: GLM
        })
        // The answer was served from the REPLACEMENT backend's metadata,
        // never from the corpse.
        expect(harness.backends[1].getSessionModelsMetadata).toHaveBeenCalledWith('hermes-existing-1')
        expect(harness.backends[0].getSessionModelsMetadata).not.toHaveBeenCalled()
    })

    it('respawns the ACP backend and retries the same batch when the child process dies', async () => {
        // Gateway daemon restart killed the `hermes acp` child: the first
        // prompt rejects with the transport's typed dead-marker.
        harness.promptErrorQueue = [deadTransportError()]
        const session = createSessionWithBatches([['hello', {}]], 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        // The dead backend was disconnected and a fresh one created + initialized.
        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[0].disconnect).toHaveBeenCalled()
        expect(harness.backends[1].initialize).toHaveBeenCalled()
        // The respawn resumes the persisted daemon session id, inside the
        // same replay suppression as the initial resume.
        expect(harness.backends[1].resumeSession).toHaveBeenCalledWith({
            sessionId: 'hermes-existing-1',
            cwd: '/tmp/hermes-test',
            mcpServers: [],
            resumeTimeoutMs: 600_000
        })
        expect(harness.resumeInsideSuppress).toBe(true)
        // The SAME batch ran against the dead transport and again on the
        // replacement — and the retry's answer reached the hub.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'hello' }],
            [{ type: 'text', text: 'hello' }]
        ])
        expect(session.sendAgentMessage).toHaveBeenCalledWith({
            type: 'message',
            message: 'answer'
        })
        // Exactly one reconnect status line for the whole respawn.
        const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
        const reconnectLines = events.filter((call) =>
            String((call[0] as { message?: string } | undefined)?.message ?? '').includes('reconnecting'))
        expect(reconnectLines).toHaveLength(1)
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Hermes connection lost; reconnecting…'
        })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
        expect(harness.backends[1].disconnect).toHaveBeenCalled()
    })

    it('re-applies the edit mode on the respawned backend before the retried batch', async () => {
        harness.promptErrorQueue = [deadTransportError()]
        const session = createSessionWithBatches([['hello', { permissionMode: 'yolo' }]], 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        // Startup default + queued yolo on the first backend; the respawn
        // re-issues the session-stored default and then yolo for the retry —
        // the fresh process must not silently fall back to default mode.
        expect(harness.setModeCalls.map((call) => call.modeId)).toEqual([
            'default',
            'dont_ask',
            'default',
            'dont_ask'
        ])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'hello' }],
            [{ type: 'text', text: 'hello' }]
        ])
    })

    it('drops the retried batch when a user stop lands during the respawn', async () => {
        // Abort-generation guard (ported from dsh): a stop that lands while
        // the replacement backend is being established must discard the
        // already-dequeued batch — the user saw 'Session aborted' and the
        // queue was reset, so the retry would run a message the user killed.
        harness.promptErrorQueue = [deadTransportError()]
        // Park only the RESPAWN's session/resume (the initial
        // establishment's resume passes through a resolved slot) so the stop
        // lands inside the reconnect window.
        let releaseResume!: () => void
        const park = new Promise<void>((resolve) => { releaseResume = resolve })
        harness.resumeBlockerQueue = [Promise.resolve(), park]
        const queue = new MessageQueue2<HermesMode>((m) => JSON.stringify(m))
        queue.push('hello', {})
        const session = createSessionFromQueue(queue, 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)

        const done = launcher.launch()
        // 'hello' ran once and died with the transport; the respawn parks
        // inside session/resume on the fresh backend.
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        await vi.waitFor(() => expect(harness.backends[1]?.resumeSession).toHaveBeenCalled())

        const killPromise = launcher.kill()
        releaseResume()
        await killPromise

        // The aborted 'hello' must be dropped, not retried; the loop stays
        // alive and the NEXT message runs on the respawned backend.
        queue.push('third', {})
        queue.close()
        await done

        expect(harness.backends).toHaveLength(2)
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'hello' }],
            [{ type: 'text', text: 'third' }]
        ])
        expect(harness.backends[1].prompt).toHaveBeenCalledWith(
            'hermes-existing-1',
            [{ type: 'text', text: 'third' }],
            expect.any(Function),
            expect.objectContaining({ shouldSend: expect.any(Function), timing: expect.any(Object) })
        )
    })

    it('surfaces the error and keeps the loop alive when the respawn also fails', async () => {
        harness.promptErrorQueue = [deadTransportError()]
        // First initialize succeeds (initial establishment), the respawn's
        // initialize fails (gateway still down); the next message's fresh
        // respawn attempt succeeds again.
        harness.initializeErrorQueue = [null, new Error('Failed to spawn hermes: not found')]
        // Distinct modes so the queue keeps the two messages as separate
        // batches instead of merging them into one turn.
        const session = createSessionWithBatches([
            ['a', {}],
            ['b', { permissionMode: 'yolo' }]
        ], 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()
        // Initial backend, the failed respawn's partial backend (dropped and
        // disconnected), and the successful respawn for the later message.
        expect(harness.backends).toHaveLength(3)
        expect(harness.backends[0].disconnect).toHaveBeenCalled()
        expect(harness.backends[1].disconnect).toHaveBeenCalled()
        // 'a' ran once against the dead transport (no retry — the respawn
        // failed); the error was surfaced and the loop continued into 'b',
        // which respawned fresh and ran on the new backend.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'a' }],
            [{ type: 'text', text: 'b' }]
        ])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Hermes reconnect failed: Failed to spawn hermes: not found'
        })
        expect(harness.backends[2].resumeSession).toHaveBeenCalledWith({
            sessionId: 'hermes-existing-1',
            cwd: '/tmp/hermes-test',
            mcpServers: [],
            resumeTimeoutMs: 600_000
        })
    })

    it('does not respawn when the prompt fails with a regular agent error', async () => {
        harness.promptErrorQueue = [new Error('unknown session')]
        const session = createSession()
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        // A JSON-RPC rejection is not a dead transport: old behavior only.
        expect(harness.backends).toHaveLength(1)
        expect(harness.backends[0].disconnect).toHaveBeenCalledTimes(1)
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Hermes prompt failed: unknown session'
        })
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('mounts the berry-bot MCP bridge servers on a fresh ACP session and stops the server with the launcher', async () => {
        const { buildBerryMcpBridge } = await import('@/codex/utils/buildBerryMcpBridge')
        const stop = vi.fn()
        vi.mocked(buildBerryMcpBridge).mockResolvedValueOnce({
            server: { url: 'http://127.0.0.1:9/mcp', stop },
            mcpServers: {
                berry: { command: '/usr/local/bin/berry-bot', args: ['mcp', '--url', 'http://127.0.0.1:9/mcp'], tools: {} }
            }
        } as never)
        const session = createSession()
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        expect(buildBerryMcpBridge).toHaveBeenCalledWith(session.client, {
            enableChangeTitle: false,
            skillLookup: { workingDirectory: '/tmp/hermes-test', flavor: 'hermes' },
            askUserTool: { escalate: expect.any(Function) }
        })
        expect(harness.backend?.newSession).toHaveBeenCalledWith({
            cwd: '/tmp/hermes-test',
            mcpServers: [{
                name: 'berry',
                command: '/usr/local/bin/berry-bot',
                args: ['mcp', '--url', 'http://127.0.0.1:9/mcp'],
                env: []
            }]
        })
        // The bridge HTTP server is torn down with the launcher.
        expect(stop).toHaveBeenCalled()
    })

    it('remounts the same berry-bot MCP bridge servers on resume and on the respawned backend', async () => {
        const { buildBerryMcpBridge } = await import('@/codex/utils/buildBerryMcpBridge')
        vi.mocked(buildBerryMcpBridge).mockResolvedValueOnce({
            server: { url: 'http://127.0.0.1:9/mcp', stop: vi.fn() },
            mcpServers: {
                berry: { command: '/usr/local/bin/berry-bot', args: ['mcp', '--url', 'http://127.0.0.1:9/mcp'], tools: {} }
            }
        } as never)
        // Gateway daemon restart mid-conversation: the first prompt dies with
        // the transport's typed dead-marker and the launcher respawns.
        harness.promptErrorQueue = [deadTransportError()]
        const session = createSessionWithBatches([['hello', {}]], 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        const expectedServers = [{
            name: 'berry',
            command: '/usr/local/bin/berry-bot',
            args: ['mcp', '--url', 'http://127.0.0.1:9/mcp'],
            env: []
        }]
        // Hermes mounts client MCP servers on resume too: the initial resume
        // and the respawn's resume both carry the SAME bridge list — built
        // once per launcher, remounted by every establishment.
        expect(harness.backends[0].resumeSession).toHaveBeenCalledWith({
            sessionId: 'hermes-existing-1',
            cwd: '/tmp/hermes-test',
            mcpServers: expectedServers,
            resumeTimeoutMs: 600_000
        })
        expect(harness.backends[1].resumeSession).toHaveBeenCalledWith({
            sessionId: 'hermes-existing-1',
            cwd: '/tmp/hermes-test',
            mcpServers: expectedServers,
            resumeTimeoutMs: 600_000
        })
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'hello' }],
            [{ type: 'text', text: 'hello' }]
        ])
    })

    it('routes the MCP ask_user_question escalation through the permission bridge', async () => {
        // Hermes's ACP profile has no native ask-user tool over the wire;
        // the bridge tool escalates through the CURRENT permission handler so
        // every client renders the interactive AskUserQuestion card. The
        // captured askUserTool callback is what the MCP server invokes.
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
        const queue = new MessageQueue2<HermesMode>((m) => JSON.stringify(m))
        queue.push('first', {})
        const session = createSessionFromQueue(queue)
        const launcher = new HermesRemoteLauncher(session as never)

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
    })

    it('threads the session peer-tools preference into the hermes child env', async () => {
        // Same gating contract as the other ACP flavors: the session's
        // captured preference rides the child env so a hermes-shell
        // `berry-bot ping-peer` inside the agent respects it.
        const previous = process.env.BERRY_DISABLE_PEER_TOOLS
        delete process.env.BERRY_DISABLE_PEER_TOOLS
        try {
            const disabled = createSessionWithBatches([['first', {}]])
            ;(disabled.client as { peerToolsDisabled?: boolean }).peerToolsDisabled = true
            await new HermesRemoteLauncher(disabled as never).launch()
            expect(harness.createCalls).toHaveLength(1)
            expect(harness.createCalls[0].env?.BERRY_DISABLE_PEER_TOOLS).toBe('1')

            harness.createCalls = []
            const enabled = createSessionWithBatches([['first', {}]])
            ;(enabled.client as { peerToolsDisabled?: boolean }).peerToolsDisabled = false
            await new HermesRemoteLauncher(enabled as never).launch()
            expect(harness.createCalls[0].env?.BERRY_DISABLE_PEER_TOOLS).toBe('0')
        } finally {
            if (previous !== undefined) {
                process.env.BERRY_DISABLE_PEER_TOOLS = previous
            }
        }
    })

    it('registers the permission handler before initialize/resume (re-offered cards in the window)', async () => {
        // Hermes re-offers pending permission cards as request_permission
        // DURING initialize/resume, before the RPC resolves: the handler must
        // already be registered on the new backend at that point, or the
        // re-offer hits a handler-less backend and gets answered away.
        let releaseResume!: () => void
        const park = new Promise<void>((resolve) => { releaseResume = resolve })
        harness.resumeBlockerQueue = [park]
        const queue = new MessageQueue2<HermesMode>((m) => JSON.stringify(m))
        queue.push('hello', {})
        queue.close()
        const session = createSessionFromQueue(queue, 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.backends[0].resumeSession).toHaveBeenCalled())

        // Mid-resume: the backend already carries a permission handler.
        expect(harness.backends[0].onPermissionRequest).toHaveBeenCalled()
        releaseResume()
        await done
    })

    it('emits a mode-change notice and re-asserts after a foreign current_mode_update', async () => {
        // Another surface (hermes TUI / dashboard) switched the edit policy:
        // the launcher says so, drops the apply dedupe, and the NEXT batch
        // re-issues session/set_mode with the Berry Bot-side preference. The
        // first prompt parks so the change demonstrably lands BETWEEN the
        // two batches (distinct modes keep them separate).
        let releaseFirst!: () => void
        const park = new Promise<void>((resolve) => { releaseFirst = resolve })
        harness.promptBlockerQueue = [park]
        const session = createSessionWithBatches([
            ['first', {}],
            ['second', { permissionMode: 'default' }]
        ])
        const launcher = new HermesRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        harness.modeListener!({ sessionId: 'hermes-session-1', currentModeId: 'dont_ask' })
        releaseFirst()
        await done

        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Hermes mode changed elsewhere; re-asserting'
        })
        // Startup default, then default AGAIN on the second batch (the dedupe
        // was cleared by the foreign change) — not silently left in dont_ask.
        expect(harness.setModeCalls.map((call) => call.modeId)).toEqual(['default', 'default'])
    })

    it('ignores the current_mode_update echo of its own set_mode', async () => {
        let releaseFirst!: () => void
        const park = new Promise<void>((resolve) => { releaseFirst = resolve })
        harness.promptBlockerQueue = [park]
        const session = createSessionWithBatches([
            ['first', {}],
            ['second', { permissionMode: 'default' }]
        ])
        const launcher = new HermesRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        // The async echo of the launcher's own 'default' switch (and a repeat
        // of it) is not a foreign change: no notice, no extra set_mode.
        harness.modeListener!({ sessionId: 'hermes-session-1', currentModeId: 'default' })
        harness.modeListener!({ sessionId: 'hermes-session-1', currentModeId: 'default' })
        releaseFirst()
        await done

        const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
            .map((call) => String((call[0] as { message?: string } | undefined)?.message ?? ''))
        expect(events).not.toContain('Hermes mode changed elsewhere; re-asserting')
        expect(harness.setModeCalls.map((call) => call.modeId)).toEqual(['default'])
    })

    it('re-asserts the Berry Bot mode when the established session reports a different one', async () => {
        // Resume after a respawn: hermes reports dont_ask (left over from
        // another surface), Berry Bot's session mode is default — the launcher
        // notices and pushes its own mode back.
        harness.currentMode = 'dont_ask'
        const session = createSession(undefined, 'hermes-existing-1')
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Hermes mode changed elsewhere; re-asserting'
        })
        expect(harness.setModeCalls.map((call) => call.modeId)).toEqual(['default'])
    })

    it('escapes destructive slash verbs in plain sends but passes read-only verbs through', async () => {
        // (Distinct modes keep the two messages as separate batches.)
        const session = createSessionWithBatches([
            ['/clear the whole context', {}],
            ['/status of the build', { permissionMode: 'default' }]
        ])
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        const [escaped, passthrough] = harness.prompts as Array<Array<{ type: string; text: string }>>
        // Destructive verb: a notice line precedes the user's words (a
        // leading space would NOT escape — hermes lstrips before matching).
        expect(escaped[0].text).toContain('Hermes slash guard')
        expect(escaped[0].text).toContain('/clear the whole context')
        expect(escaped[0].text.startsWith('/')).toBe(false)
        // Read-only verb: byte-identical passthrough.
        expect(passthrough[0].text).toBe('/status of the build')
    })

    it('sends image attachments from the queued mode through the hermes prompt builder', async () => {
        // Capability absent (pinned community wrapper): the image falls back
        // to the @path text form instead of an image block.
        const session = createSessionWithBatches([
            ['look at this', {
                imageAttachments: [{ path: '/uploads/shot.png', mimeType: 'image/png', size: 4 }]
            }]
        ])
        const launcher = new HermesRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backends[0].supportsImagePrompts).toHaveBeenCalled()
        expect(harness.prompts).toEqual([[{ type: 'text', text: '@/uploads/shot.png\n\nlook at this' }]])
    })
})

describe('HermesRemoteLauncher prompt delivery', () => {
    beforeEach(() => {
        harness.backend = null
        harness.backends = []
        harness.createCalls = []
        harness.prompts = []
        harness.promptErrorQueue = []
        harness.initializeErrorQueue = []
        harness.resumeError = null
        harness.resumeSupported = true
        harness.takenSignHeld = false
        harness.releaseSign = null
    })

    afterEach(() => {
        harness.takenSignHeld = false
        harness.releaseSign?.()
        harness.releaseSign = null
    })

    /** A launcher parked on its queue; the prompt arrives once it is. */
    async function started() {
        const queue = new MessageQueue2<HermesMode>((m) => JSON.stringify(m))
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        const session = createSessionFromQueue(queue)
        const launcher = new HermesRemoteLauncher(session as never)
        const launched = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.backend?.newSession ?? harness.backend?.resumeSession).toHaveBeenCalled())
        } catch (error) {
            queue.close()
            await launched
            throw error
        }
        queue.push('A', {}, 'id-a')
        return { session, queue, consumed, launched }
    }

    const finish = async (state: Awaited<ReturnType<typeof started>>) => {
        harness.releaseSign?.()
        state.queue.close()
        await state.launched
    }

    it('does not tell the hub "consumed" until Hermes shows it has the prompt', async () => {
        harness.takenSignHeld = true
        const state = await started()
        try {
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            expect(state.session.client.notePromptWritten).toHaveBeenCalledExactlyOnceWith(['id-a'], 'A', undefined, undefined, undefined)
            await new Promise<void>(resolve => setTimeout(resolve, 50))
            expect(state.consumed).not.toHaveBeenCalled()

            harness.releaseSign?.()
            await vi.waitFor(() => expect(state.consumed).toHaveBeenCalledExactlyOnceWith(['id-a']))
        } finally {
            await finish(state)
        }
    })

    it('brings a fresh Hermes up but does not send the prompt again when the dead one may have read it', async () => {
        harness.takenSignHeld = true
        harness.promptErrorQueue = [deadTransportError(undefined, false)]
        const state = await started()
        try {
            await vi.waitFor(() => expect(state.session.client.emitSteerIndeterminate).toHaveBeenCalledExactlyOnceWith(['id-a']))
            expect(harness.backends).toHaveLength(2)
            expect(harness.prompts).toHaveLength(1)
            expect(state.consumed).not.toHaveBeenCalled()
            expect(state.session.client.notePromptHeld).not.toHaveBeenCalled()
            expect(state.queue.verifyLocalId('id-a')).toBe('unknown')
            expect(state.session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('not being sent again on a guess')
            })
        } finally {
            await finish(state)
        }
    })

    it("reports Hermes's own error for a request it answered as a failed turn, and counts the prompt taken", async () => {
        harness.promptErrorQueue = [new Error('unknown session')]
        const state = await started()
        try {
            await vi.waitFor(() => expect(state.session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message', message: 'Hermes prompt failed: unknown session'
            }))
            expect(state.consumed).toHaveBeenCalledExactlyOnceWith(['id-a'])
            expect(state.session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(harness.backends).toHaveLength(1)
        } finally {
            await finish(state)
        }
    })
})
