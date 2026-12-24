import * as shutdown from '@/modules/common/remote/settleAcpLauncherShutdown'
import { buildBerryMcpBridge } from '@/codex/utils/buildBerryMcpBridge'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createGrokBackend } from './utils/grokBackend'
import { expectAcpKill } from '@/test/expectAcpKill'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { ACP_NOT_DISPATCHED_SYMBOL, markAcpIndeterminate } from '@/agent/backends/acp/AcpStdioTransport'
import type { GrokMode } from './types'
import { RPC_METHODS } from '@berry/protocol/rpcMethods'

const harness = vi.hoisted(() => ({
    setModels: [] as Array<{ sessionId: string; modelId: string; flavor?: string }>,
    setModes: [] as Array<{ sessionId: string; modeId: string }>,
    prompts: [] as unknown[][],
    backends: [] as Array<Record<string, ReturnType<typeof vi.fn>>>,
    deferSetModel: null as null | Promise<void>,
    autoCommandAvailable: true,
    stderrHandler: null as null | ((error: { message: string; raw: string }) => void),
    sessionInfoUpdateHandler: null as null | ((update: { title?: string | null }) => void),
    nativeTitle: null as string | null,
    nativeTitleSent: false,
    loadSessionCalls: [] as string[],
    loadSessionError: null as Error | null,
    newSessionCalls: 0,
    /** An error the fake agent throws at its next prompt, after taking the request off stdin. */
    failNextPrompt: null as Error | null,
    takenSignHeld: false,
    /** Lets the fake agent show the sign it was holding. */
    releaseSign: null as null | (() => void),
}))

vi.mock('./utils/grokBackend', () => ({
    createGrokBackend: vi.fn(() => {
        const backend = {
            initialize: vi.fn(async () => {}),
            newSession: vi.fn(async () => {
                harness.newSessionCalls += 1
                return 'grok-new-session'
            }),
            loadSession: vi.fn(async (params: { sessionId: string }) => {
                harness.loadSessionCalls.push(params.sessionId)
                if (harness.loadSessionError) {
                    throw harness.loadSessionError
                }
                return params.sessionId
            }),
            setModel: vi.fn(async (sessionId: string, modelId: string, opts?: { flavor?: string }) => {
                harness.setModels.push({ sessionId, modelId, flavor: opts?.flavor })
                if (modelId === 'grok-b' && harness.deferSetModel) await harness.deferSetModel
            }),
        setMode: vi.fn(async (sessionId: string, modeId: string) => {
            harness.setModes.push({ sessionId, modeId })
        }),
        // Shaped like the real one: the record is the launcher's to make (`shouldSend`), the agent's stdin takes the
        // request (`onSent`), and it shows it has the prompt (`onTaken`) — unless a test holds that sign.
        prompt: vi.fn(async (
            _sessionId: string,
            content: unknown[],
            _onUpdate: unknown,
            options?: { shouldSend?: () => boolean; timing?: { onSent?: () => void; onTaken?: () => void } },
        ): Promise<boolean> => {
            if (options?.shouldSend && !options.shouldSend()) return false
            harness.prompts.push(content)
            options?.timing?.onSent?.()
            // The launcher's own setup commands (`/always-approve off`) carry no prompt of the user's: never failed, never held.
            const setup = (content[0] as { text: string }).text.startsWith('/')
            if (!setup && harness.failNextPrompt) {
                const error = harness.failNextPrompt
                harness.failNextPrompt = null
                throw error
            }
            if (!setup && harness.takenSignHeld) await new Promise<void>(resolve => { harness.releaseSign = resolve })
            options?.timing?.onTaken?.()
            if (harness.nativeTitle !== null && !harness.nativeTitleSent) {
                harness.nativeTitleSent = true
                harness.sessionInfoUpdateHandler?.({ title: harness.nativeTitle })
            }
            if (harness.prompts.length === 1) {
                harness.stderrHandler?.({
                    message: 'status=402 Payment Required model_id=grok-build spending-limit',
                    raw: 'status=402 Payment Required model_id=grok-build spending-limit'
                })
            }
            return true
        }),
        cancelPrompt: vi.fn(async () => {}),
        respondToPermission: vi.fn(async () => {}),
        onStderrError: vi.fn((handler) => { harness.stderrHandler = handler }),
        setSessionInfoUpdateListener: vi.fn((handler) => { harness.sessionInfoUpdateHandler = handler }),
        onPermissionRequest: vi.fn(),
        disconnect: vi.fn(async () => {}),
        getSessionModelsMetadata: vi.fn(() => ({
            availableModels: [{ modelId: 'grok-a' }, { modelId: 'grok-b' }],
            currentModelId: 'grok-a'
        })),
        getThoughtLevelConfigOption: vi.fn(() => ({
            id: 'x.ai/reasoning-effort',
            currentValue: 'low',
            options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }]
        })),
        hasAvailableCommand: vi.fn((_sessionId: string, command: string) => (
            command === 'auto' && harness.autoCommandAvailable
        ))
        }
        harness.backends.push(backend)
        return backend
    }),
    formatGrokError: (error: unknown) => error instanceof Error ? error.message : String(error),
    isGrokBuildAuxiliaryQuotaError: (value: string, activeModel?: string | null) => (
        activeModel !== 'grok-build'
        && value.includes('402 Payment Required')
        && value.includes('model_id=grok-build')
    )
}))

vi.mock('@/codex/utils/buildBerryMcpBridge', () => ({
    buildBerryMcpBridge: vi.fn(async () => ({ server: { stop: () => {} }, mcpServers: {} }))
}))
vi.mock('./utils/permissionHandler', () => ({
    GrokPermissionHandler: class { async cancelAll(): Promise<void> {} }
}))
vi.mock('@/ui/ink/GrokDisplay', () => ({ GrokDisplay: () => null }))
vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() }
}))

import { grokRemoteLauncher, GrokRemoteLauncher } from './grokRemoteLauncher'

function createSession(keepQueueOpen = false) {
    const queue = new MessageQueue2<GrokMode>((mode) => JSON.stringify(mode))
    if (!keepQueueOpen) {
        queue.pushIsolateAndClear('first', { permissionMode: 'default', model: 'grok-a', effort: 'low' })
        queue.push('second', { permissionMode: 'default', model: 'grok-b', effort: 'medium' })
        queue.close()
    }
    const rpcHandlers = new Map<string, () => unknown>()
    const session = {
        setKillHandler: vi.fn(),
        path: '/tmp/grok-test',
        logPath: '/tmp/grok-test/test.log',
        client: {
            rpcHandlerManager: {
                registerHandler(method: string, handler: () => unknown) { rpcHandlers.set(method, handler) }
            },
            updateMetadata: vi.fn(),
            getMetadata: vi.fn(() => null),
            sendAgentMessage: vi.fn(),
            sendSessionEvent: vi.fn(),
            sendClaudeSessionMessage: vi.fn(),
            notePromptWritten: vi.fn(() => true),
            notePromptHeld: vi.fn(),
            emitSteerIndeterminate: vi.fn()
        },
        queue,
        sessionId: null as string | null,
        thinking: false,
        getPermissionMode: () => 'default' as const,
        registerExistingNativeSession(id: string) { session.sessionId = id },
        setModel: vi.fn(),
        setEffort: vi.fn(),
        setPermissionMode: vi.fn(),
        pushKeepAlive: vi.fn(),
        onThinkingChange(thinking: boolean) { session.thinking = thinking },
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn()
    }
    return { session, rpcHandlers }
}

function createPermissionSession(modes: GrokMode['permissionMode'][]) {
    const { session, rpcHandlers } = createSession()
    session.queue.reset()
    modes.forEach((permissionMode, index) => {
        session.queue.push(`permission-${index + 1}`, {
            permissionMode,
            model: 'grok-a',
            effort: 'low'
        })
    })
    session.queue.close()
    return { session, rpcHandlers }
}

describe('grokRemoteLauncher runtime config', () => {


    it.each(['initialize', 'loadSession'] as const)('disconnects during a stalled %s', async (phase) => {
        const { session } = createSession(true)
        session.sessionId = 'resume-me'
        const blocked = Promise.withResolvers<never>()
        void blocked.promise.catch(() => undefined)
        const entered = vi.fn()
        const disconnect = vi.fn(async () => { blocked.reject(new Error('stopped during startup')) })
        const create = vi.mocked(createGrokBackend)
        const factory = create.getMockImplementation()!
        create.mockImplementationOnce((...args) => {
            const backend = factory(...args)
            vi.mocked(backend[phase]).mockImplementation(async () => {
                entered()
                return blocked.promise
            })
            vi.mocked(backend.disconnect).mockImplementation(disconnect)
            return backend
        })
        const running = grokRemoteLauncher(session as never, {})
        const failure = running.catch(() => undefined)
        try {
            await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce())
            const killing = (session.setKillHandler.mock.calls[0][0] as () => Promise<void>)()
            void killing.catch(() => undefined)
            await vi.waitFor(() => expect(disconnect).toHaveBeenCalledOnce(), { timeout: 350 })
            await expect(killing).resolves.toBeUndefined()
            await expect(running).resolves.toBe('exit')
        } finally {
            blocked.reject(new Error('test cleanup'))
            session.queue.close()
            await failure
        }
    })

    it('does not start the backend after a kill during bridge setup', async () => {
        const { session } = createSession(true)
        const bridge = Promise.withResolvers<Awaited<ReturnType<typeof buildBerryMcpBridge>>>()
        vi.mocked(buildBerryMcpBridge).mockReturnValueOnce(bridge.promise)
        const before = vi.mocked(createGrokBackend).mock.calls.length
        const running = grokRemoteLauncher(session as never, {})
        const stop = vi.fn()
        try {
            const killing = (session.setKillHandler.mock.calls[0][0] as () => Promise<void>)()
            bridge.resolve({ server: { stop, url: 'http://localhost' }, mcpServers: {} })
            await killing
            expect(createGrokBackend).toHaveBeenCalledTimes(before)
            expect(stop).toHaveBeenCalledOnce()
            await expect(running).resolves.toBe('exit')
        } finally {
            session.queue.close()
            await running
        }
    })

    it.each(['rejects', 'hangs'] as const)('settles kill when disconnect %s', async (outcome) => {
        const { session } = createSession(true)
        const waiting = vi.spyOn(session.queue, 'waitForMessagesAndGetAsString')
        const running = grokRemoteLauncher(session as never, {})
        const failure = running.catch(() => undefined)
        const disconnect = Promise.withResolvers<void>()
        try {
            await vi.waitFor(() => expect(waiting).toHaveBeenCalled())
            const backend = harness.backends.at(-1)!
            backend.disconnect.mockReturnValue(disconnect.promise)
            const kill = session.setKillHandler.mock.calls[0][0] as () => Promise<void>
            vi.useFakeTimers()
            const settled = vi.fn()
            const killing = kill().then(settled)
            void killing.catch(() => undefined)
            if (outcome === 'rejects') disconnect.reject(new Error('disconnect failed'))
            await vi.advanceTimersByTimeAsync(5_000)
            expect(settled).toHaveBeenCalledOnce()
            expect(backend.disconnect).toHaveBeenCalledOnce()
        } finally {
            vi.useRealTimers()
            disconnect.resolve()
            session.queue.close()
            await failure
        }
    })

    it('ends an active prompt and wins over a pending switch to local', async () => {
        const { session, rpcHandlers } = createSession(true)
        const waiting = vi.spyOn(session.queue, 'waitForMessagesAndGetAsString')
        const running = grokRemoteLauncher(session as never, {})
        const prompt = Promise.withResolvers<void>()
        const settle = vi.spyOn(shutdown, 'settleAcpLauncherShutdown')
        const switching = Promise.withResolvers<void>()
        try {
            await vi.waitFor(() => expect(waiting).toHaveBeenCalled())
            const backend = harness.backends.at(-1)!
            backend.prompt.mockReturnValue(prompt.promise)
            backend.cancelPrompt.mockReturnValueOnce(switching.promise)
            backend.disconnect.mockImplementation(async () => { prompt.reject(new Error('ACP transport closed')) })
            session.queue.push('active', { permissionMode: 'default', model: 'grok-a', effort: 'low' })
            await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledOnce())
            const switchToLocal = rpcHandlers.get(RPC_METHODS.Switch)!
            const switched = switchToLocal()
            const kill = session.setKillHandler.mock.calls[0][0] as () => Promise<void>
            await kill()
            switching.resolve()
            await switched
            // Check the base loop result before launch() applies its final shutdown guard.
            await expect(settle.mock.calls[0][0].running).resolves.toBe('exit')
            await expect(running).resolves.toBe('exit')
            expect(session.sendSessionEvent).not.toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('prompt failed')
            })
        } finally {
            settle.mockRestore()
            switching.resolve()
            prompt.resolve()
            session.queue.close()
            await running
        }
    })

    it('waits for one backend disconnect when killed', async () => {
        const { session } = createSession(true)
        const setKillHandler = vi.spyOn(session, 'setKillHandler')
        const waitForMessage = vi.spyOn(session.queue, 'waitForMessagesAndGetAsString')
        const running = grokRemoteLauncher(session as never, {})
        try {
            await vi.waitFor(() => expect(waitForMessage).toHaveBeenCalled())
            expect(setKillHandler).toHaveBeenCalled()
            const backend = harness.backends.at(-1)!
            await expectAcpKill(setKillHandler.mock.calls[0][0] as () => Promise<void>, vi.mocked(backend.disconnect), running)
        } finally {
            session.queue.close()
            await running
        }
    })
    afterEach(() => {
        harness.setModels = []
        harness.setModes = []
        harness.prompts = []
        harness.stderrHandler = null
        harness.sessionInfoUpdateHandler = null
        harness.nativeTitle = null
        harness.nativeTitleSent = false
        harness.autoCommandAvailable = true
        harness.loadSessionCalls = []
        harness.loadSessionError = null
        harness.newSessionCalls = 0
    })

    it('switches model and effort between turns and exposes session catalogs', async () => {
        const { session, rpcHandlers } = createSession()
        const discovered: unknown[] = []

        await grokRemoteLauncher(session as never, {
            model: 'grok-a',
            effort: 'low',
            onConfigDiscovered: (config) => discovered.push(config)
        })

        expect(discovered).toEqual([{ model: 'grok-a', effort: 'low' }])
        expect(harness.setModels).toEqual([
            { sessionId: 'grok-new-session', modelId: 'grok-b', flavor: 'grok' }
        ])
        expect(harness.setModes).toEqual([
            { sessionId: 'grok-new-session', modeId: 'medium' }
        ])
        expect(harness.prompts).toHaveLength(3)
        expect(session.sendSessionEvent).not.toHaveBeenCalledWith(expect.objectContaining({
            message: expect.stringContaining('402 Payment Required')
        }))
        expect(JSON.stringify(harness.prompts[0])).toContain('/always-approve off')
        expect(JSON.stringify(harness.prompts[1])).toContain('berry_change_title')
        expect(JSON.stringify(harness.prompts[1])).toContain('$name')
        expect(JSON.stringify(harness.prompts[1])).toContain('skill_lookup')
        expect(JSON.stringify(harness.prompts[2])).not.toContain('berry_change_title')
        expect(JSON.stringify(harness.prompts[2])).not.toContain('skill_lookup')
        expect(await rpcHandlers.get('listGrokModels')?.()).toMatchObject({ success: true, currentModelId: 'grok-a' })
        expect(await rpcHandlers.get('listGrokReasoningEffortOptions')?.()).toMatchObject({ success: true, currentValue: 'low' })
    })

    it('does not fall back to newSession when a fork child cannot load its native id', async () => {
        const { session } = createSession()
        session.sessionId = 'grok-forked-native'
        vi.mocked(session.client.getMetadata).mockReturnValue({ forkedFrom: 'parent-session' } as never)
        harness.loadSessionError = new Error('session/load rejected')

        await expect(grokRemoteLauncher(session as never, {
            model: 'grok-a',
            effort: 'low'
        })).rejects.toThrow(/session\/load rejected/)

        expect(harness.loadSessionCalls).toEqual(['grok-forked-native'])
        expect(harness.newSessionCalls).toBe(0)
    })

    it('uses Grok slash commands to enter and leave Auto permission mode without model turns', async () => {
        const { session } = createPermissionSession(['auto', 'default'])

        await grokRemoteLauncher(session as never, { model: 'grok-a', effort: 'low' })

        expect(harness.prompts.map((prompt) => JSON.stringify(prompt))).toEqual([
            expect.stringContaining('/auto'),
            expect.stringContaining('permission-1'),
            expect.stringContaining('/always-approve off'),
            expect.stringContaining('permission-2')
        ])
    })

    it('requeues the hub-ACKed batch when a plain Stop lands during the queued model apply', async () => {
        const queue = new MessageQueue2<GrokMode>((mode) => JSON.stringify(mode))
        queue.push('first', { permissionMode: 'default', model: 'grok-b', effort: 'low' }, 'id-first')
        const rpcHandlers = new Map<string, () => unknown>()
        const session = {
            setKillHandler: vi.fn(),
            path: '/tmp/grok-test',
            logPath: '/tmp/grok-test/test.log',
            client: {
                rpcHandlerManager: {
                    registerHandler(method: string, handler: () => unknown) { rpcHandlers.set(method, handler) }
                },
                updateMetadata: vi.fn(),
                getMetadata: vi.fn(() => null),
                sendAgentMessage: vi.fn(),
                sendSessionEvent: vi.fn(),
                sendClaudeSessionMessage: vi.fn(),
                notePromptWritten: vi.fn(() => true),
                notePromptHeld: vi.fn(),
                emitSteerIndeterminate: vi.fn()
            },
            queue,
            sessionId: null as string | null,
            thinking: false,
            getPermissionMode: () => 'default' as const,
            registerExistingNativeSession(id: string) { session.sessionId = id },
            setModel: vi.fn(),
            setEffort: vi.fn(),
            setPermissionMode: vi.fn(),
            onThinkingChange(thinking: boolean) { session.thinking = thinking },
            sendAgentMessage: vi.fn(),
            sendSessionEvent: vi.fn()
        }
        let releaseModel!: () => void
        harness.deferSetModel = new Promise<void>(resolve => { releaseModel = resolve })
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        const launcher = new GrokRemoteLauncher(session as never, { model: 'grok-a', effort: 'low' })
        const launchPromise = launcher.launch()
        let releaseCancel: (() => void) | undefined
        try {
            await vi.waitFor(() => expect(harness.setModels.some(entry => entry.modelId === 'grok-b')).toBe(true))
            const backend = harness.backends.at(-1)!
            backend.cancelPrompt.mockImplementationOnce(() => new Promise<void>(resolve => { releaseCancel = resolve }))
            const stop = rpcHandlers.get(RPC_METHODS.Abort)!() as Promise<unknown>
            await vi.waitFor(() => expect(releaseCancel).toBeTypeOf('function'))
            releaseModel()
            await new Promise<void>(resolve => setImmediate(resolve))
            await new Promise<void>(resolve => setImmediate(resolve))
            // The permission-mode sync may emit its own synthetic prompt; only
            // the queued user turn counts here (the title instruction prefix
            // is prepended at dispatch).
            const userPrompts = harness.prompts.filter(prompt => (prompt[0] as { text?: string })?.text?.endsWith('first'))
            // The batch was dequeued but never hub-ACKed (the ACK is deferred
            // to the dispatch commit); the Stop must preserve it behind the
            // in-flight teardown instead of dispatching a cancelled turn.
            expect(userPrompts).toHaveLength(0)
            expect(consumed).not.toHaveBeenCalled()
            releaseCancel?.()
            await stop
            await vi.waitFor(() => expect(harness.prompts.filter(prompt => (prompt[0] as { text?: string })?.text?.endsWith('first'))).toHaveLength(1))
            expect(consumed).toHaveBeenCalledExactlyOnceWith(['id-first'])
            queue.close()
            await launchPromise
        } finally {
            releaseModel?.()
            releaseCancel?.()
            queue.close()
            await launchPromise.catch(() => {})
        }
    })

    it('an idle switch teardown does not consume a newly arrived row', async () => {
        const queue = new MessageQueue2<GrokMode>((mode) => JSON.stringify(mode))
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        const rpcHandlers = new Map<string, () => unknown>()
        const session = {
            setKillHandler: vi.fn(),
            path: '/tmp/grok-test',
            logPath: '/tmp/grok-test/test.log',
            client: {
                rpcHandlerManager: {
                    registerHandler(method: string, handler: () => unknown) { rpcHandlers.set(method, handler) }
                },
                updateMetadata: vi.fn(),
                getMetadata: vi.fn(() => null),
                sendAgentMessage: vi.fn(),
                sendSessionEvent: vi.fn(),
                sendClaudeSessionMessage: vi.fn(),
                notePromptWritten: vi.fn(() => true),
                notePromptHeld: vi.fn(),
                emitSteerIndeterminate: vi.fn()
            },
            queue,
            sessionId: null as string | null,
            thinking: false,
            getPermissionMode: () => 'default' as const,
            registerExistingNativeSession(id: string) { session.sessionId = id },
            setModel: vi.fn(),
            setEffort: vi.fn(),
            setPermissionMode: vi.fn(),
            onThinkingChange(thinking: boolean) { session.thinking = thinking },
            sendAgentMessage: vi.fn(),
            sendSessionEvent: vi.fn()
        }
        const launcher = new GrokRemoteLauncher(session as never, { model: 'grok-a', effort: 'low' })
        const launchPromise = launcher.launch().catch((error: unknown) => error)
        let releaseCancel: (() => void) | undefined
        try {
            // Wait until the loop is parked: the Switch handler is registered
            // immediately before the drain loop starts.
            await vi.waitFor(() => expect(rpcHandlers.has(RPC_METHODS.Switch)).toBe(true))
            const backend = harness.backends.at(-1)!
            backend.cancelPrompt.mockImplementationOnce(() => new Promise<void>(resolve => { releaseCancel = resolve }))
            const switchPromise = rpcHandlers.get(RPC_METHODS.Switch)!() as Promise<unknown>
            await vi.waitFor(() => expect(releaseCancel).toBeTypeOf('function'))
            queue.push('late', { permissionMode: 'default', model: 'grok-b', effort: 'low' }, 'late')
            await new Promise<void>(resolve => setImmediate(resolve))
            await new Promise<void>(resolve => setImmediate(resolve))
            // Pre-fix the dequeue signal stayed live during the teardown: the
            // row was dequeued+ACKed and its model applied on the closing
            // backend. The teardown must abort the signal at entry instead.
            expect(consumed).not.toHaveBeenCalled()
            expect(harness.setModels.some(entry => entry.modelId === 'grok-b')).toBe(false)
            releaseCancel?.()
            await switchPromise
            expect(queue.pendingLocalIds()).toEqual([])
            queue.close()
            expect(await launchPromise).toBe('switch')
        } finally {
            releaseCancel?.()
            queue.close()
            await launchPromise.catch(() => {})
        }
    })

    it('forwards ACP native titles while retaining the prompt fallback', async () => {
        harness.nativeTitle = 'Native Grok title'
        const { session } = createSession()

        await grokRemoteLauncher(session as never, { model: 'grok-a', effort: 'low' })

        expect(session.client.sendClaudeSessionMessage).toHaveBeenCalledWith({
            type: 'summary',
            summary: 'Native Grok title',
            leafUuid: expect.any(String)
        })
        expect(JSON.stringify(harness.prompts[1])).toContain('berry_change_title')
    })

    it('rolls Auto back to Default when Grok does not advertise the feature', async () => {
        harness.autoCommandAvailable = false
        const { session } = createPermissionSession(['auto'])
        const rollbacks: string[] = []

        await grokRemoteLauncher(session as never, {
            model: 'grok-a',
            effort: 'low',
            onPermissionModeRollback: (mode) => rollbacks.push(mode)
        })

        expect(rollbacks).toEqual(['default'])
        expect(harness.prompts).toHaveLength(2)
        expect(JSON.stringify(harness.prompts[0])).toContain('/always-approve off')
        expect(session.sendSessionEvent).toHaveBeenCalledWith(expect.objectContaining({
            message: expect.stringContaining('not enabled')
        }))
    })
})

describe('grokRemoteLauncher prompt delivery', () => {
    /** The prompts that are the user's — not the launcher's own setup commands. */
    const userPrompts = (): Array<Array<{ text: string }>> => harness.prompts
        .filter((content) => !(content[0] as { text: string }).text.startsWith('/')) as Array<Array<{ text: string }>>

    function notDispatched(message: string): Error {
        return Object.assign(markAcpIndeterminate(new Error(message)), { [ACP_NOT_DISPATCHED_SYMBOL]: true })
    }

    /** A launcher parked on its queue; the prompt arrives once it is. */
    async function started() {
        const { session } = createSession(true)
        const consumed = vi.fn()
        session.queue.onBatchConsumed = consumed
        const waiting = vi.spyOn(session.queue, 'waitForMessagesAndGetAsString')
        const running = grokRemoteLauncher(session as never, {})
        await vi.waitFor(() => expect(waiting).toHaveBeenCalled())
        session.queue.push('A', { permissionMode: 'default', model: 'grok-a', effort: 'low' }, 'id-a')
        return {
            session, consumed,
            finish: async () => { session.queue.close(); await running }
        }
    }

    beforeEach(() => { harness.prompts = [] })

    afterEach(() => {
        harness.failNextPrompt = null
        harness.takenSignHeld = false
        harness.releaseSign?.()
        harness.releaseSign = null
    })

    it('writes down exactly what goes to Grok and tells the hub "consumed" only once Grok shows it has the prompt', async () => {
        harness.takenSignHeld = true
        const { session, consumed, finish } = await started()
        try {
            await vi.waitFor(() => expect(userPrompts()).toHaveLength(1))
            // The first prompt of a session carries Grok's title instruction: that is the text the agent keeps.
            const sent = userPrompts()[0]![0]
            expect(sent.text).not.toBe('A')
            expect(session.client.notePromptWritten).toHaveBeenCalledExactlyOnceWith(['id-a'], sent.text, undefined, undefined, undefined)
            await new Promise<void>(resolve => setTimeout(resolve, 100))
            expect(consumed).not.toHaveBeenCalled()

            harness.releaseSign?.()
            await vi.waitFor(() => expect(consumed).toHaveBeenCalledExactlyOnceWith(['id-a']))
        } finally {
            await finish()
        }
    })

    it('gives the prompt back when the request never reached Grok, and sends it again by itself with the instruction still attached', async () => {
        harness.failNextPrompt = notDispatched('ACP transport is closed')
        const { session, consumed, finish } = await started()
        try {
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message', message: expect.stringContaining('Grok could not be reached, so the message was not sent')
            }), { timeout: 3000 })
            expect(consumed).not.toHaveBeenCalled()
            expect(session.client.notePromptHeld).toHaveBeenCalledExactlyOnceWith(['id-a'])
            expect(session.queue.pendingLocalIds()).toEqual(['id-a'])

            // Sent again with the same text: the title instruction was never consumed by an agent that never got it.
            await vi.waitFor(() => expect(userPrompts()).toHaveLength(2), { timeout: 4000 })
            expect(userPrompts()[1]![0]!.text).toBe(userPrompts()[0]![0]!.text)
            expect(consumed).toHaveBeenCalledExactlyOnceWith(['id-a'])
            expect(session.sendSessionEvent).not.toHaveBeenCalledWith({ type: 'message', message: expect.stringContaining('prompt failed') })
        } finally {
            await finish()
        }
    })

    it('keeps the prompt as "outcome unknown" and tells the hub when the line failed after a write, before any sign of it', async () => {
        harness.takenSignHeld = true
        harness.failNextPrompt = markAcpIndeterminate(new Error('transport closed'))
        const { session, consumed, finish } = await started()
        try {
            await vi.waitFor(() => expect(session.client.emitSteerIndeterminate).toHaveBeenCalledExactlyOnceWith(['id-a']))
            expect(consumed).not.toHaveBeenCalled()
            expect(session.client.notePromptHeld).not.toHaveBeenCalled()
            expect(session.queue.pendingLocalIds()).toEqual([])
            expect(session.queue.verifyLocalId('id-a')).toBe('unknown')
            await new Promise<void>(resolve => setTimeout(resolve, 1500))
            expect(userPrompts()).toHaveLength(1)
        } finally {
            await finish()
        }
    })

    it("reports Grok's own error for a request it answered as a failed turn, and counts the prompt taken", async () => {
        harness.failNextPrompt = Object.assign(new Error('rate limited'), { code: -32000 })
        const { session, consumed, finish } = await started()
        try {
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message', message: 'Grok prompt failed: rate limited'
            }))
            expect(consumed).toHaveBeenCalledExactlyOnceWith(['id-a'])
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
        } finally {
            await finish()
        }
    })
})
