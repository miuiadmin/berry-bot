import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configuration } from '@/configuration'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { DeliveryAssertionOutcome } from '@/api/deliveryAssertions'
import { RPC_METHODS } from '@berry/protocol/rpcMethods'
import type { DshMode } from './types'

const FLASH = '["deepseek-official","deepseek-flash"]'
const PRO = '["deepseek-official","deepseek-v4-pro"]'
// The stock deepseek adapter's thought_level option: four explicit levels and
// never "" (it always declares a default effort, so dsh rejects "").
const STOCK_EFFORTS = [
    { value: 'off', name: 'Off' },
    { value: 'low', name: 'Low' },
    { value: 'high', name: 'High' },
    { value: 'max', name: 'Max' }
]

const harness = vi.hoisted(() => ({
    // Latest created backend (existing tests assert against it); `backends`
    // records every creation in order so respawn tests can tell the dead
    // backend from its replacement apart.
    backend: null as Record<string, ReturnType<typeof vi.fn>> | null,
    backends: [] as Array<Record<string, ReturnType<typeof vi.fn>>>,
    createCalls: [] as Array<{ env?: Record<string, string | undefined>; opts?: Parameters<typeof import('./utils/dshBackend').createDshBackend>[1] }>,
    newSessionConfig: null as unknown,
    newSessionCalls: [] as unknown[],
    promptSessionIds: [] as string[],
    prompts: [] as unknown[][],
    // Per-attempt prompt failures (shifted off the front); a null slot parks
    // the queue without failing, letting tests stage N failures + success.
    promptErrorQueue: [] as Array<Error | null>,
    initializeErrorQueue: [] as Array<Error | null>,
    // When set, prompt() finishes by emitting turn_complete with this reason.
    promptStopReason: null as string | null,
    supportsResume: false,
    resumeCalls: [] as unknown[],
    resumeError: null as Error | null,
    // When set, newSession() rejects with this — lets tests kill the backend
    // inside every recovery/reconnect window.
    newSessionError: null as Error | null,
    // When set, resumeSession() parks on this promise — lets tests abort
    // inside the post-abort respawn window.
    resumeBlocker: null as null | Promise<void>,
    supportsCancel: true,
    supportsLoad: false,
    loadCalls: [] as unknown[],
    // Registered by onSessionClosedByCancel; fired by the cancelPrompt mock
    // on the close path, mirroring the real backend.
    sessionClosedHandler: null as (() => void) | null,
    // Captured onAbortClose option of AcpPermissionHandler: the synchronous
    // pending-close handoff for permission 'abort' decisions.
    permissionAbortClose: null as ((cancellation: Promise<void>) => void) | null,
    // askUser escalations routed through the permission handler mock.
    askUserCalls: [] as unknown[],
    askUserOutcome: null as unknown,
    // Captured 3rd constructor arg: the live permission-mode getter consulted
    // by the ACP permission bridge on every permission request.
    permissionGetMode: null as (() => string | undefined) | null,
    // Captured onUserWait option: holds the backend stall watch while a card waits for the user.
    permissionUserWait: null as (() => () => void) | null,
    // Captured onCancelIssued option: arms the dsh implicit session-end
    // detector on permission 'abort' decisions.
    permissionCancelIssued: null as (() => void) | null,
    // When set, prompt() parks on this promise — lets tests abort mid-turn.
    promptBlocker: null as null | Promise<void>,
    // When set, a close-path cancelPrompt parks on this promise — lets tests
    // overlap prompt completion with a pending session/close response.
    cancelBlocker: null as null | Promise<void>,
    // When set, newSession() parks on this promise — lets tests abort inside
    // the respawn window, or query the catalog RPC while session/new is still
    // pending.
    newSessionBlocker: null as null | Promise<void>,
    // When set, disconnect() parks on this promise — lets tests query the
    // catalog RPC while a respawn is still tearing the dead backend down.
    disconnectBlocker: null as null | Promise<void>,
    modelOption: null as { id: string; category?: string; currentValue?: string } | null,
    thoughtLevelOption: null as {
        id: string
        category?: string
        currentValue?: string
        options?: Array<{ value: string; name?: string }>
    } | null,
    modelsMetadata: null as {
        availableModels: Array<{ modelId: string; name?: string }>
        currentModelId: string | null
    } | null,
    setConfigOptionCalls: [] as Array<{ sessionId: string; configId: string; value: string }>,
    configOptionError: null as Error | null,
    // Per-call set_config_option failures (shifted off the front); a null
    // slot succeeds — lets tests stage apply-then-fail sequences.
    setConfigOptionErrorQueue: [] as Array<Error | null>,
    // Mirrors the backend's advertised promptCapabilities.image gate.
    supportsImages: false,
    // Recorded by the buildDshPromptContent mock.
    promptContentInputs: [] as Array<{ text: string; images: unknown[] | undefined }>,
    // Agent messages the next prompt() emits before its text (a tool call and
    // its result); consumed by that prompt.
    promptUpdates: [] as unknown[],
    // Emitted by a FAILING prompt attempt right before it rejects (a turn that
    // got as far as a tool call and then died).
    promptUpdatesBeforeError: [] as unknown[],
    // The requests that actually went out (a prompt() whose shouldSend said no
    // is in `prompts` but not here).
    promptsSent: [] as unknown[][],
    // When set, a failing prompt() parks on this promise before it rejects —
    // the real backend takes a third of a second to drain before the launcher
    // sees the failure. `rejecting` says whether a prompt is parked there.
    rejectGate: null as null | Promise<void>,
    rejecting: false,
    afterPromptWrite: null as null | (() => Promise<void>),
    // A DSH that was written to and showed nothing of the prompt before it failed.
    takenSignHeld: false,
    // Holds the answer (the first update) after the request was written — the time DSH is at work and has shown
    // nothing yet.
    afterSent: null as null | (() => Promise<void>),
    // The backend's word that DSH has sent nothing for this long since the request was written (`timing.onStall`).
    stallHook: null as null | ((silentMs: number) => void),
}))

// Only the backend factory is replaced. The module's other exports stay real
// so the launch-argument resolution behind the DSH overlays
// (`resolveDshAcpCommand`) behaves as in production.
vi.mock('./utils/dshBackend', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./utils/dshBackend')>()
    return {
        ...actual,
        createDshBackend: vi.fn((env?: unknown, opts?: Parameters<typeof actual.createDshBackend>[1]) => {
            harness.createCalls.push({
                env: env as Record<string, string | undefined> | undefined,
                opts
            })
            const backend = {
                isTransportAlive: vi.fn(() => true),
                initialize: vi.fn(async () => {
                    if (harness.initializeErrorQueue.length > 0) {
                        const error = harness.initializeErrorQueue.shift()
                        if (error) throw error
                    }
                }),
                newSession: vi.fn(async (config: unknown) => {
                    harness.newSessionConfig = config
                    harness.newSessionCalls.push(config)
                    if (harness.newSessionBlocker) {
                        await harness.newSessionBlocker
                    }
                    if (harness.newSessionError) throw harness.newSessionError
                    return `dsh-session-${harness.newSessionCalls.length}`
                }),
                prompt: vi.fn(async (sessionId: string, content: unknown[], onUpdate: (message: unknown) => void, options?: { beforeHandlerSwap?: () => Promise<void>; shouldSend?: () => boolean; timing?: { onSent?: () => void; onTaken?: () => void; onStall?: (silentMs: number) => void } }) => {
                    harness.promptSessionIds.push(sessionId)
                    harness.prompts.push(content)
                    if (harness.promptBlocker) {
                        await harness.promptBlocker
                    }
                    await options?.beforeHandlerSwap?.()
                    if (options?.shouldSend && !options.shouldSend()) return false
                    const pendingError = harness.promptErrorQueue[0]
                    if (isAcpNotDispatchedError(pendingError)) throw harness.promptErrorQueue.shift()
                    harness.promptsSent.push(content)
                    await harness.afterPromptWrite?.()
                    options?.timing?.onSent?.()
                    harness.stallHook = (silentMs) => options?.timing?.onStall?.(silentMs)
                    await harness.afterSent?.()
                    // Like AcpSdkBackend: DSH has the prompt at its first sign of working on it, and in any case when
                    // it answers. `takenSignHeld` is a DSH that was written to and showed nothing.
                    let taken = false
                    const noteTaken = () => {
                        if (taken) return
                        taken = true
                        options?.timing?.onTaken?.()
                    }
                    const forward = (message: unknown) => {
                        const type = (message as { type?: unknown } | null)?.type
                        if (!harness.takenSignHeld && typeof type === 'string' && ['text', 'reasoning', 'tool_call', 'plan'].includes(type)) noteTaken()
                        onUpdate(message)
                    }
                    if (harness.promptErrorQueue.length > 0) {
                        const error = harness.promptErrorQueue.shift()
                        for (const extra of harness.promptUpdatesBeforeError.splice(0)) forward(extra)
                        if (harness.rejectGate) {
                            harness.rejecting = true
                            await harness.rejectGate
                        }
                        if (error) throw error
                    }
                    for (const extra of harness.promptUpdates.splice(0)) forward(extra)
                    forward({ type: 'text', text: 'answer' })
                    if (harness.promptStopReason !== null) {
                        forward({ type: 'turn_complete', stopReason: harness.promptStopReason })
                    }
                    noteTaken()
                    return true
                }),
                cancelPrompt: vi.fn(async () => {
                    if (harness.supportsCancel) return
                    if (harness.cancelBlocker) {
                        await harness.cancelBlocker
                    }
                    harness.sessionClosedHandler?.()
                }),
                supportsSessionClose: vi.fn(() => true),
                supportsDurableSessionStop: vi.fn(() => false),
                closeSessionForStop: vi.fn(async () => {}),
                closeSessionForHandoff: vi.fn(async () => {}),
                supportsLoadSession: vi.fn(() => harness.supportsLoad),
                loadSession: vi.fn(async (config: unknown) => {
                    harness.loadCalls.push(config)
                    return (config as { sessionId: string }).sessionId
                }),
                suppressUpdatesDuring: vi.fn(async (operation: () => Promise<unknown>) => operation()),
                supportsSessionResume: vi.fn(() => harness.supportsResume),
                resumeSession: vi.fn(async (config: unknown) => {
                    harness.resumeCalls.push(config)
                    if (harness.resumeBlocker) {
                        await harness.resumeBlocker
                    }
                    if (harness.resumeError) throw harness.resumeError
                    return (config as { sessionId: string }).sessionId
                }),
                supportsCancelNotification: vi.fn(() => harness.supportsCancel),
                supportsImagePrompts: vi.fn(() => harness.supportsImages),
                getConfigOptionByCategory: vi.fn((_sessionId: string, category: string) =>
                    category === 'thought_level' ? harness.thoughtLevelOption : harness.modelOption),
                getSessionModelsMetadata: vi.fn(() => harness.modelsMetadata),
                setConfigOption: vi.fn(async (sessionId: string, configId: string, value: string) => {
                    harness.setConfigOptionCalls.push({ sessionId, configId, value })
                    if (harness.setConfigOptionErrorQueue.length > 0) {
                        const error = harness.setConfigOptionErrorQueue.shift()
                        if (error) throw error
                    }
                    if (harness.configOptionError) throw harness.configOptionError
                    return {}
                }),
                onStderrError: vi.fn(),
                onSessionClosedByCancel: vi.fn((handler: () => void) => {
                    harness.sessionClosedHandler = handler
                }),
                onPermissionRequest: vi.fn(),
                beginUserWait: vi.fn(() => vi.fn()),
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
    }
})

vi.mock('./utils/dshPromptContent', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./utils/dshPromptContent')>()
    return {
        ...actual,
        buildDshPromptContent: vi.fn(async (
            _backend: unknown,
            text: string,
            images: unknown[] | undefined,
            _opts: unknown
        ) => {
            harness.promptContentInputs.push({ text, images })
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

vi.mock('@/codex/utils/buildBerryMcpBridge', () => ({
    buildBerryMcpBridge: vi.fn(async () => ({
        server: { url: 'http://127.0.0.1:0/mcp', stop: vi.fn() },
        mcpServers: {}
    }))
}))

vi.mock('@/modules/common/permission/AcpPermissionHandler', () => ({
    AcpPermissionHandler: class {
        constructor(
            _session: unknown,
            _backend: unknown,
            getPermissionMode: () => string | undefined,
            options?: {
                onCancelIssued?: () => void
                onAbortClose?: (cancellation: Promise<void>) => void
                onUserWait?: () => () => void
            }
        ) {
            harness.permissionGetMode = getPermissionMode
            harness.permissionCancelIssued = options?.onCancelIssued ?? null
            harness.permissionAbortClose = options?.onAbortClose ?? null
            harness.permissionUserWait = options?.onUserWait ?? null
        }
        // Captured instances: the askUserTool MCP callback routes here.
        async askUser(input: unknown): Promise<unknown> {
            harness.askUserCalls.push(input)
            return harness.askUserOutcome ?? { status: 'canceled', reason: 'mock' }
        }
        async cancelAll(): Promise<void> {}
    }
}))

vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: () => null }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }))

import { ACP_INDETERMINATE_SYMBOL, ACP_NOT_DISPATCHED_SYMBOL, isAcpNotDispatchedError } from '@/agent/backends/acp/AcpStdioTransport'
import { DshRemoteLauncher } from './dshRemoteLauncher'
import { delayUnlessAborted, dshTurnFailureHint } from './utils/dshTurnFailure'

// The launcher fingerprints the DSH profile directory to tell whether the
// child must be replaced before a message. By default that is the real
// `~/.dsh/profiles/acp` (and the real `~/.dsh/cordis.patch.yml`); point both
// at an empty directory so a change on the machine running the tests cannot
// reload a session in an unrelated test.
const EMPTY_PROFILE_DIR = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-profile-'))
const OUTER_DSH_PROFILE_DIR = process.env.BERRY_DSH_PROFILE_DIR
const OUTER_DSH_HOME = process.env.DSH_HOME
process.env.BERRY_DSH_PROFILE_DIR = EMPTY_PROFILE_DIR
process.env.DSH_HOME = EMPTY_PROFILE_DIR
afterEach(() => {
    process.env.BERRY_DSH_PROFILE_DIR = EMPTY_PROFILE_DIR
    process.env.DSH_HOME = EMPTY_PROFILE_DIR
})
afterAll(() => {
    restoreEnv('BERRY_DSH_PROFILE_DIR', OUTER_DSH_PROFILE_DIR)
    restoreEnv('DSH_HOME', OUTER_DSH_HOME)
    rmSync(EMPTY_PROFILE_DIR, { recursive: true, force: true })
})

function restoreEnv(name: 'BERRY_DSH_PROFILE_DIR' | 'DSH_HOME', value: string | undefined): void {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
}

/** The transport's own typed marker for dead-transport failures (process
 *  exit, closed transport, failed stdin write) — what a real dead-child
 *  session/prompt rejection carries. */
function deadTransportError(message = 'ACP process exited (code=1, signal=null)', notDispatched = true): Error {
    const error = new Error(message)
    Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true })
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

function createQueue() {
    const queue = new MessageQueue2<DshMode>((mode) => JSON.stringify(mode))
    return queue
}

function createSession(queue = createQueue(), sessionId: string | null = null) {
    const session = {
        path: '/tmp/dsh-test',
        logPath: '/tmp/dsh-test/berry-bot.log',
        client: {
            rpcHandlerManager: { registerHandler: vi.fn() },
            updateMetadata: vi.fn((fn: (metadata: unknown) => unknown) => fn({})),
            flushMetadata: vi.fn(async () => true),
            reserveDshPromptDelivery: vi.fn(async (_ids: string[]) => true),
            setSteerDeliveryState: vi.fn(async (_ids: string[], _state: 'queued' | 'dispatching') => true),
            // The hub's word about handing rows back, or `unknown` when it did not answer (ApiSessionClient.restoreSteerDelivery).
            restoreSteerDelivery: vi.fn(async (_ids: string[]): Promise<DeliveryAssertionOutcome> => 'confirmed'),
            emitSteerIndeterminate: vi.fn(),
            // The dispatch journal's word that the prompt was written down before it is sent (ApiSessionClient.notePromptWritten).
            notePromptWritten: vi.fn((_ids: readonly string[], _text?: string) => true),
            notePromptHeld: vi.fn(),
        },
        queue,
        sessionId,
        // Mirrors AgentSessionBase.onSessionFound: re-pin the id and write
        // dshSessionId metadata through the client.
        onSessionFound: vi.fn((id: string) => {
            session.sessionId = id
            session.client.updateMetadata((metadata: unknown) => ({ ...(metadata as Record<string, unknown>), dshSessionId: id }))
        }),
        // Annotated wide so tests can override the method with any mode (or
        // undefined) — the launcher only reads it through the captured getter.
        getPermissionMode: (): string | undefined => 'default',
        onThinkingChange: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn(),
        forgetIncomingMessages: vi.fn()
    }
    return session
}

/** A retry wait that yields to the event loop but takes no time: a launcher that keeps trying is watched without a hot loop starving the timers. */
const briefWait = async (): Promise<void> => { await new Promise((resolve) => setTimeout(resolve, 1)) }

function createSessionWithBatches(batches: Array<[string, DshMode]>, sessionId: string | null = null) {
    const queue = createQueue()
    for (const [message, mode] of batches) {
        queue.push(message, mode)
    }
    queue.close()
    return createSession(queue, sessionId)
}

function createSessionWithMode(mode?: DshMode) {
    return createSessionWithBatches([['first', mode ?? {}]])
}

describe('DshRemoteLauncher', () => {
    afterEach(() => {
        vi.unstubAllEnvs()
        harness.backend = null
        harness.backends = []
        harness.createCalls = []
        harness.newSessionConfig = null
        harness.newSessionCalls = []
        harness.promptSessionIds = []
        harness.prompts = []
        harness.promptErrorQueue = []
        harness.initializeErrorQueue = []
        harness.promptStopReason = null
        harness.supportsResume = false
        harness.resumeCalls = []
        harness.resumeError = null
        harness.newSessionError = null
        harness.resumeBlocker = null
        harness.supportsCancel = true
        harness.sessionClosedHandler = null
        harness.permissionAbortClose = null
        harness.permissionGetMode = null
        harness.permissionUserWait = null
        harness.askUserCalls = []
        harness.askUserOutcome = null
        harness.permissionCancelIssued = null
        harness.promptBlocker = null
        harness.takenSignHeld = false
        harness.afterSent = null
        harness.stallHook = null
        harness.cancelBlocker = null
        harness.newSessionBlocker = null
        harness.disconnectBlocker = null
        harness.modelOption = null
        harness.modelsMetadata = null
        harness.thoughtLevelOption = null
        harness.setConfigOptionCalls = []
        harness.configOptionError = null
        harness.setConfigOptionErrorQueue = []
        harness.supportsImages = false
        harness.promptContentInputs = []
        harness.promptUpdates = []
        harness.promptUpdatesBeforeError = []
        harness.promptsSent = []
        harness.rejectGate = null
        harness.rejecting = false
    })

    it('creates a fresh ACP session and forwards text prompts', async () => {
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backend?.newSession).toHaveBeenCalledWith({
            cwd: '/tmp/dsh-test',
            mcpServers: []
        })
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(session.sendAgentMessage).toHaveBeenCalledWith({
            type: 'message',
            message: 'answer'
        })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
        expect(harness.backend?.disconnect).toHaveBeenCalled()
    })

    it('wires the session permission mode into the ACP permission bridge', async () => {
        // The bridge must consult the live session mode on every permission
        // request — without this wiring, yolo cannot auto-approve and every
        // request escalates to a permission card.
        const session = createSessionWithMode()
        session.getPermissionMode = () => 'yolo'
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.permissionGetMode).not.toBeNull()
        expect(harness.permissionGetMode?.()).toBe('yolo')
    })

    it('holds the backend stall watch while a permission or question card waits for the user', async () => {
        // A card on screen is the agent waiting on the person, not the turn gone quiet: the launch wires the
        // permission handler's onUserWait to the backend's stall hold (dsh's ask_user_question bridge asks the
        // user through this same handler).
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.permissionUserWait).not.toBeNull()
        const release = vi.fn()
        ;(harness.backend!.beginUserWait as ReturnType<typeof vi.fn>).mockReturnValueOnce(release)
        expect(harness.permissionUserWait!()).toBe(release)
        expect(harness.backend!.beginUserWait).toHaveBeenCalledTimes(1)
    })

    it('observes runtime mode changes made after launch (SetSessionConfig wiring)', async () => {
        // The mode picker applies changes via SetSessionConfig →
        // session.setPermissionMode; the bridge must read through to the
        // session on each permission request, not a launch-time copy.
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()
        session.getPermissionMode = () => 'yolo'

        expect(harness.permissionGetMode?.()).toBe('yolo')
    })

    it('reports an unset permission mode to the bridge (card escalation)', async () => {
        const session = createSessionWithMode()
        session.getPermissionMode = () => undefined
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.permissionGetMode?.()).toBeUndefined()
    })

    it('attests a live pinned restore at the session-ready fence without sending a prompt', async () => {
        harness.supportsResume = true
        const queue = createQueue()
        const session = createSession(queue, 'native')
        Object.assign(session.client, { sessionId: 's' })
        const calls = session.client.rpcHandlerManager.registerHandler.mock.calls
        const handler = () => calls.find(([method]) => method === RPC_METHODS.ProbeDshResume)?.[1]
        const onReady = vi.fn(() => { expect(handler()).toBeUndefined() })
        const launcher = new DshRemoteLauncher(session as never, { hostStartMarker: 'marker', onReady })
        const done = launcher.launch()
        const challenge = { actionId: 'a', generation: 2 }
        try {
            await vi.waitFor(() => expect(handler()).toBeTypeOf('function'))
            expect(onReady).toHaveBeenCalledOnce()
            expect(await handler()(challenge)).toEqual({
                ...challenge, ready: true, sessionId: 's', dshSessionId: 'native',
                hostPid: process.pid, hostStartMarker: 'marker'
            })
            expect(harness.promptSessionIds).toEqual([])
        } finally {
            queue.close()
            await done
        }
        expect(await handler()(challenge)).toEqual({ ready: false })
    })

    it('resumes the stored ACP session instead of creating a fresh one', async () => {
        harness.supportsResume = true
        const queue = createQueue()
        queue.push('hello again', {})
        queue.close()
        const session = createSession(queue, 'dsh-stored-1')
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.resumeCalls).toEqual([{
            sessionId: 'dsh-stored-1',
            cwd: '/tmp/dsh-test',
            mcpServers: [],
            resumeTimeoutMs: 120_000
        }])
        expect(harness.newSessionCalls).toHaveLength(0)
        expect(harness.promptSessionIds).toEqual(['dsh-stored-1'])
        // Resumed id unchanged → still re-pinned: the write is an idempotent
        // metadata merge that self-heals rows whose earlier pin was lost.
        expect(session.onSessionFound).toHaveBeenCalledWith('dsh-stored-1')
        expect(session.client.flushMetadata).toHaveBeenCalled()
    })

    it('persists the native id when an explicit resume opens a fresh Berry Bot row', async () => {
        // `berry-bot dsh --resume <id>` without --existing-session-id starts from a
        // new row whose metadata has no dshSessionId; the launcher must pin
        // the id even though the resume returns exactly the requested one.
        harness.supportsResume = true
        const queue = createQueue()
        queue.push('continue', {})
        queue.close()
        const session = createSession(queue, 'dsh-explicit-1')
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.resumeCalls).toHaveLength(1)
        expect(harness.promptSessionIds).toEqual(['dsh-explicit-1'])
        expect(session.onSessionFound).toHaveBeenCalledWith('dsh-explicit-1')
        expect(session.client.flushMetadata).toHaveBeenCalled()
    })

    it('does not start a fresh conversation when the stored one cannot be restored: says why, and keeps the process up', async () => {
        harness.supportsResume = true
        harness.resumeError = new Error('session not found on disk')
        const queue = createQueue()
        queue.push('hello', {})
        queue.close()
        const session = createSession(queue, 'dsh-stale-1')
        const launcher = new DshRemoteLauncher(session as never, { waitBeforeTurnRetry: briefWait })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('DSH session could not be opened: session not found on disk')
            }))
            expect(harness.newSessionCalls).toHaveLength(0)
            // The pinned id is kept: recovery retries the same conversation.
            expect(session.sessionId).toBe('dsh-stale-1')
            expect(harness.prompts).toEqual([])
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('does not end the process when the session cannot be opened at all: says why, and opens it before the next message', async () => {
        // 2026-12-25: a session saved on a provider name from before a rename was refused on open ("does not
        // support reasoning effort"). The failure left the first establishment as an unhandled rejection, and the
        // process went down as "Session crashed" with nothing said to the hub — its queued prompts then waited
        // for a session nothing would open.
        harness.supportsResume = true
        harness.resumeError = new Error('provider "hapi-c12b178c" model "gpt-6.3-astra" does not support reasoning effort "max"')
        const queue = createQueue()
        const session = createSession(queue, 'dsh-stored-1')
        const launcher = new DshRemoteLauncher(session as never, { waitBeforeTurnRetry: briefWait })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('DSH session could not be opened: provider "hapi-c12b178c" model "gpt-6.3-astra" does not support reasoning effort "max"')
            }))
            // No fresh conversation in its place, the pinned id kept, and the half-opened backend let go of.
            expect(harness.newSessionCalls).toHaveLength(0)
            expect(session.sessionId).toBe('dsh-stored-1')
            expect(harness.backends[0]?.disconnect).toHaveBeenCalled()

            // The cause goes away (the session can be opened now): the next message goes out, from this same process.
            harness.resumeError = null
            queue.push('hello', {}, 'a')
            await vi.waitFor(() => expect(harness.promptsSent).toHaveLength(1))
            expect(harness.promptsSent[0]).toEqual([{ type: 'text', text: 'hello' }])
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('does not end the process when this DSH cannot restore a session at all: says why, and keeps the message', async () => {
        harness.supportsResume = false
        const queue = createQueue()
        const session = createSession(queue, 'dsh-existing-1')
        const launcher = new DshRemoteLauncher(session as never, { waitBeforeTurnRetry: briefWait })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('DSH session could not be opened: This DSH cannot restore the session id of this conversation')
            }))
            expect(harness.resumeCalls).toEqual([])
            expect(harness.loadCalls).toEqual([])
            expect(harness.newSessionCalls).toHaveLength(0)

            // Nothing reaches DSH, and the message is this process's to send when it can.
            queue.push('first', {}, 'a')
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('It stays queued and is sent again automatically')
            }))
            expect(harness.prompts).toEqual([])
            expect(queue.verifyLocalId('a')).toBe('held')
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('pins dshSessionId metadata for a fresh session before the main loop', async () => {
        const queue = createQueue()
        queue.push('first', {})
        queue.close()
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(session.onSessionFound).toHaveBeenCalledWith('dsh-session-1')
        expect(session.client.updateMetadata).toHaveBeenCalledWith(expect.any(Function))
        expect(session.client.flushMetadata).toHaveBeenCalled()
        expect(session.sessionId).toBe('dsh-session-1')
    })

    it('keeps the loop alive and the pinned id when a close-based abort cannot restore the session', async () => {
        // dsh advertises close/list/resume without cancel: abort falls back to
        // session/close, which ends the ACP session but leaves the process
        // alive. A session that cannot be restored is a continuity failure —
        // surface it, keep the id, and never silently start a blank
        // conversation for this Berry Bot row.
        harness.supportsCancel = false
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        // Abort while the first turn is still in flight (the real-world path).
        const killPromise = launcher.kill()
        expect(harness.backend?.cancelPrompt).toHaveBeenCalledWith('dsh-session-1')
        releaseFirstPrompt()
        await killPromise

        queue.push('second', {})
        queue.close()
        await done

        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.resumeCalls).toHaveLength(0)
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(session.sessionId).toBe('dsh-session-1')
        expect(sessionEventMessages(session)).toContain('DSH session restart failed: This DSH cannot restore the session id of this conversation')
    })

    it('resumes the aborted ACP session so the next message keeps its history', async () => {
        // dsh sessions are durable on disk: session/close ends the ACP session
        // but the transcript survives, and session/resume reloads it with every
        // prior turn (verified against dsh 0.2.x). The post-abort respawn must
        // resume the closed id instead of opening a blank session — otherwise
        // a pause mid-run silently forgets the whole conversation.
        harness.supportsCancel = false
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        const killPromise = launcher.kill()
        expect(harness.backend?.cancelPrompt).toHaveBeenCalledWith('dsh-session-1')
        releaseFirstPrompt()
        await killPromise

        queue.push('second', {})
        queue.close()
        await done

        // The closed session is resumed by id — no second session/new.
        expect(harness.resumeCalls).toEqual([{
            sessionId: 'dsh-session-1',
            cwd: '/tmp/dsh-test',
            mcpServers: [],
            resumeTimeoutMs: 120_000
        }])
        expect(harness.newSessionCalls).toHaveLength(1)
        // Both turns run on the SAME session: the conversation history carries
        // across the abort.
        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1'])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('keeps the id and reports failure when the post-abort resume fails', async () => {
        // The closed session may no longer be restorable (cleaned ~/.dsh,
        // version migration): that is a continuity failure of this Berry Bot row.
        // Keep the pinned id and say so; a hidden session/new would silently
        // forget the whole conversation.
        harness.supportsCancel = false
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        const killPromise = launcher.kill()
        releaseFirstPrompt()
        await killPromise

        // The on-disk session vanishes between the abort and the next message.
        harness.resumeError = new Error('session not found on disk')
        queue.push('second', {})
        queue.close()
        await done

        expect(harness.resumeCalls).toHaveLength(1)
        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(session.sessionId).toBe('dsh-session-1')
        expect(sessionEventMessages(session)).toContain('DSH session restart failed: session not found on disk')
    })

    it('re-applies the model and effort preferences when the aborted session is resumed', async () => {
        // The post-abort recovery resumes the closed session; the live model
        // and reasoning-effort preferences must be re-applied there so the
        // next batch does not silently run on the default while the hub
        // picker still shows the user's choice.
        harness.supportsCancel = false
        harness.supportsResume = true
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: '' }
        const queue = createQueue()
        // Turn 1 carries both preferences: the model switch and the effort
        // switch below record them as the session's live preferences.
        queue.push('first', { model: PRO, modelReasoningEffort: 'high' })
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        // Close-path abort ends the ACP session (dsh keeps the process alive);
        // the recovery resumes the same durable id.
        await launcher.kill()

        queue.push('second', {})
        queue.close()
        await done

        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1'])
        // Turn 1's two switches, then the resume re-apply of both — on the
        // SAME session id.
        expect(harness.setConfigOptionCalls.map((call) => call.value)).toEqual([PRO, 'high', PRO, 'high'])
        expect(harness.setConfigOptionCalls[2]).toEqual({
            sessionId: 'dsh-session-1',
            configId: 'model',
            value: PRO
        })
        expect(harness.setConfigOptionCalls[3]).toEqual({
            sessionId: 'dsh-session-1',
            configId: 'reasoning_effort',
            value: 'high'
        })
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('drops the dequeued message when an abort lands while the closed session is being resumed', async () => {
        // An abort inside the post-abort resume window targets the already
        // closed session id; the generation check must discard the dequeued
        // batch and re-enter the respawn branch for the next message.
        harness.supportsCancel = false
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        const killPromise = launcher.kill()
        releaseFirstPrompt()
        await killPromise

        // The next message enters the respawn branch; park session/resume.
        let releaseResume!: () => void
        harness.resumeBlocker = new Promise((resolve) => { releaseResume = resolve })
        queue.push('second', {})
        // The reconnect that 'second' triggers comes after the one-second pause before a prompt that was given back is
        // tried again; the wait's own one-second limit raced that pause on a slow runner (CI, v0.2.75).
        await vi.waitFor(() => expect(harness.resumeCalls).toHaveLength(1), { timeout: 5000 })

        // Abort inside the resume window, then let session/resume resolve.
        const secondKill = launcher.kill()
        await secondKill
        releaseResume()

        // The aborted 'second' must be dropped, not executed; 'third' resumes
        // the still-stored id cleanly.
        queue.push('third', {})
        queue.close()
        await done

        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1'])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'third' }]
        ])
    })

    it('does not respawn the session after a cancel-notification abort', async () => {
        harness.supportsCancel = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        const killPromise = launcher.kill()
        releaseFirstPrompt()
        await killPromise

        queue.push('second', {})
        queue.close()
        await done

        // session/cancel keeps the ACP session alive: same session for both turns.
        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.resumeCalls).toEqual([])
        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1'])
    })

    it('treats a terminal session-gone prompt rejection after a cancel as an implicit session end', async () => {
        // Custom dsh wrappers may CLOSE the ACP session on session/cancel
        // without exiting the process — invisible on the standard-cancel path
        // (no close event exists there). The next prompt's terminal
        // unknown/expired-session rejection is the only observable signal:
        // it must mark the session ended so the following message re-enters
        // the resume branch instead of failing on the dead session forever.
        harness.supportsCancel = true
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        // Standard cancel (notification, no session-close event); the
        // wrapper closes the session behind it while the cancelled prompt
        // itself still resolves normally.
        const killPromise = launcher.kill()
        releaseFirstPrompt()
        await killPromise

        // The next prompt lands on the closed session and is rejected.
        harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
        queue.push('second', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

        queue.push('third', {})
        queue.close()
        await done

        // 'second' failed with the implicit-end surfaced...
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH prompt failed (session closed by the earlier cancel; restarting it for the next message): Session not found: dsh-session-1'
        })
        // berry-bot restarts the session by itself here, so no "open a new session" advice follows that line
        expect(session.sendSessionEvent.mock.calls.map((call) => (call[0] as { message?: string }).message ?? ''))
            .not.toContain(dshTurnFailureHint('Session not found: dsh-session-1'))
        // ...and 'third' re-entered the resume branch: the stored id is
        // resumed and the turn runs on it.
        expect(harness.resumeCalls).toEqual([{
            sessionId: 'dsh-session-1',
            cwd: '/tmp/dsh-test',
            mcpServers: [],
            resumeTimeoutMs: 120_000
        }])
        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1', 'dsh-session-1'])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }],
            [{ type: 'text', text: 'third' }]
        ])
    })

    it('restores only the pinned native session after its explicit rejection without cancel', async () => {
        harness.supportsResume = true
        harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
        const queue = createQueue()
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        queue.push('failed', {}, 'a')
        queue.push('next', { imageAttachments: [] }, 'b')
        queue.close()
        const session = createSession(queue)
        await new DshRemoteLauncher(session as never).launch()

        expect(harness.resumeCalls).toEqual([expect.objectContaining({ sessionId: 'dsh-session-1' })])
        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1'])
        expect(harness.promptsSent).toEqual([[{ type: 'text', text: 'failed' }], [{ type: 'text', text: 'next' }]])
        expect(consumed.mock.calls).toEqual([[['a']], [['b']]])
        expect(session.onThinkingChange).toHaveBeenLastCalledWith(false)
        expect(session.sendSessionEvent).toHaveBeenLastCalledWith({ type: 'ready' })
    })

    it('does not retry an ambiguous write even if its error text reads as transient', async () => {
        const queue = createQueue()
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        queue.push('unknown', {}, 'a')
        queue.push('next', { imageAttachments: [] }, 'b')
        queue.close()
        const session = createSession(queue)
        harness.afterPromptWrite = async () => {
            harness.afterPromptWrite = null
            throw new Error('server_error: please retry')
        }
        await new DshRemoteLauncher(session as never, { turnRetries: 1, waitBeforeTurnRetry: async () => {} }).launch()
        expect(harness.promptsSent).toEqual([[{ type: 'text', text: 'unknown' }], [{ type: 'text', text: 'next' }]])
        expect(queue.cancelByLocalId('a')).toBe('indeterminate')
        expect(consumed.mock.calls).toEqual([[['b']]])
    })

    it('keeps an undeliverable batch for itself, to send it once DSH can run it, instead of asking the user to press Send now', async () => {
        harness.supportsResume = true
        const profileDir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-forget-'))
        profileDirs.push(profileDir)
        process.env.BERRY_DSH_PROFILE_DIR = profileDir
        const queue = createQueue()
        const session = createSession(queue, 'dsh-stored-1')
        const launcher = new DshRemoteLauncher(session as never, { waitBeforeTurnRetry: briefWait })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.backend?.initialize).toHaveBeenCalled())
            await new Promise((resolve) => { setTimeout(resolve, 10) })
            // 永久错误（会话恢复不了）：不假装成功，也不让人去点按钮 —— 这条消息仍是本进程的，留在本机队列里，
            // DSH 能跑了就自动发送（2026-12-20），只是按间隔重试，而不是交回 hub 让它立刻重放（2026-12-24）。
            harness.resumeError = new Error('Unsupported session log version')
            writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
            queue.push('cannot run here', {}, 'a')
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('It stays queued and is sent again automatically')
            }))
            expect(harness.prompts).toEqual([])
            expect(queue.verifyLocalId('a')).toBe('held')
            expect(session.forgetIncomingMessages).not.toHaveBeenCalled()
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('requeues a refused reservation after the hub re-confirms queued, then sends it once', async () => {
        const queue = createQueue()
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        queue.push('held', {}, 'a')
        const session = createSession(queue)
        let reserveAttempts = 0
        session.client.reserveDshPromptDelivery = vi.fn(async () => {
            reserveAttempts += 1
            return reserveAttempts > 1
        })
        const waits: number[] = []
        const launcher = new DshRemoteLauncher(session as never, {
            waitBeforeTurnRetry: async (ms: number) => { waits.push(ms) }
        })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.promptsSent).toEqual([[{ type: 'text', text: 'held' }]]))
            expect(reserveAttempts).toBe(2)
            expect(waits).toEqual([1_000])
            // Evidence was requested on this connection before the requeue.
            expect(session.client.restoreSteerDelivery).toHaveBeenCalledWith(['a'])
            expect(consumed).toHaveBeenCalledExactlyOnceWith(['a'])
            expect(queue.cancelByLocalId('a')).toBe('consumed')
            expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('trying again in 1s (1/3)')
            })
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('marks a refused reservation indeterminate once the retry budget is spent', async () => {
        const queue = createQueue()
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        queue.push('held', {}, 'a')
        queue.push('later', { imageAttachments: [] }, 'b')
        const session = createSession(queue)
        session.client.reserveDshPromptDelivery = vi.fn(async (ids: string[]) => !ids.includes('a'))
        const waits: number[] = []
        const launcher = new DshRemoteLauncher(session as never, {
            waitBeforeTurnRetry: async (ms: number) => { waits.push(ms) }
        })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.promptsSent).toEqual([[{ type: 'text', text: 'later' }]]))
            // One original attempt plus the three budgeted retries.
            expect(session.client.reserveDshPromptDelivery.mock.calls.filter(call => (call[0] as string[]).includes('a'))).toHaveLength(4)
            expect(waits).toEqual([1_000, 4_000, 15_000])
            expect(consumed).toHaveBeenCalledExactlyOnceWith(['b'])
            // Not dropped un-ACKed: the row is explicitly cancellable/retryable.
            expect(session.client.emitSteerIndeterminate).toHaveBeenCalledWith(['a'])
            expect(queue.cancelByLocalId('a')).toBe('indeterminate')
            expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: 'DSH prompt failed: Could not confirm the queued message is reserved for DSH; not sending'
            })
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('does not retry a refused reservation the hub refused to put back in the queue', async () => {
        const queue = createQueue()
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        queue.push('held', {}, 'a')
        queue.push('later', { imageAttachments: [] }, 'b')
        const session = createSession(queue)
        session.client.reserveDshPromptDelivery = vi.fn(async (ids: string[]) => !ids.includes('a'))
        // The hub answered, and its answer was no: the rows are not this batch's to take again.
        session.client.restoreSteerDelivery = vi.fn(async () => 'denied')
        const waits: number[] = []
        const launcher = new DshRemoteLauncher(session as never, {
            waitBeforeTurnRetry: async (ms: number) => { waits.push(ms) }
        })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.promptsSent).toEqual([[{ type: 'text', text: 'later' }]]))
            expect(session.client.reserveDshPromptDelivery.mock.calls.filter(call => (call[0] as string[]).includes('a'))).toHaveLength(1)
            expect(waits).toEqual([])
            expect(session.client.emitSteerIndeterminate).toHaveBeenCalledTimes(1)
            expect(session.client.emitSteerIndeterminate).toHaveBeenCalledWith(['a'])
            expect(queue.cancelByLocalId('a')).toBe('indeterminate')
            expect(consumed).toHaveBeenCalledExactlyOnceWith(['b'])
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('hands a row back to an unreachable hub without marking it, so the replay can deliver it', async () => {
        // 2026-12-22: the line dropped between the batch leaving the queue and the reservation. Nothing had reached
        // the agent and nothing had reached the hub, yet the batch was kept as "outcome unknown" — which made every
        // later replay of it a duplicate to refuse, while the hub, still holding the row as plain `queued`, kept
        // replaying it. The two waited on each other for 3h27m.
        const queue = createQueue()
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        queue.push('dropped on the line', {}, 'a')
        queue.push('later', { imageAttachments: [] }, 'b')
        const session = createSession(queue)
        session.client.reserveDshPromptDelivery = vi.fn(async (ids: string[]) => !ids.includes('a'))
        session.client.restoreSteerDelivery = vi.fn(async (ids: string[]) => (ids.includes('a') ? 'unknown' : 'confirmed') as 'unknown' | 'confirmed')
        // Wired as AgentSessionBase wires it: a batch the queue drops without an ACK lets go of its dedup entries.
        queue.onQueueResetWithDropped = (ids) => session.forgetIncomingMessages(ids)
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.promptsSent).toEqual([[{ type: 'text', text: 'later' }]]))
            // The restore was asked for (the hub may hold the row as dispatched) and, unanswered, is the client's to
            // keep asking — not a fact about the hub's rows.
            expect(session.client.restoreSteerDelivery).toHaveBeenCalledWith(['a'])
            // No "outcome unknown" to keep: the row is not marked, nothing is asserted about it, and its dedup entry
            // is let go, so the hub's next replay of it is a delivery.
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(queue.cancelByLocalId('a')).toBe(false)
            expect(session.forgetIncomingMessages).toHaveBeenCalledWith(['a'])
            expect(consumed).toHaveBeenCalledExactlyOnceWith(['b'])
            expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('could not reach the hub to reserve the queued message')
            })
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('writes the prompt down before it goes out, and does not send what could not be written down', async () => {
        // The record written before the send is what tells the process that comes after a crash "this never left for
        // the agent" from "it may have". A prompt sent without it is one no later process could account for — so a
        // record that cannot be made stops the send, and the prompt waits at the head of the launcher's own queue.
        const queue = createQueue()
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        queue.push('cannot be written down', {}, 'a')
        queue.push('later', { imageAttachments: [] }, 'b')
        const session = createSession(queue)
        queue.onQueueResetWithDropped = (ids) => session.forgetIncomingMessages(ids)
        // How many prompts had gone out when each record was asked for: the record must come before its own send.
        const sentWhenNoted: number[] = []
        let writable = false
        session.client.notePromptWritten = vi.fn((ids: readonly string[], _text?: string) => {
            sentWhenNoted.push(harness.promptsSent.length)
            return writable || !ids.includes('a')
        })
        const launcher = new DshRemoteLauncher(session as never, { waitBeforeTurnRetry: briefWait })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('could not be written down before sending')
            }))
            // Not sent — tried, and refused before the wire each time — and not kept as "outcome unknown": there is
            // nothing unknown about it.
            expect(harness.promptsSent).toEqual([])
            expect(harness.prompts.length).toBeGreaterThan(0)
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(session.client.restoreSteerDelivery).toHaveBeenCalledWith(['a'])
            expect(consumed).not.toHaveBeenCalled()
            // The hub put its row back for this batch, and this batch keeps it: nothing goes past a prompt waiting
            // here, and no one has to send it by hand.
            expect(queue.verifyLocalId('a')).toBe('held')
            expect(queue.verifyLocalId('b')).toBe('held')
            expect(session.forgetIncomingMessages).not.toHaveBeenCalled()
            const attemptsWhileUnwritable = sentWhenNoted.length
            expect(attemptsWhileUnwritable).toBeGreaterThan(0)

            writable = true
            await vi.waitFor(() => expect(consumed.mock.calls.map(([ids]) => ids)).toEqual([['a'], ['b']]))
            expect(harness.promptsSent).toEqual([
                [{ type: 'text', text: 'cannot be written down' }],
                [{ type: 'text', text: 'later' }]
            ])
            // With the text that goes out, as the session log holds it (not the content-block wrapper).
            expect(session.client.notePromptWritten).toHaveBeenCalledWith(['a'], 'cannot be written down', undefined, undefined, undefined)
            expect(session.client.notePromptWritten).toHaveBeenCalledWith(['b'], 'later', undefined, undefined, undefined)
            expect(sentWhenNoted.slice(0, attemptsWhileUnwritable + 1)).toEqual(sentWhenNoted.slice(0, attemptsWhileUnwritable + 1).map(() => 0))
            expect(sentWhenNoted.at(-1)).toBe(1)
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('tells the transcript once that a prompt is held up unwritten, and sends it as soon as a record can be made', async () => {
        // While the cause lasts the launcher tries again on its own schedule and every attempt fails the same way; the
        // person who has to clear a full disk is told once a minute, not once per attempt. Nothing is asked of them.
        const queue = createQueue()
        const session = createSession(queue)
        let writable = false
        session.client.notePromptWritten = vi.fn(() => writable)
        const waits: number[] = []
        const launcher = new DshRemoteLauncher(session as never, {
            waitBeforeTurnRetry: async (ms) => { waits.push(ms); await briefWait() }
        })
        const done = launcher.launch()
        try {
            queue.push('held up', {}, 'a')
            await vi.waitFor(() => expect(waits.length).toBeGreaterThanOrEqual(3))
            // A second, then two, then four: not as fast as the disk can refuse.
            expect(waits.slice(0, 3)).toEqual([1_000, 2_000, 4_000])
            expect(harness.promptsSent).toEqual([])
            const notices = session.sendSessionEvent.mock.calls.filter(call => call[0]?.type === 'message'
                && String(call[0].message).includes('could not be written down before sending'))
            expect(notices).toHaveLength(1)
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(session.forgetIncomingMessages).not.toHaveBeenCalled()

            // The disk has room again: the next attempt sends it — once.
            writable = true
            await vi.waitFor(() => expect(harness.promptsSent).toEqual([[{ type: 'text', text: 'held up' }]]))
            await briefWait()
            await briefWait()
            expect(harness.promptsSent).toHaveLength(1)
            expect(queue.cancelByLocalId('a')).toBe('consumed')
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('says when DSH has taken a prompt and then sent nothing for minutes, instead of a turn that only spins', async () => {
        // 2026-12-24: a turn left open for hours on a tool call that never came back. The prompt had been taken and
        // the process was answering the hub's heartbeats; what the person lacked was the one thing the system knew and
        // had not said — that nothing was happening. The backend measures the silence and says it here, minutes apart.
        const queue = createQueue()
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never, {
            waitBeforeTurnRetry: async () => { await briefWait() }
        })
        const done = launcher.launch()
        try {
            let release!: () => void
            harness.afterSent = () => new Promise<void>((resolve) => { release = resolve })
            queue.push('keep going', {}, 'a')
            await vi.waitFor(() => expect(harness.promptsSent).toEqual([[{ type: 'text', text: 'keep going' }]]))
            const notices = () => session.sendSessionEvent.mock.calls.filter(call => call[0]?.type === 'message'
                && String(call[0].message).includes('has sent nothing for'))

            harness.stallHook!(3 * 60_000)
            harness.stallHook!(3 * 60_000 + 15_000)
            await briefWait()
            // Said once: the pacing keeps two prompts of one launcher from saying it in the same minute.
            expect(notices()).toHaveLength(1)
            expect(String(notices()[0]![0].message)).toContain('DSH has sent nothing for 3 minutes and the turn is still open')

            // The turn is still the person's to end: the notice settled nothing — the prompt was not held nor reported
            // as failed, and it was not sent again.
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(harness.promptsSent).toHaveLength(1)

            release()
            harness.afterSent = null
            await vi.waitFor(() => expect(queue.cancelByLocalId('a')).toBe('consumed'))
            expect(harness.promptsSent).toHaveLength(1)
        } finally {
            harness.afterSent = null
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('keeps the ordinary failure surface for a different native session id', async () => {
        harness.supportsCancel = true
        harness.supportsResume = true
        harness.promptErrorQueue = [new Error('Session not found: other-session')]
        // Distinct modes keep the two messages as separate queue batches (an
        // empty image list is inert here — it only changes the mode hash).
        const session = createSessionWithBatches([
            ['first', {}],
            ['second', { imageAttachments: [] }]
        ])
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH prompt failed: Session not found: other-session'
        })
        expect(harness.resumeCalls).toEqual([])
        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1'])
    })

    it('respawns the session after a permission abort cancels through the backend directly', async () => {
        // A permission denied with decision 'abort' cancels through
        // AcpPermissionHandler → backend.cancelPrompt, bypassing handleAbort.
        // The backend's close-path event must still mark the session ended so
        // the next message respawns instead of targeting the closed session.
        harness.supportsCancel = false
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        // The permission handler's abort path: direct backend cancellation.
        await (harness.backend?.cancelPrompt as unknown as (sessionId: string) => Promise<void>)('dsh-session-1')

        releaseFirstPrompt()
        queue.push('second', {})
        queue.close()
        await done

        expect(harness.resumeCalls).toHaveLength(0)
        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.promptSessionIds).toEqual(['dsh-session-1'])
        expect(sessionEventMessages(session)).toContain('DSH session restart failed: This DSH cannot restore the session id of this conversation')
    })

    it('discards a follow-up queued before the stop when the prompt finishes before the close', async () => {
        // The in-flight prompt can complete while the session/close response
        // is still on the wire; handleAbort clears the queue synchronously at
        // the top, so a message queued before the stop is dropped before the
        // loop can dequeue it — it must never run on the respawned session.
        harness.supportsCancel = false
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        let releaseClose!: () => void
        harness.cancelBlocker = new Promise((resolve) => { releaseClose = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        // A second message is queued before the abort starts.
        queue.push('second', {})

        // Abort: the close request parks on cancelBlocker.
        const killPromise = launcher.kill()
        await vi.waitFor(() => expect(harness.backend?.cancelPrompt).toHaveBeenCalled())

        // The first turn completes while the close response is still pending.
        releaseFirstPrompt()
        await vi.waitFor(() => expect(harness.promptSessionIds).toHaveLength(1))
        releaseClose()
        await killPromise

        queue.close()
        await done

        // 'second' was queued before the stop, so the synchronous queue.reset()
        // in handleAbort discarded it: no respawn (it is lazy, on next message)
        // and no second prompt.
        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.promptSessionIds).toEqual(['dsh-session-1'])
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('defers a queued message when a permission-abort close is still pending', async () => {
        // A permission denied with decision 'abort' cancels through
        // AcpPermissionHandler → backend.cancelPrompt and hands the pending
        // close to the launcher synchronously. The loop must park on it even
        // though handleAbort never ran, so the follow-up never targets the
        // closing session. The closed session cannot be restored on this
        // mock (no resume/load), so the follow-up surfaces that failure
        // instead of silently continuing on a blank conversation.
        harness.supportsCancel = false
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        let releaseClose!: () => void
        harness.cancelBlocker = new Promise((resolve) => { releaseClose = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        queue.push('second', {})

        // The permission handler's abort path: start the close (parks on
        // cancelBlocker) and hand the pending promise to the launcher before
        // awaiting it — exactly what the real handler does.
        const cancellation = (harness.backend?.cancelPrompt as unknown as (sessionId: string) => Promise<void>)('dsh-session-1')
        harness.permissionAbortClose?.(cancellation)

        // The prompt completes while the close response is still on the wire.
        releaseFirstPrompt()
        await new Promise((resolve) => setTimeout(resolve, 20))
        // The queued follow-up must NOT have been sent to the closing session.
        expect(harness.promptSessionIds).toEqual(['dsh-session-1'])

        releaseClose()
        await cancellation
        queue.close()
        await done

        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.promptSessionIds).toEqual(['dsh-session-1'])
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(sessionEventMessages(session)).toContain('DSH session restart failed: This DSH cannot restore the session id of this conversation')
    })

    it('keeps the launcher alive after the Abort RPC reports a failed DSH close', async () => {
        harness.supportsCancel = false
        const failure = new Error('DSH refused to close the session')
        let rejectClose!: (error: Error) => void
        const closeBlocker = new Promise<void>((_, reject) => { rejectClose = reject })
        harness.cancelBlocker = closeBlocker
        void closeBlocker.catch(() => {})

        const queue = createQueue()
        const onBatchConsumed = vi.fn()
        queue.onBatchConsumed = onBatchConsumed
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()
        const cleanup = done.catch(() => {})
        try {
            await vi.waitFor(() => {
                expect(session.client.rpcHandlerManager.registerHandler).toHaveBeenCalledWith(RPC_METHODS.Abort, expect.any(Function))
            })
            const abort = session.client.rpcHandlerManager.registerHandler.mock.calls.find(c => c[0] === RPC_METHODS.Abort)![1] as () => Promise<void>
            const failed = expect(abort()).rejects.toBe(failure)
            await vi.waitFor(() => expect(harness.backend?.cancelPrompt).toHaveBeenCalledWith('dsh-session-1'))

            queue.push('after failed stop', {}, 'next-turn')
            expect(onBatchConsumed).not.toHaveBeenCalled()
            rejectClose(failure)
            await failed
            await Promise.race([
                done.then(() => { throw new Error('DSH exited before dispatching the queued turn') }),
                vi.waitFor(() => expect(onBatchConsumed).toHaveBeenCalledExactlyOnceWith(['next-turn']))
            ])
            expect(harness.promptsSent).toEqual([[{ type: 'text', text: 'after failed stop' }]])
            expect(harness.promptSessionIds).toEqual(['dsh-session-1'])
            expect(sessionEventMessages(session)).not.toContain('Session aborted')
            queue.close()
            await done
        } finally {
            rejectClose(failure)
            queue.close()
            await cleanup
        }
    })

    it('keeps the launcher alive after a permission-abort close rejects', async () => {
        harness.supportsCancel = false
        const failure = new Error('DSH refused to close the session')
        let rejectClose!: (error: Error) => void
        const closeBlocker = new Promise<void>((_, reject) => { rejectClose = reject })
        harness.cancelBlocker = closeBlocker
        void closeBlocker.catch(() => {})
        let releaseFirst!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirst = resolve })

        const queue = createQueue()
        const onBatchConsumed = vi.fn()
        queue.onBatchConsumed = onBatchConsumed
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()
        const cleanup = done.catch(() => {})
        try {
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            const cancellation = (harness.backend!.cancelPrompt as unknown as (sessionId: string) => Promise<void>)('dsh-session-1')
            const failed = expect(cancellation).rejects.toBe(failure)
            harness.permissionAbortClose!(cancellation)
            queue.push('follow-up', {}, 'next-turn')
            releaseFirst()

            // The loop collected the follow-up but has not sent or ACKed it.
            await vi.waitFor(() => expect(queue.size()).toBe(0))
            expect(harness.promptsSent).toEqual([[{ type: 'text', text: 'first' }]])
            expect(onBatchConsumed).not.toHaveBeenCalled()
            rejectClose(failure)
            await failed
            await Promise.race([
                done.then(() => { throw new Error('DSH exited before dispatching the queued turn') }),
                vi.waitFor(() => expect(onBatchConsumed).toHaveBeenCalledExactlyOnceWith(['next-turn']))
            ])
            expect(harness.promptsSent).toEqual([
                [{ type: 'text', text: 'first' }],
                [{ type: 'text', text: 'follow-up' }]
            ])
            expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1'])
            queue.close()
            await done
        } finally {
            releaseFirst()
            rejectClose(failure)
            queue.close()
            await cleanup
        }
    })

    it('drops the dequeued message when an abort lands while the session is being recreated', async () => {
        // During the respawn's session restore, session.sessionId still names
        // the closed session; an abort in that window must discard the
        // already-dequeued batch instead of running it after the stop.
        harness.supportsCancel = false
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        // Abort while the first turn is still in flight (the real-world path).
        const killPromise = launcher.kill()
        releaseFirstPrompt()
        await killPromise

        // The next message enters the respawn branch; park session/resume.
        let releaseNewSession!: () => void
        harness.resumeBlocker = new Promise((resolve) => { releaseNewSession = resolve })
        queue.push('second', {})
        // The reconnect that 'second' triggers comes after the one-second pause before a prompt that was given back is
        // tried again; the wait's own one-second limit raced that pause on a slow runner (CI, v0.2.75).
        await vi.waitFor(() => expect(harness.resumeCalls).toHaveLength(1), { timeout: 5000 })

        // Abort inside the recreation window, then let session/resume resolve.
        const secondKill = launcher.kill()
        await secondKill
        releaseNewSession()

        // The aborted 'second' must be dropped, not executed.
        queue.push('third', {})
        queue.close()
        await done

        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1'])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'third' }]
        ])
    })

    it('discovers the current model from the model config option', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const onConfigDiscovered = vi.fn()
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never, { onConfigDiscovered })

        await launcher.launch()

        // No override → no set_config_option call, only discovery.
        expect(harness.setConfigOptionCalls).toEqual([])
        expect(onConfigDiscovered).toHaveBeenCalledWith(FLASH)
    })

    it('applies a spawn model override through session/set_config_option', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const onConfigDiscovered = vi.fn()
        const session = createSessionWithMode({ model: PRO })
        const launcher = new DshRemoteLauncher(session as never, { model: PRO, onConfigDiscovered })

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toEqual([{
            sessionId: 'dsh-session-1',
            configId: 'model',
            value: PRO
        }])
        expect(onConfigDiscovered).toHaveBeenCalledWith(PRO)
    })

    it('switches the model per-turn when the queued mode requests a different one', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const session = createSessionWithMode({ model: PRO })
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toEqual([{
            sessionId: 'dsh-session-1',
            configId: 'model',
            value: PRO
        }])
        // The prompt still ran after the switch.
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('applies reasoning effort through the thought_level config option, mapping Default to empty string where offered', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        // A model that declares no default effort offers "" as a real level.
        harness.thoughtLevelOption = {
            id: 'reasoning_effort',
            category: 'thought_level',
            currentValue: '',
            options: [{ value: '', name: 'Provider default' }, { value: 'high', name: 'High' }]
        }
        const session = createSessionWithBatches([
            ['first', { modelReasoningEffort: 'high' }],
            ['second', { modelReasoningEffort: null }]
        ])
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        const effortCalls = harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')
        expect(effortCalls).toEqual([
            { sessionId: 'dsh-session-1', configId: 'reasoning_effort', value: 'high' },
            // null ("Default" in the picker) maps to DSH's '' = Provider default.
            { sessionId: 'dsh-session-1', configId: 'reasoning_effort', value: '' }
        ])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('clamps a requested effort the model does not offer to its highest level instead of failing every turn', async () => {
        // 用户反馈：默认最高档 `max` 被 `shadow/deepseek-v4-flash-aipm` 拒绝
        // （Invalid params: unknown reasoning effort …: max），每一轮都报一次错。
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = {
            id: 'reasoning_effort',
            category: 'thought_level',
            currentValue: 'medium',
            options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' }
            ]
        }
        const session = createSessionWithBatches([
            ['first', { modelReasoningEffort: 'max' }],
            ['second', { modelReasoningEffort: 'max', imageAttachments: [] }]
        ])
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        const effortCalls = harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')
        // 收敛到模型真支持的档位；第二次请求值没变，不再重复发一遍。
        expect(effortCalls).toEqual([{ sessionId: 'dsh-session-1', configId: 'reasoning_effort', value: 'high' }])
        expect(sessionEventMessages(session).some((message) => message.includes('Failed to switch DSH reasoning effort'))).toBe(false)
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('retries once with a level the provider accepts when it rejects the requested one, and tells the host', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        // The option table still lists `max`, but the provider refuses it — the wording the user reported.
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: STOCK_EFFORTS }
        harness.setConfigOptionErrorQueue = [
            new Error('Invalid params: unknown reasoning effort for shadow/deepseek-v4-flash-aipm: max')
        ]
        const onEffortDiscovered = vi.fn()
        const session = createSessionWithBatches([['first', { modelReasoningEffort: 'max' }]])
        const launcher = new DshRemoteLauncher(session as never, { onEffortDiscovered })

        await launcher.launch()

        const effortCalls = harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')
        expect(effortCalls.map((call) => call.value)).toEqual(['max', 'high'])
        expect(onEffortDiscovered).toHaveBeenCalledWith('high')
        expect(sessionEventMessages(session).some((message) => message.includes('Failed to switch DSH reasoning effort'))).toBe(false)
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('skips reasoning effort with a status note when the model exposes no thought_level option', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = null
        const session = createSessionWithBatches([['first', { modelReasoningEffort: 'high' }]])
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')).toEqual([])
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('keeps the previous effort and rolls back the host tracking when a per-turn switch fails', async () => {
        // Same contract as the model switch: a failed set_config_option must
        // not leave the hub picker showing the failed value, and later turns
        // must stop re-requesting it — the rollback reports the live value.
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: '' }
        const onEffortRollback = vi.fn()
        const queue = createQueue()
        queue.push('first', { modelReasoningEffort: 'high' })
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never, { onEffortRollback })

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        // The second pick fails: the model rejects the effort value.
        harness.configOptionError = new Error('invalid effort value')
        queue.push('second', { modelReasoningEffort: 'max' })
        queue.close()
        await done

        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Failed to switch DSH reasoning effort: invalid effort value'
        })
        // The host is told the LIVE preference ('high' — the last applied
        // value), not the failed 'max'.
        expect(onEffortRollback).toHaveBeenCalledWith('high')
        // Both turns still ran.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('adopts the level the agent runs with when no effort was requested', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: STOCK_EFFORTS }
        const onEffortDiscovered = vi.fn()
        const session = createSessionWithBatches([['first', {}]])
        const launcher = new DshRemoteLauncher(session as never, { onEffortDiscovered })

        await launcher.launch()

        // dsh always runs on SOME level and offers no "Default": the host is
        // told which one it is, and nothing is switched.
        expect(onEffortDiscovered).toHaveBeenCalledWith('high')
        expect(harness.setConfigOptionCalls).toEqual([])
        expect(harness.prompts).toHaveLength(1)
    })

    it('re-asserts the tracked effort after a model switch reset it', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: STOCK_EFFORTS }
        const session = createSessionWithBatches([
            ['first', { modelReasoningEffort: 'max' }],
            // dsh records the new route bare, which drops the session back to
            // the new model's default even though the preference is unchanged.
            ['second', { model: PRO, modelReasoningEffort: 'max' }],
            ['third', { modelReasoningEffort: 'max' }]
        ])
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.setConfigOptionCalls.map((call) => `${call.configId}=${call.value}`)).toEqual([
            'reasoning_effort=max',
            `model=${PRO}`,
            // re-sent after the switch, then deduped again on the plain turn
            'reasoning_effort=max'
        ])
        expect(harness.prompts).toHaveLength(3)
    })

    it('never sends a Default the model does not offer, and reports the live level instead', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: STOCK_EFFORTS }
        const onEffortRollback = vi.fn()
        const session = createSessionWithBatches([
            ['first', { modelReasoningEffort: null }],
            ['second', {}]
        ])
        const launcher = new DshRemoteLauncher(session as never, { onEffortRollback })

        await launcher.launch()

        // "" would be rejected by dsh: it never reaches the wire, no failure
        // note is raised, and the host is corrected to what really runs.
        expect(harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')).toEqual([])
        expect(onEffortRollback).toHaveBeenCalledWith('high')
        const notes = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
            .map((call) => String((call[0] as { message?: string } | undefined)?.message ?? ''))
        expect(notes.some((note) => note.includes('Failed to switch DSH reasoning effort'))).toBe(false)
        expect(harness.prompts).toHaveLength(2)
    })

    it('answers ListDshModels with the live effort option of the current model', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'max', options: STOCK_EFFORTS }
        harness.modelsMetadata = {
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH
        }
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        const registered = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
            .find((call) => call[0] === 'listDshModels')
        const answer = await (registered![1] as () => Promise<Record<string, unknown>>)()
        expect(answer.effortOptions).toEqual(STOCK_EFFORTS)
        expect(answer.currentEffortId).toBe('max')
    })

    it('rolls the effort tracking back to unset when no thought_level option exists', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = null
        const onEffortRollback = vi.fn()
        const session = createSessionWithBatches([['first', { modelReasoningEffort: 'high' }]])
        const launcher = new DshRemoteLauncher(session as never, { onEffortRollback })

        await launcher.launch()

        // Nothing was ever applied: the host drops the preference entirely so
        // subsequent turns stop carrying the effort field (and the repeated
        // "no thought levels" note stops).
        expect(onEffortRollback).toHaveBeenCalledWith(undefined)
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('drops the effort preference when the respawn re-apply fails', async () => {
        // The preference was proven on the dead session, but the replacement
        // rejects it (e.g. a model switch): the re-apply drops the
        // preference instead of failing the establishment or retrying the
        // stale value on every later respawn, and tells the host.
        harness.supportsResume = true
        harness.modelOption = null
        harness.modelsMetadata = null
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: '' }
        // First apply succeeds, the respawn's re-apply fails.
        harness.setConfigOptionErrorQueue = [null, new Error('unknown effort value')]
        harness.promptErrorQueue = [deadTransportError()]
        const onEffortRollback = vi.fn()
        const session = createSessionWithBatches([['hello', { modelReasoningEffort: 'high' }]], 'dsh-existing-1')
        const launcher = new DshRemoteLauncher(session as never, { onEffortRollback })

        await launcher.launch()

        const effortCalls = harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')
        expect(effortCalls.map((call) => call.value)).toEqual(['high', 'high'])
        // The failed re-apply surfaced once and dropped the preference.
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Failed to switch DSH reasoning effort: unknown effort value'
        })
        expect(onEffortRollback).toHaveBeenCalledWith(undefined)
        // The respawn still delivered the retried batch.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'hello' }],
            [{ type: 'text', text: 'hello' }]
        ])
    })

    it('resets to the server default when Default is requested after a spawn-time override', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const onConfigDiscovered = vi.fn()
        // Production sequence: spawn with an override, user later picks
        // "Default" in the picker, next message carries model: null.
        const session = createSessionWithBatches([['first', { model: null }]])
        const launcher = new DshRemoteLauncher(session as never, { model: PRO, onConfigDiscovered })

        await launcher.launch()

        expect(harness.setConfigOptionCalls.map((call) => call.value)).toEqual([PRO, FLASH])
        expect(onConfigDiscovered).toHaveBeenCalledWith(PRO)
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('resets to the server default when Default is requested after a per-turn switch', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const session = createSessionWithBatches([
            ['first', { model: PRO }],
            ['second', { model: null }]
        ])
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.setConfigOptionCalls.map((call) => call.value)).toEqual([PRO, FLASH])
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
            ['first', { model: PRO }],
            ['second', { model: null }]
        ])
        const launcher = new DshRemoteLauncher(session as never, { onModelRollback })

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toEqual([])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Cannot reset the DSH model: the agent did not report a default model.'
        })
        // Both prompts still ran.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('keeps the previous model and rolls back when a per-turn switch fails', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.configOptionError = new Error('unknown model option')
        const onModelRollback = vi.fn()
        const session = createSessionWithMode({ model: PRO })
        const launcher = new DshRemoteLauncher(session as never, { onModelRollback })

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toHaveLength(1)
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Failed to switch DSH model: unknown model option'
        })
        expect(onModelRollback).toHaveBeenCalledWith(FLASH)
        // The prompt still ran with the unchanged model.
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('does not treat an ordinary turn without model metadata as a reset request', async () => {
        // No model option and no metadata: the server never reported a model,
        // so a preference-less turn (mode {}) must run as an ordinary prompt
        // without emitting the reset-failure event.
        harness.modelOption = null
        harness.modelsMetadata = null
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
        const resetFailures = events.filter((call) =>
            String((call[0] as { message?: string } | undefined)?.message ?? '').includes('Cannot reset'))
        expect(resetFailures).toEqual([])
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('answers ListDshModels once a delayed session/new completes', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.modelsMetadata = {
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH
        }
        // Park session/new: the picker's catalog query arrives while the ACP
        // session is still being created.
        let releaseNewSession!: () => void
        harness.newSessionBlocker = new Promise((resolve) => { releaseNewSession = resolve })
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        const registered = await vi.waitFor(() => {
            const call = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
                .find((c) => c[0] === 'listDshModels')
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
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH,
            // No thought_level option in this harness: an EMPTY effort list is
            // the positive "this model has no levels to pick" answer.
            effortOptions: [],
            currentEffortId: null
        })
    })

    it('serves ListDshModels with the live current model', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.modelsMetadata = {
            availableModels: [
                { modelId: FLASH, name: 'DeepSeek-V41-Flash' },
                { modelId: PRO, name: 'DeepSeek-V4-Pro' }
            ],
            currentModelId: FLASH
        }
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        const registered = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
            .find((call) => call[0] === 'listDshModels')
        expect(registered).toBeTruthy()
        const handler = registered![1] as () => Promise<unknown>
        await expect(handler()).resolves.toEqual({
            success: true,
            availableModels: [
                { modelId: FLASH, name: 'DeepSeek-V41-Flash' },
                { modelId: PRO, name: 'DeepSeek-V4-Pro' }
            ],
            currentModelId: FLASH,
            // No thought_level option in this harness: an EMPTY effort list is
            // the positive "this model has no levels to pick" answer.
            effortOptions: [],
            currentEffortId: null
        })
    })

    it('parks a ListDshModels query that arrives during the MCP bridge build, then answers it', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.modelsMetadata = {
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH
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
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        const registered = await vi.waitFor(() => {
            const call = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
                .find((c) => c[0] === 'listDshModels')
            expect(call).toBeTruthy()
            return call!
        })

        // While the bridge build is pending the query must PARK on the
        // seeded placeholder readiness — the pre-fix launcher answered a
        // terminal 'DSH session is not available' error in this window.
        const pending = (registered[1] as () => Promise<unknown>)()
        await expect(settlesQuickly(pending)).resolves.toBe(false)
        releaseBridge()
        await done

        // The first establishment adopts the placeholder and settles it: the
        // parked query now answers with the discovered catalog.
        await expect(pending).resolves.toEqual({
            success: true,
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH,
            // No thought_level option in this harness: an EMPTY effort list is
            // the positive "this model has no levels to pick" answer.
            effortOptions: [],
            currentEffortId: null
        })
    })

    it('parks a ListDshModels query that arrives during respawn teardown, then answers from the replacement', async () => {
        harness.promptErrorQueue = [deadTransportError()]
        harness.supportsResume = true
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.modelsMetadata = {
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH
        }
        // The first prompt dies with the transport marker; the dead backend's
        // disconnect parks, so the respawn is mid-teardown (readiness already
        // swapped, replacement not yet established) when the query arrives.
        let releaseDisconnect!: () => void
        harness.disconnectBlocker = new Promise<void>((resolve) => { releaseDisconnect = resolve })
        const session = createSessionWithBatches([['hello', {}]], 'dsh-existing-1')
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        const registered = await vi.waitFor(() => {
            const call = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
                .find((c) => c[0] === 'listDshModels')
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
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH,
            // No thought_level option in this harness: an EMPTY effort list is
            // the positive "this model has no levels to pick" answer.
            effortOptions: [],
            currentEffortId: null
        })
        // The answer was served from the REPLACEMENT backend's metadata,
        // never from the corpse.
        expect(harness.backends[1].getSessionModelsMetadata).toHaveBeenCalledWith('dsh-existing-1')
        expect(harness.backends[0].getSessionModelsMetadata).not.toHaveBeenCalled()
    })

    it('drops the dequeued message when a user stop lands while it waits for a pending close', async () => {
        // A permission-abort close can still be on the wire when the loop
        // dequeues the next message; a user stop during that wait resets the
        // queue but cannot discard the already-dequeued batch. The generation
        // snapshot taken before the wait must drop it.
        harness.supportsCancel = false
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        let releaseClose!: () => void
        harness.cancelBlocker = new Promise((resolve) => { releaseClose = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        // A follow-up is queued, then a permission abort starts a close that
        // parks on cancelBlocker and hands the pending close to the launcher.
        queue.push('second', {})
        const cancellation = (harness.backend?.cancelPrompt as unknown as (sessionId: string) => Promise<void>)('dsh-session-1')
        harness.permissionAbortClose?.(cancellation)

        // The first turn completes; the loop dequeues 'second' and parks on
        // the pending close.
        releaseFirstPrompt()
        await vi.waitFor(() => expect(harness.promptSessionIds).toHaveLength(1))
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(harness.newSessionCalls).toHaveLength(1)

        // The user stops while 'second' waits for the close response.
        const killPromise = launcher.kill()
        releaseClose()
        await killPromise

        // The aborted 'second' must be dropped; 'third' runs on the resumed
        // session.
        queue.push('third', {})
        queue.close()
        await done

        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1'])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'third' }]
        ])
    })

    it('arms the implicit-end detector when a permission abort cancels through the backend directly', async () => {
        // A permission denied with decision 'abort' cancels through
        // AcpPermissionHandler → backend.cancelPrompt, bypassing handleAbort.
        // The handler's onCancelIssued hook must arm the implicit-end
        // detector so a session-gone rejection after THAT cancel is
        // attributable and the session restarts for the next message.
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        // The permission handler's abort path: the hook fires around the
        // direct backend cancellation.
        harness.permissionCancelIssued?.()
        releaseFirstPrompt()

        // The next prompt lands on the (wrapper-)closed session and fails.
        harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
        queue.push('second', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

        queue.push('third', {})
        queue.close()
        await done

        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH prompt failed (session closed by the earlier cancel; restarting it for the next message): Session not found: dsh-session-1'
        })
        // 'third' restarted the stored id.
        expect(harness.resumeCalls).toEqual([{
            sessionId: 'dsh-session-1',
            cwd: '/tmp/dsh-test',
            mcpServers: [],
            resumeTimeoutMs: 120_000
        }])
        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1', 'dsh-session-1'])
    })

    it('drops the dequeued message when an abort lands during the reconnect before the batch runs', async () => {
        // The mid-prompt respawn fails, so the NEXT message enters the
        // top-of-loop reconnect with no backend. An abort landing inside
        // that respawn window must discard the already-dequeued batch —
        // the same contract as the mid-prompt and recovery windows.
        harness.promptErrorQueue = [deadTransportError()]
        harness.supportsResume = true
        harness.initializeErrorQueue = [null, new Error('Failed to spawn dsh: not found')]
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        // Initial establishment + the failed mid-prompt respawn.
        await vi.waitFor(() => expect(harness.backends).toHaveLength(2))

        // 'second' enters the top-of-loop reconnect; park session/resume.
        let releaseNewSession!: () => void
        harness.resumeBlocker = new Promise((resolve) => { releaseNewSession = resolve })
        queue.push('second', {})
        // The reconnect that 'second' triggers comes after the one-second pause before a prompt that was given back is
        // tried again; the wait's own one-second limit raced that pause on a slow runner (CI, v0.2.75).
        await vi.waitFor(() => expect(harness.resumeCalls).toHaveLength(1), { timeout: 5000 })

        // Abort inside the reconnect window, then let the respawn finish.
        const killPromise = launcher.kill()
        await killPromise
        releaseNewSession()
        queue.close()
        await done

        // 'second' was dropped after the reconnect completed: only 'first'
        // ever reached prompt, and no retry of it ran either.
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
    })

    it('does not pick the dequeued message back up after a kill lands during the reconnect', async () => {
        // exit / switch / kill are terminal: the batch the loop holds is
        // dropped, not put back for the next drain. terminalAbortCount is
        // what tells them from a plain Stop here, and its bump had gone
        // missing — with a kill reading as a Stop, 'second' ran after it.
        harness.promptErrorQueue = [deadTransportError()]
        harness.supportsResume = true
        harness.initializeErrorQueue = [null, new Error('Failed to spawn dsh: not found')]
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        // Initial establishment + the failed mid-prompt respawn.
        await vi.waitFor(() => expect(harness.backends).toHaveLength(2))

        // 'second' enters the top-of-loop reconnect; park session/resume.
        let releaseNewSession!: () => void
        harness.resumeBlocker = new Promise((resolve) => { releaseNewSession = resolve })
        queue.push('second', {})
        // The reconnect that 'second' triggers comes after the one-second pause before a prompt that was given back is
        // tried again; the wait's own one-second limit raced that pause on a slow runner (CI, v0.2.75).
        await vi.waitFor(() => expect(harness.resumeCalls).toHaveLength(1), { timeout: 5000 })

        await launcher.kill()
        releaseNewSession()
        // Give the loop time to put the batch back and pick it up again.
        await new Promise((resolve) => { setTimeout(resolve, 300) })
        queue.close()
        await done

        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('keeps the loop alive when the backend dies during closed-session recovery', async () => {
        // A child exit inside the post-abort recovery window rejects every
        // RPC on the dead backend; the failure must surface as one error and
        // a reconnect on the next message instead of escaping the loop.
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        const killPromise = launcher.kill()
        releaseFirstPrompt()
        await killPromise

        // 'second' hits the closed session → implicit end.
        harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
        queue.push('second', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

        // 'third' enters recovery; the backend dies inside it (the resume
        // rejects on the closed transport).
        harness.resumeError = deadTransportError('session/resume failed: ACP process exited (code=1)')
        queue.push('third', {})
        queue.close()
        await done

        // The loop survived: the recovery failure was surfaced as an error
        // event, 'third' never ran, and no unhandled rejection escaped.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH session restart failed: session/resume failed: ACP process exited (code=1)'
        })
    })

    it('never acknowledges a batch stopped in the ACP pre-send drain', async () => {
        let release!: () => void
        harness.promptBlocker = new Promise<void>(resolve => { release = resolve })
        const queue = createQueue()
        const commit = vi.spyOn(queue, 'commitBatch')
        queue.push('hold before sending', {})
        const launcher = new DshRemoteLauncher(createSession(queue) as never)
        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        expect(commit).not.toHaveBeenCalled()
        await launcher.kill()
        release()
        queue.close()
        await done
        expect(commit).not.toHaveBeenCalled()
        expect(harness.promptsSent).toEqual([])
    })

    it('does not tell the hub "consumed" until DSH shows it has the prompt', async () => {
        let show!: () => void
        harness.afterSent = () => new Promise<void>((resolve) => { show = resolve })
        const queue = createQueue()
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        queue.push('slow first token', {}, 'a')
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.promptsSent).toHaveLength(1))
            // The request is in DSH's stdin, and that is all that is known. DSH taking the request is not DSH having the
            // prompt: the hub has not been told "consumed" ...
            expect(consumed).not.toHaveBeenCalled()
            // ... and the prompt is this process's to answer for — "in flight" to a cancel or a verification, never
            // "never arrived" (which is the hub's leave to send it again).
            expect(queue.verifyLocalId('a')).toBe('held')
            expect(queue.cancelByLocalId('a')).toBe('in-flight')
            expect(queue.canReuseLocalId('a')).toBe(false)
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()

            show()
            await vi.waitFor(() => expect(consumed).toHaveBeenCalledExactlyOnceWith(['a']))
            expect(queue.verifyLocalId('a')).toBe('invoked')
            expect(queue.cancelByLocalId('a')).toBe('consumed')
        } finally {
            harness.afterSent = null
            show?.()
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('accounts for a prompt DSH refused outright as taken, and reports the refusal as the turn\'s own failure', async () => {
        // DSH answered the request with an error and showed no sign of the prompt. It had the request: the prompt is
        // accounted for like a taken one (never sent again by anyone), and the error is the turn's failure to report.
        harness.promptErrorQueue = [Object.assign(new Error('prompt rejected: the session is read-only'), { code: -32602 })]
        harness.takenSignHeld = true
        const queue = createQueue()
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        queue.push('write the file', {}, 'a')
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never, { turnRetries: 2, waitBeforeTurnRetry: briefWait })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(sessionEventMessages(session)).toContain('DSH prompt failed: prompt rejected: the session is read-only'))
            expect(harness.promptsSent).toHaveLength(1)
            expect(consumed).toHaveBeenCalledExactlyOnceWith(['a'])
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(queue.verifyLocalId('a')).toBe('invoked')
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('drops the stopped batch but dispatches separately queued followups', async () => {
        let release!: () => void
        harness.promptBlocker = new Promise<void>(resolve => { release = resolve })
        const queue = createQueue()
        const session = createSession(queue)
        queue.push('stop this batch', {}, 'first')
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            queue.push('keep this later batch', {}, 'later')
            await (launcher as unknown as { handleAbort: () => Promise<void> }).handleAbort()
            release()
            await vi.waitFor(() => expect(harness.promptsSent).toEqual([[{ type: 'text', text: 'keep this later batch' }]]))
            expect(queue.cancelByLocalId('first')).toBe(false)
            expect(queue.cancelByLocalId('later')).toBe('consumed')
        } finally {
            release()
            queue.close()
            await done
        }
    })

    it('fences Stop and reuse between the actual write and its late acknowledgement', async () => {
        let acknowledge!: () => void
        harness.afterPromptWrite = () => new Promise<void>(resolve => { acknowledge = resolve })
        const queue = createQueue()
        const commit = vi.spyOn(queue, 'commitBatch')
        queue.push('one wire request', {}, 'local-prompt')
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.promptsSent).toHaveLength(1))
        try {
            expect(session.client.reserveDshPromptDelivery).toHaveBeenCalledWith(['local-prompt'])
            expect(commit).not.toHaveBeenCalled()
            await launcher.kill()
            expect(queue.cancelByLocalId('local-prompt')).toBe('in-flight')
            expect(queue.canReuseLocalId('local-prompt')).toBe(false)
            acknowledge()
            await vi.waitFor(() => expect(queue.cancelByLocalId('local-prompt')).toBe('consumed'))
            expect(commit).toHaveBeenCalledTimes(1)
            expect(harness.promptsSent).toHaveLength(1)
        } finally {
            harness.afterPromptWrite = null
            acknowledge()
            queue.close()
            await done
        }
    })

    it('preserves the unknown outcome when the wire write has completed but its callback is lost', async () => {
        harness.supportsResume = true
        harness.afterPromptWrite = async () => { throw deadTransportError(undefined, false) }
        const queue = createQueue()
        const commit = vi.spyOn(queue, 'commitBatch')
        queue.push('do not repeat the earlier execution', {}, 'uncertain')
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(session.client.emitSteerIndeterminate).toHaveBeenCalledWith(['uncertain']))
            expect(commit).not.toHaveBeenCalled()
            expect(queue.cancelByLocalId('uncertain')).toBe('indeterminate')
            expect(queue.canReuseLocalId('uncertain')).toBe(false)
            expect(harness.promptsSent).toHaveLength(1)
            expect(queue.releaseIndeterminateBatchLocalId('uncertain')).toBe(true)
        } finally {
            harness.afterPromptWrite = null
            queue.close()
            await done
        }
        expect(harness.promptsSent).toHaveLength(1)
    })

    it('closes the DSH tree on Stop and later resumes the same native ID', async () => {
        harness.supportsResume = true
        const queue = createQueue()
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()
        try {
            queue.push('first', {})
            await vi.waitFor(() => expect(harness.promptsSent).toHaveLength(1))
            const old = harness.backends[0]
            old.supportsDurableSessionStop.mockReturnValue(true)
            await launcher.kill()
            expect(old.cancelPrompt).not.toHaveBeenCalled()
            expect(old.closeSessionForStop).toHaveBeenCalledWith('dsh-session-1')
            expect(old.disconnect).toHaveBeenCalled()
            queue.push('followup', {})
            await vi.waitFor(() => expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1']))
            expect(harness.newSessionCalls).toHaveLength(1)
            expect(harness.resumeCalls).toHaveLength(1)
        } finally {
            queue.close()
            await done
        }
    })

    it('does not dispatch a prompt while the first session ID is not saved, and sends it once a later establishment wrote it down', async () => {
        harness.supportsResume = true
        const queue = createQueue()
        const session = createSession(queue)
        // The first write is not confirmed; the one before the retry is.
        session.client.flushMetadata.mockResolvedValueOnce(false)
        const launcher = new DshRemoteLauncher(session as never, { waitBeforeTurnRetry: briefWait })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('DSH session could not be opened: DSH session ID was not saved')
            }))
            queue.push('must not go out yet', {}, 'a')
            await vi.waitFor(() => expect(harness.promptsSent).toHaveLength(1))
            // Nothing went out before a write was confirmed.
            expect(session.client.flushMetadata.mock.calls.length).toBeGreaterThanOrEqual(2)
            expect(harness.promptsSent[0]).toEqual([{ type: 'text', text: 'must not go out yet' }])
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('does not dispatch a prompt while the session ID stays unsaved, however often it is retried', async () => {
        harness.supportsResume = true
        const queue = createQueue()
        const session = createSession(queue)
        session.client.flushMetadata.mockResolvedValue(false)
        const launcher = new DshRemoteLauncher(session as never, { waitBeforeTurnRetry: briefWait })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('DSH session could not be opened: DSH session ID was not saved')
            }))
            queue.push('must not go out', {}, 'a')
            await vi.waitFor(() => expect(session.client.flushMetadata.mock.calls.length).toBeGreaterThanOrEqual(3))
            expect(harness.prompts).toEqual([])
            expect(harness.promptsSent).toEqual([])
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('It stays queued and is sent again automatically')
            }))
            // The retry notice says the same reason, not a generic reconnect failure.
            expect(session.sendSessionEvent.mock.calls.some(([event]) => (event as { message?: string }).message
                ?.includes('DSH session ID was not saved') && (event as { message?: string }).message?.includes('It stays queued'))).toBe(true)
        } finally {
            await launcher.kill()
            queue.close()
            await done
        }
    })

    it('respawns the ACP backend and retries the same batch when the child process dies', async () => {
        // The dsh child died mid-prompt: session/prompt rejects with the
        // transport's typed dead-marker. The launcher must disconnect the
        // corpse, respawn a fresh child, resume the PINNED durable
        // dshSessionId (same cwd — dsh compares resume cwds by realpath),
        // and retry the SAME batch exactly once.
        harness.supportsResume = true
        harness.promptErrorQueue = [deadTransportError()]
        const queue = createQueue()
        queue.push('hello', {})
        queue.close()
        const session = createSession(queue, 'dsh-stored-1')
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        // The dead backend was disconnected and a fresh one created + initialized.
        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[0].disconnect).toHaveBeenCalled()
        expect(harness.backends[1].initialize).toHaveBeenCalled()
        // The respawn resumes the pinned durable id with the SAME cwd used
        // originally — dsh rejects mismatched resume cwds terminally.
        expect(harness.backends[1].resumeSession).toHaveBeenCalledWith({
            sessionId: 'dsh-stored-1',
            cwd: '/tmp/dsh-test',
            mcpServers: [],
            resumeTimeoutMs: 120_000
        })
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
            message: 'DSH connection lost; reconnecting…'
        })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
        expect(harness.backends[1].disconnect).toHaveBeenCalled()
    })

    /** Profile directories handed out by launchWithProfile, removed after each test. */
    const profileDirs: string[] = []
    afterEach(() => {
        for (const dir of profileDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    /** A launcher on an open queue and a stored session id, with its own
     * profile directory; waits until the main loop is parked waiting. */
    async function launchWithProfile(opts: { waitBeforeTurnRetry?: (ms: number, signal: AbortSignal) => Promise<void> } = {}) {
        harness.supportsResume = true
        const profileDir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-profile-change-'))
        profileDirs.push(profileDir)
        process.env.BERRY_DSH_PROFILE_DIR = profileDir
        const queue = createQueue()
        const session = createSession(queue, 'dsh-stored-1')
        const launcher = new DshRemoteLauncher(session as never, { waitBeforeTurnRetry: opts.waitBeforeTurnRetry })
        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.backend?.initialize).toHaveBeenCalled())
        await new Promise((resolve) => { setTimeout(resolve, 10) })
        return { profileDir, queue, session, launcher, done }
    }

    function sessionEventMessages(session: { sendSessionEvent: ReturnType<typeof vi.fn> }): string[] {
        return session.sendSessionEvent.mock.calls
            .map((call) => String((call[0] as { message?: string } | undefined)?.message ?? ''))
            .filter((message) => message !== '')
    }

    const RELOADING = 'DSH profile changed; reloading the session…'

    /** A completed plugin_manager change as the ACP message stream carries it. */
    function pluginChangeMessages(id: string, application: string): unknown[] {
        return [
            {
                type: 'tool_call',
                id,
                name: 'plugin_manager',
                input: { action: 'install_bundle', bundle: 'demo' },
                status: 'in_progress'
            },
            {
                type: 'tool_result',
                id,
                output: JSON.stringify({ application, changed: true }),
                status: 'completed'
            }
        ]
    }

    /** Deliver a plugin_manager change to the launcher the way
     * handleAgentMessage does when no turn is there to carry it. */
    function pluginChange(launcher: DshRemoteLauncher, application: string): void {
        const gate = (launcher as unknown as {
            reloadGate: { observeAgentMessage: (message: unknown) => void } | null
        }).reloadGate
        if (!gate) throw new Error('reload gate is not wired')
        for (const message of pluginChangeMessages('call-plugin', application)) gate.observeAgentMessage(message)
    }

    /** Stage a profile change, send a message, and park the replacement
     * child's session/resume so the reload in progress can be observed.
     * Returns what lets the replacement finish. */
    async function reloadInProgress(profileDir: string, queue: ReturnType<typeof createQueue>) {
        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
        let releaseResume!: () => void
        harness.resumeBlocker = new Promise((resolve) => { releaseResume = resolve })
        queue.push('held while reloading', {})
        await vi.waitFor(() => expect(harness.backends).toHaveLength(2))
        await vi.waitFor(() => expect(harness.backends[1].resumeSession).toHaveBeenCalled())
        expect(harness.prompts).toEqual([]) // nothing ran on the old child
        return () => { releaseResume() }
    }

    it('replaces the child before the message when the profile changed since it was started', async () => {
        // dsh --profile acp has live reload disabled: an edited profile only
        // reaches a session through a new process. The launcher replaces the
        // child right before the next message — and only then.
        const { profileDir, queue, session, done } = await launchWithProfile()
        const release = await reloadInProgress(profileDir, queue)
        // The session reads as busy for as long as the reload takes.
        expect(session.onThinkingChange).toHaveBeenLastCalledWith(true)
        release()

        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        harness.resumeBlocker = null
        queue.push('and the next one', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
        queue.close()
        await done

        // The message after the reloaded one finds the child up to date.
        expect(harness.backends).toHaveLength(2)
        const old = harness.backends[0]!
        const replacement = harness.backends[1]!
        expect(old.closeSessionForHandoff).toHaveBeenCalledWith('dsh-stored-1')
        expect(replacement.initialize.mock.invocationCallOrder[0]).toBeLessThan(old.closeSessionForHandoff.mock.invocationCallOrder[0]!)
        expect(old.closeSessionForHandoff.mock.invocationCallOrder[0]).toBeLessThan(replacement.resumeSession.mock.invocationCallOrder[0]!)
        expect(old.disconnect).toHaveBeenCalled()
        expect(replacement.prompt).toHaveBeenCalledTimes(2)
        expect(harness.promptSessionIds).toEqual(['dsh-stored-1', 'dsh-stored-1'])
        expect(harness.newSessionCalls).toHaveLength(0)
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'held while reloading' }],
            [{ type: 'text', text: 'and the next one' }]
        ])
        const events = sessionEventMessages(session)
        expect(events.filter((message) => message === RELOADING)).toHaveLength(1)
        // A planned replacement is not a lost connection.
        expect(events).not.toContain('DSH connection lost; reconnecting…')
        expect(events).not.toContain('DSH plugins changed; reloading the session…')
    })

    it('does not replace the child while the profile is unchanged', async () => {
        const { queue, session, done } = await launchWithProfile()
        queue.push('hello', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        queue.close()
        await done

        expect(harness.backends).toHaveLength(1)
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'hello' }]])
        expect(sessionEventMessages(session)).not.toContain(RELOADING)
    })

    it('does not replace the child on its own after a profile change', async () => {
        // Only a message brings the change in. (The polling watcher this
        // replaced reloaded an idle session about three seconds after the
        // edit.)
        const { profileDir, queue, done } = await launchWithProfile()
        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
        await new Promise((resolve) => { setTimeout(resolve, 3600) })
        expect(harness.backends).toHaveLength(1)

        queue.push('hello', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        queue.close()
        await done
        expect(harness.backends).toHaveLength(2)
    }, 10_000)

    it('replaces the child before the next message when dsh says a plugin change needs a restart', async () => {
        // plugin_manager answers "restart-required" for a change the running
        // process cannot take over, and tells the model to restart DSH. The
        // launcher does it for the user, before the next message.
        const { queue, launcher, session, done } = await launchWithProfile()

        pluginChange(launcher, 'restart-required')
        queue.push('use the new plugin', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        queue.close()
        await done

        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[0].prompt).not.toHaveBeenCalled()
        expect(harness.backends[1].prompt).toHaveBeenCalledTimes(1)
        expect(sessionEventMessages(session)).toContain(RELOADING)
    })

    it('sees the restart-required answer in the agent stream itself', async () => {
        // The wiring the test above shortcuts: a plugin_manager result that
        // arrives while a turn runs is what makes the next message reload.
        const { queue, session, done } = await launchWithProfile()
        harness.promptUpdates = pluginChangeMessages('call-stream', 'restart-required')
        queue.push('install something', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        expect(harness.backends).toHaveLength(1) // never mid-turn

        queue.push('then use it', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
        queue.close()
        await done

        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[1].prompt).toHaveBeenCalledTimes(1)
        expect(harness.backends[1].prompt.mock.calls[0][1]).toEqual([{ type: 'text', text: 'then use it' }])
        expect(sessionEventMessages(session)).toContain(RELOADING)
    })

    it('does not replace the child for a change dsh reports as applied, failed, cancelled or overridden', async () => {
        const { queue, launcher, done } = await launchWithProfile()
        for (const application of ['applied', 'failed', 'cancelled', 'overridden']) {
            pluginChange(launcher, application)
        }
        queue.push('hello', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        queue.close()
        await done

        expect(harness.backends).toHaveLength(1)
    })

    it('reloads once for a message, however many files changed', async () => {
        const { profileDir, queue, done } = await launchWithProfile()

        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
        writeFileSync(join(profileDir, 'package.json'), '{"name":"profile"}')
        writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
        queue.push('hello', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        queue.close()
        await done

        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[1].prompt).toHaveBeenCalledTimes(1)
    })

    it('keeps the old child when the candidate fails to initialize', async () => {
        harness.initializeErrorQueue = [null, new Error('Failed to spawn dsh: busy')]
        const { profileDir, queue, session, done } = await launchWithProfile()

        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
        queue.push('hello', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[0].closeSessionForHandoff).not.toHaveBeenCalled()
        expect(harness.backends[0].disconnect).not.toHaveBeenCalled()
        expect(harness.backends[0].prompt).toHaveBeenCalledTimes(1)
        expect(harness.backends[1].disconnect).toHaveBeenCalledTimes(1)
        const events = sessionEventMessages(session)
        expect(events).toContain('DSH reload after a profile change failed: Failed to spawn dsh: busy. Continuing on the previous DSH process.')
        expect(events).not.toContain('DSH connection lost; reconnecting…')
        queue.push('next message on the same bad generation', {})
        await vi.waitFor(() => expect(harness.backends[0].prompt).toHaveBeenCalledTimes(2))
        expect(harness.backends).toHaveLength(2)
        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: repaired-plugin\n')
        queue.push('new generation bypasses cooldown', {})
        await vi.waitFor(() => expect(harness.promptsSent).toHaveLength(3))
        expect(harness.backends).toHaveLength(3)
        queue.close()
        await done
    })

    it('never starts an empty session when migration fails, even on the retry', async () => {
        const { profileDir, queue, session, launcher, done } = await launchWithProfile({ waitBeforeTurnRetry: async () => { await briefWait() } })
        harness.resumeError = new Error('Unsupported session log version')
        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
        queue.push('must not run without previous context', {})
        // 永久错误（日志版本不兼容）：不新开空会话、不让人去点按钮 —— 消息留在本机队列里按间隔重试（2026-12-24），
        // DSH 能恢复这个会话了就自动发送。
        await vi.waitFor(() => expect(sessionEventMessages(session).some(message => message.includes('It stays queued and is sent again automatically'))).toBe(true))
        expect(harness.newSessionCalls).toHaveLength(0)
        expect(harness.prompts).toEqual([])
        expect(harness.resumeCalls).toHaveLength(2) // initial attach and one recovery attempt
        expect(harness.resumeCalls).toEqual(harness.resumeCalls.map(() => expect.objectContaining({ sessionId: 'dsh-stored-1' })))
        // A later message waits behind it, and the cooldown after the failed restore is respected: however many
        // times the launcher tries again, no fresh child is started and the stored session is not resumed again.
        const childrenBefore = harness.backends.length
        const retries = vi.spyOn(launcher as unknown as { recoverBackendBeforeDispatch: () => Promise<string | null> }, 'recoverBackendBeforeDispatch')
        queue.push('do not start a fresh child during cooldown', {})
        await vi.waitFor(() => expect(retries.mock.calls.length).toBeGreaterThanOrEqual(3))
        expect(harness.backends).toHaveLength(childrenBefore)
        expect(harness.resumeCalls).toHaveLength(2)
        expect(harness.newSessionCalls).toHaveLength(0)
        expect(harness.prompts).toEqual([])

        harness.resumeError = null
        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: restored-plugin\n')
        queue.push('run after repair', {})
        // The repaired generation bypasses the cooldown: the held messages run, on the stored session, in order.
        // (Whether they go as one turn or two is a matter of when the last one was queued.)
        const sentText = () => harness.prompts.flat().map((block) => (block as { text: string }).text).join('\n')
        await vi.waitFor(() => expect(sentText()).toBe('must not run without previous context\ndo not start a fresh child during cooldown\nrun after repair'))
        expect(harness.promptSessionIds.length).toBeGreaterThan(0)
        expect(harness.promptSessionIds.every((id) => id === 'dsh-stored-1')).toBe(true)
        expect(harness.newSessionCalls).toHaveLength(0)
        queue.close()
        await done
    })

    it('does not run a message that was held through a reload when a stop lands', async () => {
        // Stopped means stopped: the message never started, so it does not
        // run after the stop. The hub still holds the user's row and offers
        // it again; putting this copy back would race that resend.
        const { profileDir, queue, launcher, done } = await launchWithProfile()
        const release = await reloadInProgress(profileDir, queue)

        await (launcher as unknown as { handleAbort: () => Promise<void> }).handleAbort()
        release()
        await new Promise((resolve) => { setTimeout(resolve, 250) })
        queue.close()
        await done

        expect(harness.prompts).toEqual([])
    })

    it('drops a message held during the reload when the session is told to leave', async () => {
        // exit / switch-to-local are terminal: they tear the queue down, so
        // a batch the loop already holds is dropped. The counter that tells
        // them apart from a Stop had stopped being bumped.
        const { profileDir, queue, launcher, done } = await launchWithProfile()
        const release = await reloadInProgress(profileDir, queue)

        await (launcher as unknown as { handleAbort: (leavingRemote: boolean) => Promise<void> }).handleAbort(true)
        release()
        await new Promise((resolve) => { setTimeout(resolve, 250) })
        queue.close()
        await done

        expect(harness.prompts).toEqual([])
    })

    it('drops it when the session is killed while the reload is still tearing the old child down', async () => {
        // For that moment the launcher holds no backend, and kill() used to
        // be a no-op then: the message ran on a session that was closing.
        const { profileDir, queue, launcher, done } = await launchWithProfile()
        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
        let releaseDisconnect!: () => void
        harness.disconnectBlocker = new Promise((resolve) => { releaseDisconnect = resolve })
        queue.push('held while reloading', {})
        await vi.waitFor(() => expect(harness.backends[0].disconnect).toHaveBeenCalled())
        expect(harness.prompts).toEqual([])

        await launcher.kill()
        releaseDisconnect()
        await new Promise((resolve) => { setTimeout(resolve, 400) })
        queue.close()
        await done

        expect(harness.prompts).toEqual([])
    })

    it('re-applies the live model on the respawned backend before the retried batch', async () => {
        // The fresh child starts from whatever the server persisted; the
        // respawn must re-apply the session's live model so the retry does
        // not silently run on the server default.
        harness.supportsResume = true
        harness.promptErrorQueue = [deadTransportError()]
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const queue = createQueue()
        queue.push('hello', { model: PRO })
        queue.close()
        const session = createSession(queue, 'dsh-stored-1')
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        // Discovery default, the batch's switch to PRO on the first backend,
        // then the respawn's restore of PRO on the replacement.
        expect(harness.setConfigOptionCalls.map((call) => call.value)).toEqual([PRO, PRO])
        expect(harness.setConfigOptionCalls[1].sessionId).toBe('dsh-stored-1')
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'hello' }],
            [{ type: 'text', text: 'hello' }]
        ])
    })

    it('keeps the prompt and the loop alive when the respawn for it also fails', async () => {
        harness.supportsResume = true
        harness.promptErrorQueue = [deadTransportError()]
        // First initialize succeeds (initial establishment), the respawn's
        // initialize fails (dsh binary gone); the next attempt's fresh
        // respawn succeeds again.
        harness.initializeErrorQueue = [null, new Error('Failed to spawn dsh: not found')]
        // Distinct modes so the queue keeps the two messages as separate
        // batches instead of merging them into one turn.
        const session = createSession(createQueue(), 'dsh-stored-1')
        const launcher = new DshRemoteLauncher(session as never, { waitBeforeTurnRetry: async () => { await briefWait() } })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.backend?.initialize).toHaveBeenCalled())
            await new Promise((resolve) => { setTimeout(resolve, 10) })
            session.queue.push('a', {})
            session.queue.push('b', { model: PRO })
            await vi.waitFor(() => expect(harness.prompts).toEqual([
                [{ type: 'text', text: 'a' }],
                [{ type: 'text', text: 'a' }],
                [{ type: 'text', text: 'b' }]
            ]))
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' }))
        } finally {
            await launcher.kill()
            session.queue.close()
            await done
        }

        // Initial backend, the failed respawn's partial backend (dropped and
        // disconnected), and the successful respawn for the retry.
        expect(harness.backends).toHaveLength(3)
        expect(harness.backends[0].disconnect).toHaveBeenCalled()
        expect(harness.backends[1].disconnect).toHaveBeenCalled()
        // 'a' was refused unread by the dead transport, and the DSH started for it failed too. It is neither handed to
        // the hub nor left to a person: it waits in the launcher's own queue, and the attempt after the wait brings
        // DSH up — so 'a' runs on the new backend, before 'b'.
        expect(harness.backends[2].prompt).toHaveBeenCalledTimes(2)
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH could not be reached, so the message was not sent. It stays queued and is sent again automatically. '
                + '(reconnect failed: Failed to spawn dsh: not found)'
        })
        expect(harness.backends[2].resumeSession).toHaveBeenCalledWith({
            sessionId: 'dsh-stored-1',
            cwd: '/tmp/dsh-test',
            mcpServers: [],
            resumeTimeoutMs: 120_000
        })
    })

    it('does not respawn when the prompt fails with a regular agent error', async () => {
        harness.promptErrorQueue = [new Error('unknown session')]
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        // A JSON-RPC rejection is not a dead transport: old behavior only.
        expect(harness.backends).toHaveLength(1)
        expect(harness.backends[0].disconnect).toHaveBeenCalledTimes(1)
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH prompt failed: unknown session'
        })
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('reports a distinct truncation line for a max_tokens turn', async () => {
        // dsh reports stopReason end_turn|max_tokens|cancelled; a turn cut
        // short by the context limit must not read as a normal completion.
        // (Captured via the buffer listener: finalizeTerminal clears the
        // buffer before launch() resolves.)
        harness.promptStopReason = 'max_tokens'
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)
        const lines = new Set<string>()
        ;(launcher as unknown as {
            messageBuffer: { onUpdate: (listener: (messages: Array<{ content: string }>) => void) => void }
        }).messageBuffer.onUpdate((messages) => {
            for (const message of messages) lines.add(message.content)
        })

        await launcher.launch()

        expect([...lines]).toContain('Turn truncated: context limit reached')
        expect([...lines]).not.toContain('Turn complete')
        // Remote clients read the session event channel, not the local
        // buffer: the truncation must be published there too.
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Turn truncated: the model hit its output limit before finishing (max_tokens).'
        })
    })

    it('reports the normal completion line for an end_turn turn', async () => {
        harness.promptStopReason = 'end_turn'
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)
        const lines = new Set<string>()
        ;(launcher as unknown as {
            messageBuffer: { onUpdate: (listener: (messages: Array<{ content: string }>) => void) => void }
        }).messageBuffer.onUpdate((messages) => {
            for (const message of messages) lines.add(message.content)
        })

        await launcher.launch()

        expect([...lines]).toContain('Turn complete')
        expect([...lines]).not.toContain('Turn truncated: context limit reached')
    })

    it('mounts the other MCP tools without a second ask tool on official DSH', async () => {
        vi.stubEnv('BERRY_DSH_NATIVE_QUESTIONS', undefined)
        vi.stubEnv('BERRY_DSH_ACP_COMMAND', undefined)
        vi.stubEnv('BERRY_DSH_ACP_ARGS_JSON', undefined)
        const { buildBerryMcpBridge } = await import('@/codex/utils/buildBerryMcpBridge')
        const stop = vi.fn()
        vi.mocked(buildBerryMcpBridge).mockResolvedValueOnce({
            server: { url: 'http://127.0.0.1:9/mcp', stop },
            mcpServers: {
                berry: { command: '/usr/local/bin/berry-bot', args: ['mcp', '--url', 'http://127.0.0.1:9/mcp'], tools: {} }
            }
        } as never)
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(buildBerryMcpBridge).toHaveBeenCalledWith(session.client, {
            enableChangeTitle: false,
            skillLookup: { workingDirectory: '/tmp/dsh-test', flavor: 'dsh' },
        })
        expect(harness.createCalls[0].opts?.questionBridge).toEqual({
            patchPath: expect.stringMatching(/berry-bot-dsh-questions-.*[\\/]patch\.yml$/),
            url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/question$/),
            token: expect.any(String),
        })
        expect(harness.createCalls[0].opts?.assistantStream).toEqual({
            patchPath: expect.stringMatching(/berry-bot-dsh-stream-.*[\\/]patch\.yml$/),
            url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/stream$/),
            token: expect.any(String),
        })
        expect(harness.newSessionCalls[0]).toEqual({
            cwd: '/tmp/dsh-test',
            mcpServers: [{
                name: 'berry',
                command: '/usr/local/bin/berry-bot',
                args: ['mcp', '--url', 'http://127.0.0.1:9/mcp'],
                env: []
            }]
        })
        // The bridge server is torn down with the launcher.
        expect(stop).toHaveBeenCalled()
    })

    it('retains MCP ask fallback for explicitly configured ACP adapters', async () => {
        vi.stubEnv('BERRY_DSH_NATIVE_QUESTIONS', undefined)
        vi.stubEnv('BERRY_DSH_ACP_COMMAND', '/custom/dsh-adapter')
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
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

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

    it('threads the spawn-time permission mode into createDshBackend', async () => {
        // The env overlay itself (read-only → DSH_PERMISSION_MODE=read-only,
        // yolo → danger-full-access, default/safe-yolo unset) is unit-tested
        // against the real createDshBackend in dshBackend.test.ts; this pins
        // the launcher-side threading of the spawn-time mode.
        const session = createSessionWithMode()
        await new DshRemoteLauncher(session as never, { permissionMode: 'read-only' }).launch()

        expect(harness.createCalls).toHaveLength(1)
        expect(harness.createCalls[0].opts?.permissionMode).toBe('read-only')
    })

    it('upgrades image attachments to ACP image blocks when the backend advertises image prompts', async () => {
        harness.supportsImages = true
        const images = [{ path: '/uploads/screenshot.png', mimeType: 'image/png', filename: 'screenshot.png' }]
        const queue = createQueue()
        queue.push('look at this', { imageAttachments: images })
        queue.close()
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.promptContentInputs).toEqual([{ text: 'look at this', images }])
        expect(harness.prompts).toEqual([[
            { type: 'text', text: 'look at this' },
            { type: 'image', data: 'b64:/uploads/screenshot.png', mimeType: 'image/png' }
        ]])
    })

    it('keeps an image turn prompt text-only when the backend does not advertise image prompts', async () => {
        // Older dsh / pinned community wrappers without
        // promptCapabilities.image: the fallback @path form is produced by
        // buildDshPromptContent itself; here the gate must simply keep the
        // turn text-only rather than sending rejected image blocks.
        harness.supportsImages = false
        const queue = createQueue()
        queue.push('look at this', {
            imageAttachments: [{ path: '/uploads/screenshot.png', mimeType: 'image/png' }]
        })
        queue.close()
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.prompts).toEqual([[{ type: 'text', text: 'look at this' }]])
    })

    it('appends the machine-wide overlay first and the catalog overlay after it when catalogOverlayPath is set', async () => {
        const tempDir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-catalog-overlay-'))
        const v3Dir = join(configuration.happyHomeDir, 'agent-model-config')
        const v3Overlay = join(v3Dir, 'dsh-overlay.yml')
        const catalogOverlay = join(tempDir, 'catalog-dsh-overlay.yml')
        mkdirSync(v3Dir, { recursive: true })
        writeFileSync(v3Overlay, '- id: llm-deepseek\n  config: {}\n', { mode: 0o600 })
        writeFileSync(catalogOverlay, '- id: llm-pi-ai\n  config:\n    providers: {}\n', { mode: 0o600 })

        try {
            const session = createSessionWithMode()
            await new DshRemoteLauncher(session as never, { catalogOverlayPath: catalogOverlay }).launch()

            expect(harness.createCalls).toHaveLength(1)
            const argsJson = harness.createCalls[0].env?.BERRY_DSH_ACP_ARGS_JSON
            expect(argsJson).toBeDefined()
            expect(JSON.parse(argsJson!)).toEqual([
                '--profile', 'acp',
                '--patch', v3Overlay,
                '--patch', catalogOverlay,
            ])
        } finally {
            rmSync(v3Overlay, { force: true })
            rmSync(tempDir, { recursive: true, force: true })
        }
    })

    it('switches live without respawning when the requested model is already known to the live backend', async () => {
        const ROUTE_B_M1 = '["berry-bbbbbbbb","m1"]'
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.modelsMetadata = {
            availableModels: [{ modelId: FLASH }, { modelId: ROUTE_B_M1 }],
            currentModelId: FLASH,
        }

        const queue = createQueue()
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()

        // Wait for initial establishment before sending a catalog update + switch turn.
        await vi.waitFor(() => expect(harness.backends).toHaveLength(1))
        launcher.updateCatalogLaunch({ overlayPath: '/tmp/unused-catalog.yml', revision: 2 })
        queue.push('switch to mounted route', { model: ROUTE_B_M1 })
        queue.close()
        await done

        expect(harness.backends).toHaveLength(1)
        expect(harness.setConfigOptionCalls).toEqual([
            { sessionId: 'dsh-session-1', configId: 'model', value: ROUTE_B_M1 },
        ])
    })

    it('respawns and resumes before switching when the requested model is unknown to the live backend and a new launch arrived', async () => {
        const ROUTE_C_M2 = '["berry-cccccccc","m2"]'
        const tempDir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-catalog-respawn-'))
        const catalogOverlay = join(tempDir, 'catalog-dsh-overlay.yml')
        writeFileSync(catalogOverlay, '- id: llm-pi-ai\n  config:\n    providers: {}\n', { mode: 0o600 })

        try {
            harness.supportsResume = true
            harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
            harness.modelsMetadata = {
                availableModels: [{ modelId: FLASH }],
                currentModelId: FLASH,
            }

            const queue = createQueue()
            const session = createSession(queue)
            const launcher = new DshRemoteLauncher(session as never)
            const done = launcher.launch()

            await vi.waitFor(() => expect(harness.backends).toHaveLength(1))
            // Simulate set-session-config writing a new overlay with route C.
            launcher.updateCatalogLaunch({ overlayPath: catalogOverlay, revision: 2 })
            // After respawn, the new backend advertises ROUTE_C_M2.
            harness.modelsMetadata = {
                availableModels: [{ modelId: FLASH }],
                currentModelId: FLASH,
            }
            const firstBackend = harness.backends[0]
            firstBackend.getSessionModelsMetadata.mockReturnValue({
                availableModels: [{ modelId: FLASH }],
                currentModelId: FLASH,
            })

            queue.push('switch to newly added route', { model: ROUTE_C_M2 })
            queue.close()
            await done

            // Respawned into a second backend using the new catalog overlay, resumed the session, then switched model.
            expect(harness.backends).toHaveLength(2)
            expect(JSON.parse(harness.createCalls[1].env!.BERRY_DSH_ACP_ARGS_JSON!)).toEqual([
                '--profile', 'acp', '--patch', catalogOverlay,
            ])
            expect(harness.resumeCalls).toHaveLength(1)
            expect(harness.resumeCalls[0]).toMatchObject({ sessionId: 'dsh-session-1' })
            expect(harness.setConfigOptionCalls).toContainEqual({
                sessionId: 'dsh-session-1',
                configId: 'model',
                value: ROUTE_C_M2,
            })
            expect(harness.prompts).toEqual([[{ type: 'text', text: 'switch to newly added route' }]])
        } finally {
            rmSync(tempDir, { recursive: true, force: true })
        }
    })

    describe('a turn that fails before it issued a tool call', () => {
        const TRANSIENT = 'Internal error: turn failed: Unhandled stop reason: MALFORMED_RESPONSE'
        const RETRYING = (n: number) => `DSH turn failed (Unhandled stop reason: MALFORMED_RESPONSE); sending it again (${n}/2)…`
        const FAILED = `DSH prompt failed: ${TRANSIENT}`
        const TOOL_CALL = { type: 'tool_call', id: 'call-1', name: 'bash', input: { command: 'echo hi' }, status: 'in_progress' as const }
        const TOOL_RESULT = { type: 'tool_result', id: 'call-1', output: 'ok', status: 'completed' as const }

        function eventsOf(session: { sendSessionEvent: ReturnType<typeof vi.fn> }): string[] {
            return session.sendSessionEvent.mock.calls
                .map((call) => String((call[0] as { message?: string } | undefined)?.message ?? ''))
                .filter((message) => message !== '')
        }

        /** A launcher with one message queued on an open queue, whose re-send wait
         * returns at once; `waits` collects the delays it was asked for. */
        function launchWithRetry(opts: { turnRetries?: number; wait?: (ms: number, signal: AbortSignal) => Promise<void> } = {}) {
            const waits: number[] = []
            const queue = createQueue()
            const session = createSession(queue)
            queue.push('first', {})
            const launcher = new DshRemoteLauncher(session as never, {
                turnRetries: opts.turnRetries ?? 2,
                waitBeforeTurnRetry: opts.wait ?? (async (ms) => { waits.push(ms) })
            })
            return { queue, session, launcher, waits }
        }

        /** Run the launcher until it has sent `expectedPrompts` prompts, then close
         * the queue and let the loop run out. */
        async function run(expectedPrompts: number, opts: { turnRetries?: number } = {}) {
            const made = launchWithRetry(opts)
            const done = made.launcher.launch()
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(expectedPrompts))
            made.queue.close()
            await done
            return made
        }

        it('is sent again when the failure reads as transient, and the answer lands on the second try', async () => {
            harness.promptErrorQueue = [new Error(TRANSIENT), null]
            const { session } = await run(2)

            // the same prompt, twice
            expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }], [{ type: 'text', text: 'first' }]])
            const events = eventsOf(session)
            expect(events.filter((message) => message.startsWith('DSH turn failed'))).toEqual([RETRYING(1)])
            expect(events.some((message) => message.startsWith('DSH prompt failed'))).toBe(false)
            // busy from the first attempt through to the answer, idle once
            expect(session.onThinkingChange.mock.calls).toEqual([[true], [false]])
        })

        it('is sent at most twice; after that the failure is reported as before', async () => {
            harness.promptErrorQueue = [new Error(TRANSIENT), new Error(TRANSIENT), new Error(TRANSIENT)]
            const { session, waits } = await run(3)

            expect(harness.prompts).toHaveLength(3)
            const events = eventsOf(session)
            expect(events).toContain(RETRYING(1))
            expect(events).toContain(RETRYING(2))
            expect(events.indexOf(RETRYING(1))).toBeLessThan(events.indexOf(RETRYING(2)))
            expect(events.indexOf(RETRYING(2))).toBeLessThan(events.indexOf(FAILED))
            expect(waits).toEqual([1000, 2000])
            expect(session.onThinkingChange).toHaveBeenLastCalledWith(false)
            expect(eventsOf(session).filter((message) => message.startsWith('DSH turn failed'))).toHaveLength(2)
        })

        it('is not sent again when the failure does not read as transient', async () => {
            const final = [
                'Internal error: turn failed: Insufficient Balance',
                'Internal error: turn failed: Response incomplete: content_filter',
                'Internal error: turn failed: 400 {"type":"error","error":{"type":"invalid_request_error","message":"bad"}}',
                'Session not found: dsh-session-1'
            ]
            for (const text of final) {
                harness.prompts = []
                harness.promptErrorQueue = [new Error(text), null]
                const { session, waits } = await run(1)

                expect(harness.prompts).toHaveLength(1)
                const events = eventsOf(session)
                expect(events).toContain(`DSH prompt failed: ${text}`)
                expect(events.some((message) => message.startsWith('DSH turn failed'))).toBe(false)
                expect(waits).toEqual([])
            }
        })

        it('follows a final failure with one line in plain words on what to do, when the cause is known', async () => {
            const balance = 'Internal error: turn failed: Insufficient Balance'
            harness.promptErrorQueue = [new Error(balance), null]
            const made = launchWithRetry()
            // Captured via the buffer listener: finalizeTerminal clears the buffer before launch() resolves.
            const transcript = new Set<string>()
            ;(made.launcher as unknown as {
                messageBuffer: { onUpdate: (listener: (messages: Array<{ content: string }>) => void) => void }
            }).messageBuffer.onUpdate((messages) => {
                for (const message of messages) transcript.add(message.content)
            })
            const done = made.launcher.launch()
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            made.queue.close()
            await done

            const events = eventsOf(made.session)
            const at = events.indexOf(`DSH prompt failed: ${balance}`)
            expect(at).toBeGreaterThanOrEqual(0)
            expect(events[at + 1]).toBe(dshTurnFailureHint(balance))
            expect(events).toHaveLength(at + 2)
            // the same two lines reach the transcript
            expect(transcript.has(`DSH prompt failed: ${balance}`)).toBe(true)
            expect(transcript.has(dshTurnFailureHint(balance) ?? '')).toBe(true)
        })

        it('adds no such line after a failure with no known cause, nor after one that was sent again', async () => {
            harness.promptErrorQueue = [new Error('Internal error: turn failed: 400 {"error":{"message":"bad"}}'), null]
            const unknown = (await run(1)).session
            const unknownEvents = eventsOf(unknown)
            const failedAt = unknownEvents.findIndex((message) => message.startsWith('DSH prompt failed'))
            expect(failedAt).toBeGreaterThanOrEqual(0)
            expect(unknownEvents).toHaveLength(failedAt + 1)

            harness.prompts = []
            harness.promptErrorQueue = [new Error(TRANSIENT), null]
            const transient = (await run(2)).session
            expect(eventsOf(transient).filter((message) => message.startsWith('DSH prompt failed'))).toHaveLength(0)
        })

        it('is not sent again once the failed attempt had issued a tool call', async () => {
            // the tool ran: a second attempt could run it again
            harness.promptErrorQueue = [new Error(TRANSIENT), null]
            harness.promptUpdatesBeforeError = [TOOL_CALL, TOOL_RESULT]
            const { session, waits } = await run(1)

            expect(harness.prompts).toHaveLength(1)
            expect(eventsOf(session)).toContain(FAILED)
            expect(waits).toEqual([])
        })

        it('is sent again when the failed attempt only produced text', async () => {
            harness.promptErrorQueue = [new Error(TRANSIENT), null]
            harness.promptUpdatesBeforeError = [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'half an answer', live: true }]
            const { session } = await run(2)

            expect(harness.prompts).toHaveLength(2)
            expect(eventsOf(session)).toContain(RETRYING(1))
        })

        it('is not sent again when the retry is turned off', async () => {
            harness.promptErrorQueue = [new Error(TRANSIENT), null]
            const { session, waits } = await run(1, { turnRetries: 0 })

            expect(harness.prompts).toHaveLength(1)
            expect(eventsOf(session)).toContain(FAILED)
            expect(waits).toEqual([])
        })

        it('reads the budget from BERRY_DSH_TURN_RETRIES when no option is given', async () => {
            const previous = process.env.BERRY_DSH_TURN_RETRIES
            process.env.BERRY_DSH_TURN_RETRIES = '0'
            try {
                harness.promptErrorQueue = [new Error(TRANSIENT), null]
                const queue = createQueue()
                const session = createSession(queue)
                queue.push('first', {})
                const launcher = new DshRemoteLauncher(session as never)
                const done = launcher.launch()
                await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
                queue.close()
                await done

                expect(eventsOf(session)).toContain(FAILED)
            } finally {
                if (previous === undefined) delete process.env.BERRY_DSH_TURN_RETRIES
                else process.env.BERRY_DSH_TURN_RETRIES = previous
            }
        })

        it('ends the turn when a stop lands in the wait, without sending it again', async () => {
            let releaseWait!: () => void
            harness.promptErrorQueue = [new Error(TRANSIENT), null]
            const { queue, session, launcher } = launchWithRetry({
                wait: () => new Promise<void>((resolve) => { releaseWait = resolve })
            })
            const done = launcher.launch()
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            await vi.waitFor(() => expect(releaseWait).toBeTypeOf('function'))

            await (launcher as unknown as { handleAbort: () => Promise<void> }).handleAbort()
            releaseWait()
            queue.close()
            await done

            // the user saw the stop; nothing ran after it and nothing failed
            expect(harness.prompts).toHaveLength(1)
            const events = eventsOf(session)
            expect(events).toContain(RETRYING(1))
            expect(events).toContain('Session aborted')
            expect(events.some((message) => message.startsWith('DSH prompt failed'))).toBe(false)
            expect(events.filter((message) => message.startsWith('DSH turn failed'))).toHaveLength(1)
        })

        it('ends the turn when the session is killed in the wait, without sending it again', async () => {
            let releaseWait!: () => void
            let sawAbort = false
            harness.promptErrorQueue = [new Error(TRANSIENT), null]
            const { queue, session, launcher } = launchWithRetry({
                wait: (_ms, signal) => new Promise<void>((resolve) => {
                    releaseWait = resolve
                    // what the real wait does: end as soon as the stop aborts the controller
                    signal.addEventListener('abort', () => { sawAbort = true; resolve() }, { once: true })
                })
            })
            const done = launcher.launch()
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            await vi.waitFor(() => expect(releaseWait).toBeTypeOf('function'))

            await launcher.kill()
            queue.close()
            await done

            expect(sawAbort).toBe(true)
            expect(harness.prompts).toHaveLength(1)
            expect(eventsOf(session).some((message) => message.startsWith('DSH prompt failed'))).toBe(false)
        })

        it('does not re-send when the Abort handler cuts the wait, before the stop itself has run', async () => {
            // The Abort RPC aborts the launcher's controller first and runs the stop
            // only after that. The wait wakes on the abort — while nothing else has
            // changed yet — and that alone must end the turn.
            harness.promptErrorQueue = [new Error(TRANSIENT), null]
            const queue = createQueue()
            const session = createSession(queue)
            queue.push('first', {})
            let waitedOn: AbortSignal | null = null
            const launcher = new DshRemoteLauncher(session as never, {
                turnRetries: 2,
                waitBeforeTurnRetry: (ms, signal) => { waitedOn = signal; return delayUnlessAborted(ms, signal) }
            })
            const done = launcher.launch()
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            await vi.waitFor(() => expect(waitedOn).not.toBeNull())

            const abort = session.client.rpcHandlerManager.registerHandler.mock.calls.find(c => c[0] === RPC_METHODS.Abort)![1] as () => Promise<void>
            const stopping = abort()          // deliberately not awaited yet
            expect(waitedOn!.aborted).toBe(true)
            // the stop runs to completion on its own; only then does the queue close
            await stopping
            queue.close()
            await done

            expect(harness.prompts).toHaveLength(1)
            const events = eventsOf(session)
            expect(events).toContain(RETRYING(1))
            expect(events).toContain('Session aborted')
            expect(events.some((message) => message.startsWith('DSH prompt failed'))).toBe(false)
        })

        /** A launcher with one message queued whose failing prompt parks in
         * `harness.rejectGate` before it rejects — the window the real backend
         * has between the agent's failure and the launcher seeing it. Returns
         * what lets the test land the stop inside that window and then let the
         * failure through. */
        async function failBehindAGate(opts: { turnRetries?: number; now?: () => number } = {}) {
            let releaseFailure!: () => void
            harness.rejectGate = new Promise<void>((resolve) => { releaseFailure = resolve })
            harness.rejecting = false
            harness.promptsSent = []
            harness.promptErrorQueue = [new Error(TRANSIENT), null]
            const queue = createQueue()
            const session = createSession(queue)
            queue.push('first', {})
            const launcher = new DshRemoteLauncher(session as never, {
                turnRetries: opts.turnRetries ?? 2,
                now: opts.now,
                waitBeforeTurnRetry: async () => {}
            })
            const done = launcher.launch()
            await vi.waitFor(() => expect(harness.rejecting).toBe(true))
            // the launcher is up and its first prompt is the one parked there
            expect(harness.promptsSent).toHaveLength(1)
            return { queue, session, launcher, done, releaseFailure }
        }

        it('is not sent again when a stop lands while the failure is still on its way', async () => {
            // The backend drains for a third of a second before it hands the
            // failure over. A stop in that time has already run handleAbort,
            // which swapped in a controller nothing will abort again.
            for (const stop of ['abort', 'kill', 'exit'] as const) {
                const { queue, session, launcher, done, releaseFailure } = await failBehindAGate()
                if (stop === 'abort') {
                    const abort = session.client.rpcHandlerManager.registerHandler.mock.calls.find(c => c[0] === RPC_METHODS.Abort)![1] as () => Promise<void>
                    await abort()
                } else if (stop === 'kill') {
                    await launcher.kill()
                } else {
                    await (launcher as unknown as { handleExitFromUi: () => Promise<void> }).handleExitFromUi()
                }
                // the user has seen the stop; only now does the failure arrive
                releaseFailure()
                queue.close()
                await done

                expect(harness.promptsSent, stop).toHaveLength(1)
                const events = eventsOf(session)
                expect(events).toContain('Session aborted')
                expect(events.some((message) => message.startsWith('DSH turn failed'))).toBe(false)
            }
        })

        it('reports the failure as before when a plain stop landed before the failure arrived', async () => {
            const { queue, session, done, releaseFailure } = await failBehindAGate()
            const abort = session.client.rpcHandlerManager.registerHandler.mock.calls.find(c => c[0] === RPC_METHODS.Abort)![1] as () => Promise<void>
            await abort()
            releaseFailure()
            queue.close()
            await done

            // the turn did fail; it is said once, after the stop, and not repeated
            expect(eventsOf(session)).toContain(FAILED)
        })

        it('is not sent when a stop lands after the re-send was decided and before it went out', async () => {
            // prompt() drains for a moment before it writes the request; the
            // decision to re-send is asked again right there.
            const { queue, session, launcher, done, releaseFailure } = await failBehindAGate()
            let releaseResend!: () => void
            harness.promptBlocker = new Promise<void>((resolve) => { releaseResend = resolve })
            releaseFailure()
            // the re-send was requested…
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
            // …and has not gone out yet
            expect(harness.promptsSent).toHaveLength(1)

            await launcher.kill()
            releaseResend()
            queue.close()
            await done

            expect(harness.promptsSent).toHaveLength(1)
            const events = eventsOf(session)
            expect(events).toContain(RETRYING(1))
            expect(events).toContain('Session aborted')
            expect(events.some((message) => message.startsWith('DSH prompt failed'))).toBe(false)
        })

        it('is not sent again when the failed attempt already ran for minutes', async () => {
            // dsh spent its whole retry budget on a request that hung; sitting
            // through that twice more is not worth a last try
            let clock = 0
            const { queue, session, done, releaseFailure } = await failBehindAGate({ now: () => clock })
            clock += 5 * 60_000
            releaseFailure()
            queue.close()
            await done

            expect(harness.promptsSent).toHaveLength(1)
            const events = eventsOf(session)
            expect(events).toContain(FAILED)
            expect(events.some((message) => message.startsWith('DSH turn failed'))).toBe(false)
        })

        it('is not sent again when the failed attempt had only started a tool call', async () => {
            // the tool is running, its result never came back
            harness.promptErrorQueue = [new Error(TRANSIENT), null]
            harness.promptUpdatesBeforeError = [TOOL_CALL]
            const { session, waits } = await run(1)

            expect(eventsOf(session)).toContain(FAILED)
            expect(eventsOf(session).some((message) => message.startsWith('DSH turn failed'))).toBe(false)
            expect(waits).toEqual([])
        })

        it('judges one attempt at a time: an earlier turn that ran tools does not stop the next one from being sent again', async () => {
            // message 1: a normal turn with a tool call. message 2: fails before any tool call.
            // a null slot in the error queue lets the first prompt succeed; the
            // updates in front of it are emitted all the same
            harness.promptUpdatesBeforeError = [TOOL_CALL, TOOL_RESULT]
            harness.promptErrorQueue = [null, new Error(TRANSIENT), null]
            // distinct modes keep the two messages as separate batches
            const session = createSessionWithBatches([
                ['first', {}],
                ['second', { imageAttachments: [] }]
            ])
            const launcher = new DshRemoteLauncher(session as never, { turnRetries: 2, waitBeforeTurnRetry: async () => {} })

            await launcher.launch()

            expect(harness.prompts.map((prompt) => (prompt as Array<{ text: string }>)[0].text)).toEqual(['first', 'second', 'second'])
            expect(eventsOf(session)).toContain(RETRYING(1))
        })

        it('ends the turn when the session is told to leave in the wait', async () => {
            let releaseWait!: () => void
            harness.promptErrorQueue = [new Error(TRANSIENT), null]
            const { queue, session, launcher } = launchWithRetry({
                wait: () => new Promise<void>((resolve) => { releaseWait = resolve })
            })
            const done = launcher.launch()
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            await vi.waitFor(() => expect(releaseWait).toBeTypeOf('function'))

            await (launcher as unknown as { handleExitFromUi: () => Promise<void> }).handleExitFromUi()
            releaseWait()
            queue.close()
            await done

            expect(harness.promptsSent).toHaveLength(1)
            expect(eventsOf(session).some((message) => message.startsWith('DSH prompt failed'))).toBe(false)
        })

        it('reconnects without replaying an already-dispatched batch on transport loss', async () => {
            harness.promptErrorQueue = [new Error(TRANSIENT), deadTransportError(undefined, false)]
            harness.supportsResume = true
            const { session } = await run(2)

            expect(harness.promptsSent).toHaveLength(2)
            expect(harness.backends).toHaveLength(2)
            expect(eventsOf(session)).toContain(RETRYING(1))
            expect(eventsOf(session).some(message => message.includes('not being sent again on a guess'))).toBe(true)
        })

        it('tells the hub once that the session is idle after re-sent turns', async () => {
            harness.promptErrorQueue = [new Error(TRANSIENT), new Error(TRANSIENT), null]
            const { session } = await run(3)

            const ready = session.sendSessionEvent.mock.calls.filter((call) => (call[0] as { type?: string })?.type === 'ready')
            expect(ready).toHaveLength(1)
        })
    })

    describe('catalog overlay preflight before handoff', () => {
        it('keeps the live child alive when the pending overlay omits the active llm-pi-ai catalog provider, then recovers once repaired', async () => {
            const tempDir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-overlay-preflight-'))
            const profileDir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-profile-preflight-'))
            profileDirs.push(profileDir)
            process.env.BERRY_DSH_PROFILE_DIR = profileDir
            const catalogOverlay = join(tempDir, 'catalog-dsh-overlay.yml')
            const ACTIVE_ROUTE = 'berry-8a1cdb8b'
            const ACTIVE_MODEL = JSON.stringify([ACTIVE_ROUTE, 'deepseek-v4-flash-aipm'])
            const NEW_MODEL = JSON.stringify(['super', 'glm-5.4'])

            writeFileSync(catalogOverlay, [
                '- id: llm-pi-ai',
                '  config:',
                '    providers:',
                `      ${ACTIVE_ROUTE}:`,
                '        api: anthropic-messages',
                '        baseURL: https://example.invalid',
                '        apiKeyEnv: BERRY_TEST_PREFLIGHT_KEY',
                '      super:',
                '        api: anthropic-messages',
                '        baseURL: https://example.invalid/super',
                '        apiKeyEnv: BERRY_TEST_PREFLIGHT_KEY',
            ].join('\n'), { mode: 0o600 })
            const previousKey = process.env.BERRY_TEST_PREFLIGHT_KEY
            process.env.BERRY_TEST_PREFLIGHT_KEY = 'test-token'

            try {
                harness.supportsResume = true
                harness.modelOption = { id: 'model', category: 'model', currentValue: ACTIVE_MODEL }
                harness.modelsMetadata = {
                    availableModels: [{ modelId: ACTIVE_MODEL }],
                    currentModelId: ACTIVE_MODEL,
                }

                let ready = false
                const queue = createQueue()
                const session = createSession(queue)
                const launcher = new DshRemoteLauncher(session as never, {
                    catalogOverlayPath: catalogOverlay,
                    onReady: () => { ready = true },
                })
                const done = launcher.launch()

                await vi.waitFor(() => expect(ready).toBe(true), { timeout: 3000 })

                // Simulate a broken overlay update that omits the active provider `berry-8a1cdb8b`,
                // paired with a fixed-route toggle that forces handoffBackend() before dispatch.
                writeFileSync(catalogOverlay, [
                    '- id: llm-pi-ai',
                    '  config:',
                    '    providers:',
                    '      super:',
                    '        api: anthropic-messages',
                    '        baseURL: https://example.invalid/super',
                    '        apiKeyEnv: BERRY_TEST_PREFLIGHT_KEY',
                ].join('\n'), { mode: 0o600 })
                launcher.updateCatalogLaunch({ overlayPath: catalogOverlay, revision: 2, fixedProxy: true })

                // The message that asked for it is not lost either: it runs on the previous process, with the fixed route as it is.
                const eventsBefore = sessionEventMessages(session).length
                queue.push('toggle turn', {})
                await vi.waitFor(() => expect(
                    sessionEventMessages(session).some((msg) => msg.includes('DSH reload for fixed route failed: Updated DSH route table omits active provider "berry-8a1cdb8b". Continuing on the previous DSH process.'))
                ).toBe(true), { timeout: 3000 })
                await vi.waitFor(() => expect(harness.prompts).toHaveLength(1), { timeout: 3000 })
                expect(harness.prompts[0]).toEqual([{ type: 'text', text: 'toggle turn' }])
                expect(sessionEventMessages(session).slice(eventsBefore).some((msg) => msg.includes('was not sent'))).toBe(false)
                expect(harness.backends[0].prompt).toHaveBeenCalledTimes(1)

                // Crucial invariant: the old child was NOT closed or disconnected!
                expect(harness.backends).toHaveLength(1)
                expect(harness.backends[0].closeSessionForHandoff).not.toHaveBeenCalled()
                expect(harness.backends[0].disconnect).not.toHaveBeenCalled()

                // The next plain message is not held up by the refused change again (the change is tried when the hub sends its next plan).
                queue.push('still works on old process', {})
                await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
                expect(harness.backends[0].prompt).toHaveBeenCalledTimes(2)

                // Once the hub supplies a repaired overlay (with the active former route included),
                // the fingerprint changes (cooldown bypassed) and handoff succeeds cleanly.
                writeFileSync(catalogOverlay, [
                    '- id: llm-pi-ai',
                    '  config:',
                    '    providers:',
                    `      ${ACTIVE_ROUTE}:`,
                    '        api: anthropic-messages',
                    '        baseURL: https://example.invalid',
                    '        apiKeyEnv: BERRY_TEST_PREFLIGHT_KEY',
                    '      super:',
                    '        api: anthropic-messages',
                    '        baseURL: https://example.invalid/super',
                    '        apiKeyEnv: BERRY_TEST_PREFLIGHT_KEY',
                ].join('\n'), { mode: 0o600 })
                launcher.updateCatalogLaunch({ overlayPath: catalogOverlay, revision: 3, fixedProxy: true })
                harness.modelsMetadata = {
                    availableModels: [{ modelId: ACTIVE_MODEL }, { modelId: NEW_MODEL }],
                    currentModelId: ACTIVE_MODEL,
                }
                queue.push('now switch after repair', { model: NEW_MODEL })
                queue.close()
                await done

                expect(harness.backends).toHaveLength(2)
                expect(harness.backends[0].closeSessionForHandoff).toHaveBeenCalledTimes(1)
                expect(harness.setConfigOptionCalls).toContainEqual({
                    sessionId: 'dsh-session-1',
                    configId: 'model',
                    value: NEW_MODEL,
                })
            } finally {
                if (previousKey === undefined) delete process.env.BERRY_TEST_PREFLIGHT_KEY
                else process.env.BERRY_TEST_PREFLIGHT_KEY = previousKey
                rmSync(tempDir, { recursive: true, force: true })
            }
        })

        it('keeps the live child alive when the target overlay declares a missing credential env var for the active provider', async () => {
            const tempDir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-overlay-key-'))
            const profileDir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-profile-key-'))
            profileDirs.push(profileDir)
            process.env.BERRY_DSH_PROFILE_DIR = profileDir
            const catalogOverlay = join(tempDir, 'catalog-dsh-overlay.yml')
            const ACTIVE_ROUTE = 'berry-8a1cdb8b'
            const ACTIVE_MODEL = JSON.stringify([ACTIVE_ROUTE, 'deepseek-v4-flash-aipm'])

            writeFileSync(catalogOverlay, [
                '- id: llm-pi-ai',
                '  config:',
                '    providers:',
                `      ${ACTIVE_ROUTE}:`,
                '        api: anthropic-messages',
                '        baseURL: https://example.invalid',
                '        apiKeyEnv: BERRY_TEST_PRESENT_KEY',
            ].join('\n'), { mode: 0o600 })
            const previousKey = process.env.BERRY_TEST_PRESENT_KEY
            process.env.BERRY_TEST_PRESENT_KEY = 'ok-key'
            delete process.env.BERRY_TEST_MISSING_KEY

            try {
                harness.supportsResume = true
                harness.modelOption = { id: 'model', category: 'model', currentValue: ACTIVE_MODEL }
                harness.modelsMetadata = {
                    availableModels: [{ modelId: ACTIVE_MODEL }],
                    currentModelId: ACTIVE_MODEL,
                }

                let ready = false
                const queue = createQueue()
                const session = createSession(queue)
                const launcher = new DshRemoteLauncher(session as never, {
                    catalogOverlayPath: catalogOverlay,
                    onReady: () => { ready = true },
                })
                const done = launcher.launch()

                await vi.waitFor(() => expect(ready).toBe(true), { timeout: 3000 })

                writeFileSync(catalogOverlay, [
                    '- id: llm-pi-ai',
                    '  config:',
                    '    providers:',
                    `      ${ACTIVE_ROUTE}:`,
                    '        api: anthropic-messages',
                    '        baseURL: https://example.invalid',
                    '        apiKeyEnv: BERRY_TEST_MISSING_KEY',
                ].join('\n'), { mode: 0o600 })
                launcher.updateCatalogLaunch({ overlayPath: catalogOverlay, revision: 2, fixedProxy: true })

                queue.push('blocked by missing key env', {})
                await vi.waitFor(() => expect(
                    sessionEventMessages(session).some((msg) => msg.includes('Missing credential environment variable "BERRY_TEST_MISSING_KEY"') && msg.includes('Continuing on the previous DSH process'))
                ).toBe(true), { timeout: 3000 })

                expect(harness.backends).toHaveLength(1)
                expect(harness.backends[0].closeSessionForHandoff).not.toHaveBeenCalled()
                // The message itself is not lost: it ran on the previous process.
                await vi.waitFor(() => expect(harness.prompts).toHaveLength(1), { timeout: 3000 })
                expect(sessionEventMessages(session).some((msg) => msg.includes('was not sent'))).toBe(false)

                queue.close()
                await done
            } finally {
                if (previousKey === undefined) delete process.env.BERRY_TEST_PRESENT_KEY
                else process.env.BERRY_TEST_PRESENT_KEY = previousKey
                rmSync(tempDir, { recursive: true, force: true })
            }
        })

        it('a model only the new route table has, whose table would drop the provider the session is on: the message runs on the model the session is on, the hub is told, nothing is closed — and the switch goes through once the table is repaired', async () => {
            const tempDir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-overlay-model-'))
            const profileDir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-profile-model-'))
            profileDirs.push(profileDir)
            process.env.BERRY_DSH_PROFILE_DIR = profileDir
            const catalogOverlay = join(tempDir, 'catalog-dsh-overlay.yml')
            const ACTIVE_ROUTE = 'berry-8a1cdb8b'
            const ACTIVE_MODEL = JSON.stringify([ACTIVE_ROUTE, 'deepseek-v4-flash-aipm'])
            const NEW_MODEL = JSON.stringify(['super', 'glm-5.4'])
            const tableWith = (...routes: string[]) => [
                '- id: llm-pi-ai',
                '  config:',
                '    providers:',
                ...routes.flatMap((route) => [
                    `      ${route}:`,
                    '        api: anthropic-messages',
                    `        baseURL: https://example.invalid/${route}`,
                    '        apiKeyEnv: BERRY_TEST_MODEL_KEY',
                ]),
            ].join('\n')

            writeFileSync(catalogOverlay, tableWith(ACTIVE_ROUTE, 'super'), { mode: 0o600 })
            const previousKey = process.env.BERRY_TEST_MODEL_KEY
            process.env.BERRY_TEST_MODEL_KEY = 'test-token'

            try {
                harness.supportsResume = true
                harness.modelOption = { id: 'model', category: 'model', currentValue: ACTIVE_MODEL }
                // The live process knows its own model only; the new one is on the route table the hub just wrote.
                harness.modelsMetadata = {
                    availableModels: [{ modelId: ACTIVE_MODEL }],
                    currentModelId: ACTIVE_MODEL,
                }

                let ready = false
                const rollbacks: Array<string | null | undefined> = []
                const queue = createQueue()
                const session = createSession(queue)
                const launcher = new DshRemoteLauncher(session as never, {
                    catalogOverlayPath: catalogOverlay,
                    onReady: () => { ready = true },
                    onModelRollback: (model) => { rollbacks.push(model) },
                })
                const done = launcher.launch()

                await vi.waitFor(() => expect(ready).toBe(true), { timeout: 3000 })

                // The hub's new table drops the provider the session is on (the state v29.208 left behind, 2026-12-10).
                writeFileSync(catalogOverlay, tableWith('super'), { mode: 0o600 })
                launcher.updateCatalogLaunch({ overlayPath: catalogOverlay, revision: 2 })

                queue.push('ask for the new model', { model: NEW_MODEL })
                await vi.waitFor(() => expect(
                    sessionEventMessages(session).some((msg) => msg.includes('DSH model reload failed: Updated DSH route table omits active provider "berry-8a1cdb8b". Continuing on the previous DSH process.'))
                ).toBe(true), { timeout: 3000 })
                await vi.waitFor(() => expect(harness.prompts).toHaveLength(1), { timeout: 3000 })

                // Ran on the previous process, on the model the session was on; the hub is told that is where it is.
                expect(harness.backends).toHaveLength(1)
                expect(harness.backends[0].closeSessionForHandoff).not.toHaveBeenCalled()
                expect(rollbacks).toEqual([ACTIVE_MODEL])
                expect(harness.setConfigOptionCalls).toEqual([])
                expect(sessionEventMessages(session).some((msg) => msg.includes('was not sent'))).toBe(false)

                // The repaired table reaches the wrapper: the same ask reloads, resumes, and switches.
                writeFileSync(catalogOverlay, tableWith(ACTIVE_ROUTE, 'super'), { mode: 0o600 })
                launcher.updateCatalogLaunch({ overlayPath: catalogOverlay, revision: 3 })
                queue.push('and now the new model', { model: NEW_MODEL })
                queue.close()
                await done

                expect(harness.backends).toHaveLength(2)
                expect(harness.backends[0].closeSessionForHandoff).toHaveBeenCalledTimes(1)
                expect(harness.setConfigOptionCalls).toContainEqual({ sessionId: 'dsh-session-1', configId: 'model', value: NEW_MODEL })
                expect(harness.prompts[1]).toEqual([{ type: 'text', text: 'and now the new model' }])
            } finally {
                if (previousKey === undefined) delete process.env.BERRY_TEST_MODEL_KEY
                else process.env.BERRY_TEST_MODEL_KEY = previousKey
                rmSync(tempDir, { recursive: true, force: true })
            }
        })
    })
    it('routes sidecar live frames to the live backend and paces retry/compaction notices', () => {
        const session = createSessionWithMode()
        let now = 1_000_000
        const launcher = new DshRemoteLauncher(session as never, { now: () => now })
        const internal = launcher as unknown as {
            acpSessionId: string | null
            backend: { handleLiveStreamUpdate: ReturnType<typeof vi.fn> } | null
            handleDshAssistantStreamEvent: (event: unknown) => void
        }
        const backend = { handleLiveStreamUpdate: vi.fn() }
        internal.acpSessionId = 'dsh-session-1'
        internal.backend = backend
        const events = session.sendSessionEvent as ReturnType<typeof vi.fn>
        events.mockClear()

        internal.handleDshAssistantStreamEvent({
            type: 'snapshot', sessionId: 'dsh-session-1', attemptId: 'a1', reasoning: 'r', text: 't'
        })
        expect(backend.handleLiveStreamUpdate).toHaveBeenCalledWith('dsh-session-1', {
            type: 'snapshot', attemptId: 'a1', reasoning: 'r', text: 't'
        })
        internal.handleDshAssistantStreamEvent({
            type: 'end', sessionId: 'dsh-session-1', attemptId: 'a1', outcome: 'abandoned'
        })
        expect(backend.handleLiveStreamUpdate).toHaveBeenLastCalledWith('dsh-session-1', {
            type: 'end', attemptId: 'a1', outcome: 'abandoned'
        })
        // Frames for another session never touch the live backend.
        internal.handleDshAssistantStreamEvent({ type: 'snapshot', sessionId: 'other', attemptId: 'a2', text: 'x' })
        expect(backend.handleLiveStreamUpdate).toHaveBeenCalledTimes(2)

        internal.handleDshAssistantStreamEvent({
            type: 'notice', sessionId: 'dsh-session-1',
            notice: { kind: 'model-retry', retry: 1, maxRetries: 5, delayMs: 500, code: 'SERVER', message: 'overloaded' }
        })
        expect(events).toHaveBeenLastCalledWith({
            type: 'message',
            message: 'DSH model request failed (SERVER: overloaded); retrying 1/5 in 1s.'
        })
        const callsAfterRetry = events.mock.calls.length
        now += 3999
        internal.handleDshAssistantStreamEvent({
            type: 'notice', sessionId: 'dsh-session-1',
            notice: { kind: 'model-retry', retry: 2, maxRetries: 5, delayMs: 1000, code: 'SERVER', message: 'overloaded' }
        })
        expect(events).toHaveBeenCalledTimes(callsAfterRetry)
        // A visible snapshot makes the next retry notice news again immediately.
        internal.handleDshAssistantStreamEvent({ type: 'snapshot', sessionId: 'dsh-session-1', attemptId: 'a2', text: 'hi' })
        internal.handleDshAssistantStreamEvent({
            type: 'notice', sessionId: 'dsh-session-1',
            notice: { kind: 'model-retry', retry: 3, maxRetries: 5, delayMs: 2000 }
        })
        expect(events).toHaveBeenCalledTimes(callsAfterRetry + 1)
        expect(events).toHaveBeenLastCalledWith({
            type: 'message', message: 'DSH model request failed; retrying 3/5 in 2s.'
        })

        internal.handleDshAssistantStreamEvent({
            type: 'notice', sessionId: 'dsh-session-1', notice: { kind: 'compaction-start' }
        })
        expect(events).toHaveBeenLastCalledWith({
            type: 'message',
            message: 'DSH is compacting the conversation context; replies will resume after it finishes.'
        })
        internal.handleDshAssistantStreamEvent({
            type: 'notice', sessionId: 'dsh-session-1', notice: { kind: 'compaction-end', error: 'summary failed' }
        })
        expect(events).toHaveBeenLastCalledWith({
            type: 'message', message: 'DSH context compaction failed: summary failed'
        })

        internal.handleDshAssistantStreamEvent({
            type: 'notice', sessionId: 'dsh-session-1',
            notice: { kind: 'tool-call-preparing', name: 'apply_patch', chars: 12345, elapsedMs: 7000 }
        })
        expect(events).toHaveBeenLastCalledWith({
            type: 'message',
            message: 'DSH is still composing a tool call (apply_patch): 12,345 characters of arguments streamed over 7s without committing yet.'
        })
    })

    it('keeps the assistant-stream overlay off when BERRY_DSH_STREAM_BRIDGE=0', async () => {
        vi.stubEnv('BERRY_DSH_STREAM_BRIDGE', '0')
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.createCalls[0].opts?.assistantStream).toBeUndefined()
        expect(harness.createCalls[0].env?.BERRY_DSH_STREAM_URL).toBeUndefined()
        expect(harness.createCalls[0].env?.BERRY_DSH_STREAM_TOKEN).toBeUndefined()
    })

})
