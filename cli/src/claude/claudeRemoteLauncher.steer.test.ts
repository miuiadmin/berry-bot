import { afterEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@berry/protocol/rpcMethods'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { EnhancedMode } from './loop'

// Drives the launcher's steer-queued-message RPC against a scripted
// claudeRemote(): one plain turn that exposes a steer target until the test
// ends it, mirroring how the real stream opens/closes the target.
const harness = vi.hoisted(() => ({
    steered: [] as string[],
    steerUuids: [] as string[],
    deliveries: [] as Array<(delivered: boolean) => void>,
    endTurn: null as (() => void) | null,
    signal: null as AbortSignal | null,
    /** Says the agent took the turn's prompt; set by the mock once there is one to take. */
    acceptInput: null as (() => void) | null,
    denyPendingForSteer: vi.fn()
}))

vi.mock('./claudeRemote', () => ({
    claudeRemote: async (opts: any) => {
        const initial = await opts.nextMessage()
        if (!initial) return
        harness.signal = opts.signal
        // The agent's receipt for the prompt (its echo of what it was sent) comes when a test says it does.
        harness.acceptInput = () => opts.onInputAccepted('native-uuid-first')
        let open = true
        opts.onSteerTargetChange({
            steer: (message: string) => {
                if (!open) return null
                const uuid = `steer-uuid-${harness.steered.length + 1}`
                harness.steered.push(message)
                harness.steerUuids.push(uuid)
                return { uuid, delivered: new Promise<boolean>((resolve) => harness.deliveries.push(resolve)) }
            }
        })
        await new Promise<void>((resolve) => {
            harness.endTurn = resolve
            opts.signal.addEventListener('abort', () => resolve(), { once: true })
        })
        open = false
        opts.onSteerTargetChange(null)
        for (const resolve of harness.deliveries.splice(0)) resolve(false)
    }
}))

vi.mock('./utils/permissionHandler', () => ({
    PermissionHandler: class {
        setOnPermissionRequest(): void {}
        getResponses(): Map<string, unknown> { return new Map() }
        onMessage(): void {}
        handleToolCall = async () => ({ behavior: 'allow', updatedInput: {} })
        reset(): void {}
        isAborted(): boolean { return false }
        handleModeChange(): void {}
        denyPendingForSteer = harness.denyPendingForSteer
    }
}))

vi.mock('./utils/sdkToLogConverter', () => ({
    SDKToLogConverter: class {
        currentContextWindow(): undefined { return undefined }
        updateSessionId(): void {}
        resetParentChain(): void {}
        convert(): null { return null }
        convertSidechainUserMessage(): null { return null }
        updateSelectedModel(): void {}
        generateInterruptedToolResult(): null { return null }
    }
}))

vi.mock('./utils/OutgoingMessageQueue', () => ({
    OutgoingMessageQueue: class {
        releaseToolCall(): void {}
        enqueue(): void {}
        async flush(): Promise<void> {}
        destroy(): void {}
    }
}))

import { claudeRemoteLauncher } from './claudeRemoteLauncher'
import { Session } from './session'

type Handler = (payload?: unknown) => unknown

function createClientStub() {
    const rpcHandlers = new Map<string, Handler>()
    let agentState: Record<string, unknown> = {}
    let metadata: Record<string, any> = {}
    return {
        rpcHandlerManager: {
            registerHandler: (method: string, handler: Handler) => {
                rpcHandlers.set(method, handler)
            }
        },
        rpcHandlers,
        agentState: () => agentState,
        keepAlive: () => {},
        getMetadata: () => metadata,
        updateMetadata: (mutator: (current: any) => any) => { metadata = mutator(metadata) },
        updateAgentState: (mutator: (state: any) => any) => { agentState = mutator(agentState) },
        emitMessagesConsumed: vi.fn(),
        notePromptWritten: () => true,
        notePromptNativeId: vi.fn(),
        notePromptSession: vi.fn(),
        emitSteerIndeterminate: vi.fn(),
        setSteerDeliveryState: vi.fn(async () => true),
        requestSteerDeliveryState: vi.fn(async (): Promise<'confirmed' | 'denied' | 'unknown'> => 'confirmed'),
        restoreSteerDelivery: vi.fn(async (): Promise<'confirmed' | 'denied' | 'unknown'> => 'confirmed'),
        sendClaudeSessionMessage: () => {},
        sendSessionEvent: (_event: unknown) => {},
        sendAgentMessage: vi.fn(),
        notePendingHubPromptEcho: vi.fn(),
        discardPendingHubPromptEcho: vi.fn(),
        discardPendingHubPromptEchoText: () => {}
    }
}

const DEFAULT_MODE: EnhancedMode = { permissionMode: 'default' }

async function startTurn() {
    harness.acceptInput = null
    const client = createClientStub()
    const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode))
    const session = new Session({
        api: {} as any,
        client: client as any,
        path: '/tmp/test',
        logPath: '/tmp/test.log',
        sessionId: null,
        claudeEnvVars: {},
        claudeArgs: [],
        mcpServers: {},
        messageQueue: queue,
        onModeChange: () => {},
        allowedTools: [],
        mode: 'remote',
        startedBy: 'runner',
        startingMode: 'remote',
        hookSettingsPath: '/tmp/hook.json',
        permissionMode: 'default'
    })
    const onNativeInputSubmitted = vi.fn()
    session.onNativeInputSubmitted = onNativeInputSubmitted
    queue.push('Run the tests', DEFAULT_MODE, 'first')
    const launched = claudeRemoteLauncher(session as any)
    await vi.waitFor(() => expect(client.agentState().steeringActive).toBe(true))
    const steer = (localId: string) => client.rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId })
    const stop = async () => {
        client.rpcHandlers.get(RPC_METHODS.Switch)?.()
        await launched
        session.stopKeepAlive()
    }
    return { client, queue, steer, stop, onNativeInputSubmitted }
}

describe('claudeRemoteLauncher steer', () => {
    afterEach(() => {
        harness.steered = []
        harness.steerUuids = []
        harness.deliveries = []
        harness.endTurn = null
        harness.signal = null
        harness.denyPendingForSteer.mockClear()
    })

    it('writes the queued row into the running turn and acks it once Claude picks it up', async () => {
        const { client, queue, steer, stop, onNativeInputSubmitted } = await startTurn()
        try {
            queue.push('Also run lint', DEFAULT_MODE, 'steer-1')

            await expect(steer('steer-1')).resolves.toEqual({ steered: true })
            expect(harness.steered).toEqual(['Also run lint'])
            expect(harness.denyPendingForSteer).toHaveBeenCalledOnce()
            expect(client.requestSteerDeliveryState).toHaveBeenCalledWith(['steer-1'], 'dispatching')
            expect(client.notePendingHubPromptEcho).toHaveBeenCalledWith('Also run lint', ['steer-1'])
            expect(queue.size()).toBe(0)
            expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-1'], { steered: true })
            expect(client.getMetadata().conversationHistoryPoints).toBeUndefined()
            expect(onNativeInputSubmitted).not.toHaveBeenCalled()

            harness.deliveries[0]!(true)
            await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true }))
            expect(queue.cancelByLocalId('steer-1')).toBe('consumed')
            expect(client.getMetadata().conversationHistoryPoints).toEqual({ 'steer-1': true })
            expect(client.getMetadata().conversationHistoryEntryIds).toEqual({ 'steer-1': harness.steerUuids[0] })
            expect(onNativeInputSubmitted).toHaveBeenCalledWith(harness.steerUuids[0])
        } finally {
            await stop()
        }
    })

    it('rejects rows that cannot join the active turn and keeps them queued', async () => {
        const { queue, steer, stop } = await startTurn()
        try {
            queue.push('Plan it instead', { permissionMode: 'plan' }, 'other-mode')
            queue.pushIsolated('/compact', DEFAULT_MODE, 'command')

            await expect(steer('other-mode')).resolves.toEqual({
                steered: false,
                error: 'Queued message mode differs from the active turn'
            })
            await expect(steer('command')).resolves.toEqual({
                steered: false,
                error: 'Control commands cannot be steered'
            })
            await expect(steer('missing')).resolves.toEqual({ steered: false, error: 'Message not in queue' })
            expect(harness.steered).toEqual([])
            expect(harness.denyPendingForSteer).not.toHaveBeenCalled()
            expect(queue.pendingLocalIds()).toEqual(['other-mode', 'command'])
        } finally {
            await stop()
        }
    })

    it('reports no steerable turn once the turn has ended', async () => {
        const { client, queue, steer, stop } = await startTurn()
        try {
            harness.endTurn!()
            await vi.waitFor(() => expect(client.agentState().steeringActive).toBe(false))
            queue.push('Late', DEFAULT_MODE, 'late')
            await expect(steer('late')).resolves.toEqual({ steered: false, error: 'No active steerable turn' })
        } finally {
            await stop()
        }
    })

    it('requeues a steer Claude never picked up when the process exits on its own', async () => {
        const { client, queue, steer, stop, onNativeInputSubmitted } = await startTurn()
        try {
            queue.push('Also run lint', DEFAULT_MODE, 'steer-1')
            await expect(steer('steer-1')).resolves.toEqual({ steered: true })

            harness.deliveries[0]!(false)
            await vi.waitFor(() => expect(client.restoreSteerDelivery).toHaveBeenCalledWith(['steer-1']))
            expect(queue.pendingLocalIds()).toContain('steer-1')
            expect(client.discardPendingHubPromptEcho).toHaveBeenCalledWith('steer-1')
            expect(client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(client.getMetadata().conversationHistoryPoints).toBeUndefined()
            expect(client.getMetadata().conversationHistoryEntryIds).toBeUndefined()
            expect(onNativeInputSubmitted).not.toHaveBeenCalled()
        } finally {
            await stop()
        }
    })

    it('closes a sent prompt as taken when a person stops the run before the agent has echoed it', async () => {
        // A Stop is the person's word that this prompt is not to run. It must not come back as a waiting prompt.
        const { client, stop } = await startTurn()
        try {
            await client.rpcHandlers.get(RPC_METHODS.Abort)!()
            await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['first']))
        } finally {
            await stop()
        }
    })

    it('puts a sent prompt back when the launcher leaves before the agent has echoed it', async () => {
        const { client, queue, stop } = await startTurn()
        try {
            await stop()
            expect(client.emitMessagesConsumed).not.toHaveBeenCalled()
            expect(queue.cancelByLocalId('first')).toBe(true)
        } finally {
            // Nothing left to stop: the launcher has already left.
        }
    })

    it('holds an unacknowledged steer for explicit resolution after an abort', async () => {
        const { client, queue, steer, stop, onNativeInputSubmitted } = await startTurn()
        try {
            queue.push('Also run lint', DEFAULT_MODE, 'steer-1')
            await expect(steer('steer-1')).resolves.toEqual({ steered: true })

            await client.rpcHandlers.get(RPC_METHODS.Abort)!()
            await vi.waitFor(() => expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']))
            expect(queue.pendingLocalIds()).not.toContain('steer-1')
            expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-1'], { steered: true })
            expect(client.getMetadata().conversationHistoryPoints).toBeUndefined()
            expect(client.getMetadata().conversationHistoryEntryIds).toBeUndefined()
            expect(onNativeInputSubmitted).not.toHaveBeenCalled()
        } finally {
            await stop()
        }
    })

    it('keeps a dequeued prompt in flight until the agent\'s receipt for it is heard, and acknowledges it then', async () => {
        const { client, queue, stop } = await startTurn()
        try {
            // Sent, and the agent has not said it took it: the hub is told nothing yet, and the row is this process's.
            expect(client.emitMessagesConsumed).not.toHaveBeenCalled()
            expect(queue.cancelByLocalId('first')).toBe('in-flight')
            harness.acceptInput?.()
            expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['first'])
            expect(queue.cancelByLocalId('first')).toBe(false)
        } finally {
            await stop()
        }
    })

    it('leaves the row waiting and unmarked when the hub does not answer the dispatch', async () => {
        const { client, queue, steer, stop } = await startTurn()
        try {
            client.requestSteerDeliveryState.mockResolvedValueOnce('unknown')
            queue.push('Also run lint', DEFAULT_MODE, 'steer-1')

            await expect(steer('steer-1')).resolves.toEqual({ steered: false, error: 'Hub unreachable; the message stays queued' })
            expect(harness.steered).toEqual([])
            expect(client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(client.notePendingHubPromptEcho).not.toHaveBeenCalledWith('Also run lint', ['steer-1'])
            expect(queue.pendingLocalIds()).toContain('steer-1')
            expect(queue.size()).toBe(1)
            expect(client.restoreSteerDelivery).toHaveBeenCalledWith(['steer-1'])
        } finally {
            await stop()
        }
    })

    it('still holds the row as indeterminate when the hub refuses to record the dispatch', async () => {
        const { client, queue, steer, stop } = await startTurn()
        try {
            client.requestSteerDeliveryState.mockResolvedValueOnce('denied')
            queue.push('Also run lint', DEFAULT_MODE, 'steer-1')

            await expect(steer('steer-1')).resolves.toEqual({ steered: false, error: 'Steer state is indeterminate' })
            expect(harness.steered).toEqual([])
            expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1'])
            expect(queue.pendingLocalIds()).not.toContain('steer-1')
            expect(queue.size()).toBe(0)
            expect(client.restoreSteerDelivery).not.toHaveBeenCalled()
        } finally {
            await stop()
        }
    })
})
