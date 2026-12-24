import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from './types'
import type { SessionBootstrapInfo } from './api'
import { resetPeerToolsForTests } from '@/modules/common/peerTools'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import type { OpenCodeRewindOperation } from '@berry/protocol/schemas'
import type { OpenCodeRewindReport } from '@berry/protocol/apiTypes'
import { OpenCodeRewind, OpenCodeRuntimeGate } from '../opencode/rewind'
import { MessageQueue2 } from '../utils/MessageQueue2'
import { getProcessStartMarker } from '../utils/process'

const socketHarness = vi.hoisted(() => ({
    sockets: [] as Array<{
        url: string
        options: Record<string, unknown>
        connected: boolean
        id: string
        connectCalls: number
        connectImmediately: boolean
        closed: boolean
        emitted: Array<{ event: string; args: unknown[] }>
        listeners: Map<string, Array<(...args: any[]) => void>>
        trigger: (event: string, ...args: any[]) => void
        triggerConnect: () => void
        triggerConnectError: () => void
        timeoutEmits: Array<{ event: string; ms: number }>
        ackEmits: Array<{ event: string; ms: number; args: unknown[] }>
        emitWithAckImpl: (event: string, ...args: unknown[]) => Promise<unknown>
    }>
}))

const axiosHarness = vi.hoisted(() => ({
    get: vi.fn(),
    post: vi.fn()
}))

vi.mock('socket.io-client', () => ({
    io: (url: string, options: Record<string, unknown> = {}) => {
        const state: (typeof socketHarness.sockets)[number] = {
            url,
            options,
            connected: false,
            id: `test-socket-${socketHarness.sockets.length}`,
            connectCalls: 0,
            connectImmediately: true,
            closed: false,
            emitted: [] as Array<{ event: string; args: unknown[] }>,
            listeners: new Map<string, Array<(...args: any[]) => void>>(),
            trigger: () => {},
            triggerConnect: () => {},
            triggerConnectError: () => {},
            timeoutEmits: [] as Array<{ event: string; ms: number }>,
            ackEmits: [] as Array<{ event: string; ms: number; args: unknown[] }>,
            emitWithAckImpl: async () => ({})
        }
        state.trigger = (event: string, ...args: any[]) => {
            for (const listener of state.listeners.get(event) ?? []) {
                listener(...args)
            }
        }
        const triggerConnect = () => {
            state.connected = true
            state.trigger('connect')
        }
        state.triggerConnect = triggerConnect
        state.triggerConnectError = () => {
            state.trigger('connect_error', new Error('connect failed'))
        }
        const socket = {
            get id() { return state.connected ? state.id : undefined },
            get connected() {
                return state.connected
            },
            on: (event: string, listener: (...args: any[]) => void) => {
                const listeners = state.listeners.get(event) ?? []
                listeners.push(listener)
                state.listeners.set(event, listeners)
                return socket
            },
            off: (event: string, listener: (...args: any[]) => void) => {
                const listeners = state.listeners.get(event) ?? []
                state.listeners.set(event, listeners.filter((candidate) => candidate !== listener))
                return socket
            },
            emit: (event: string, ...args: unknown[]) => {
                state.emitted.push({ event, args })
                return socket
            },
            emitWithAck: async (event: string, ...args: unknown[]) => state.emitWithAckImpl(event, ...args),
            timeout: (ms: number) => ({
                emitWithAck: async (event: string, ...args: unknown[]) => {
                    state.timeoutEmits.push({ event, ms })
                    state.ackEmits.push({ event, ms, args })
                    let timer: ReturnType<typeof setTimeout> | undefined
                    try {
                        return await Promise.race([
                            state.emitWithAckImpl(event, ...args),
                            new Promise<never>((_, reject) => {
                                timer = setTimeout(() => reject(new Error('operation has timed out')), ms)
                            })
                        ])
                    } finally {
                        if (timer !== undefined) {
                            clearTimeout(timer)
                        }
                    }
                }
            }),
            connect: () => {
                state.connectCalls += 1
                if (state.connectImmediately) {
                    triggerConnect()
                }
                return socket
            },
            disconnect: () => {
                state.connected = false
                return socket
            },
            close: () => {
                state.connected = false
                state.closed = true
                return socket
            },
            removeAllListeners: () => {
                state.listeners.clear()
                return socket
            }
        }
        Object.assign(socket, {
            volatile: socket,
            io: { opts: { reconnection: true } }
        })
        socketHarness.sockets.push(state)
        return socket
    }
}))

vi.mock('axios', () => ({
    default: {
        get: axiosHarness.get,
        post: axiosHarness.post,
        isAxiosError: (error: unknown) => (
            typeof error === 'object'
            && error !== null
            && 'isAxiosError' in error
            && error.isAxiosError === true
        )
    }
}))

import {
    ApiSessionClient,
    BACKFILL_MAX_RETRIES,
    BACKFILL_RETRY_DELAYS_MS,
    REBUILD_SOCKET_WAKE_COOLDOWN_MS,
    computeReconnectSyncJitterMs,
    isExternalUserMessage,
    IncomingMessageFilter,
    parseRetryAfterMs,
} from './apiSession'
import { RPC_METHODS } from '@berry/protocol/rpcMethods'
import { dispatchDigest } from './dispatchJournal'
import { AGENT_ABSENT_GRACE_MS, type AgentRecord } from './deliveryEvidence'
import { HELD_LOCAL_IDS_LIMIT } from './keepAlive'
import { registerSessionConfigRpc } from '@/agent/sessionConfigRpc'

beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
})

afterEach(() => {
    vi.restoreAllMocks()
})

function createSession(overrides: Partial<Session> = {}): Session {
    return {
        id: '11111111-1111-4111-8111-111111111111',
        namespace: 'pending',
        seq: 0,
        createdAt: 1,
        updatedAt: 1,
        active: false,
        activeAt: 1,
        metadata: null,
        metadataVersion: 0,
        agentState: { controlledByUser: false },
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 1,
        todos: [],
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        permissionMode: undefined,
        collaborationMode: undefined,
        ...overrides
    }
}

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((promiseResolve, promiseReject) => {
        resolve = promiseResolve
        reject = promiseReject
    })
    return { promise, resolve, reject }
}

function triggerIncomingUserMessage(
    socket: (typeof socketHarness.sockets)[number],
    message: {
        id?: string
        seq: number
        text: string
        sentFrom: 'cli' | 'webapp' | 'telegram-bot'
    }
): void {
    socket.trigger('update', {
        body: {
            t: 'new-message',
            message: {
                id: message.id,
                seq: message.seq,
                localId: null,
                content: {
                    role: 'user',
                    content: {
                        type: 'text',
                        text: message.text
                    },
                    meta: {
                        sentFrom: message.sentFrom
                    }
                }
            }
        }
    })
}

describe('ApiSessionClient peer-tools snapshot (#2056)', () => {
    const originalEnv = process.env.BERRY_DISABLE_PEER_TOOLS

    afterEach(() => {
        if (originalEnv === undefined) {
            delete process.env.BERRY_DISABLE_PEER_TOOLS
        } else {
            process.env.BERRY_DISABLE_PEER_TOOLS = originalEnv
        }
        resetPeerToolsForTests()
    })

    it('captures the create-time preference from the bootstrap row', () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', { ...createSession(), peerToolsDisabled: true } as SessionBootstrapInfo)
        expect(client.peerToolsDisabled).toBe(true)
        client.close()
    })

    it('stays undefined when an older hub does not send the preference', () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession())
        expect(client.peerToolsDisabled).toBeUndefined()
        client.close()
    })

    it('adopts the snapshot when a pending session lazy-materializes', async () => {
        socketHarness.sockets.length = 0
        const materialize = vi.fn(async () => createSession({ namespace: 'default' }))
        const client = new ApiSessionClient('token', createSession(), { materialize })
        client.sendUserMessage('hello')
        expect(await client.materialize()).toBe(true)
        expect(client.peerToolsDisabled).toBeUndefined()
        client.close()

        socketHarness.sockets.length = 0
        const materializeDisabled = vi.fn(async () => ({ ...createSession({ namespace: 'default' }), peerToolsDisabled: true } as SessionBootstrapInfo))
        const adopted = new ApiSessionClient('token', createSession(), { materialize: materializeDisabled })
        adopted.sendUserMessage('hello')
        expect(await adopted.materialize()).toBe(true)
        expect(adopted.peerToolsDisabled).toBe(true)
        adopted.close()
    })

    it('resolves the snapshot through the machine env at capture time (both directions)', () => {
        socketHarness.sockets.length = 0
        delete process.env.BERRY_DISABLE_PEER_TOOLS
        const faithful = new ApiSessionClient('token', { ...createSession(), peerToolsDisabled: true } as SessionBootstrapInfo)
        expect(faithful.peerToolsDisabled).toBe(true)
        faithful.close()

        socketHarness.sockets.length = 0
        // A non-empty deploy override must beat the hub value in BOTH
        // directions at capture, so the stored snapshot never flips later
        // with the process-wide module value (#2056 round 2).
        process.env.BERRY_DISABLE_PEER_TOOLS = '1'
        const machineWinsDisable = new ApiSessionClient('token', { ...createSession(), peerToolsDisabled: false } as SessionBootstrapInfo)
        expect(machineWinsDisable.peerToolsDisabled).toBe(true)
        machineWinsDisable.close()

        socketHarness.sockets.length = 0
        process.env.BERRY_DISABLE_PEER_TOOLS = '0'
        const machineWinsEnable = new ApiSessionClient('token', { ...createSession(), peerToolsDisabled: true } as SessionBootstrapInfo)
        expect(machineWinsEnable.peerToolsDisabled).toBe(false)
        machineWinsEnable.close()
    })

    it('resolves the adopted snapshot through the machine env too (lazy materialization)', async () => {
        socketHarness.sockets.length = 0
        process.env.BERRY_DISABLE_PEER_TOOLS = '0'
        const materializeDisabled = vi.fn(async () => ({ ...createSession({ namespace: 'default' }), peerToolsDisabled: true } as SessionBootstrapInfo))
        const adopted = new ApiSessionClient('token', createSession(), { materialize: materializeDisabled })
        adopted.sendUserMessage('hello')
        expect(await adopted.materialize()).toBe(true)
        expect(adopted.peerToolsDisabled).toBe(false)
        adopted.close()
    })
})

describe('ApiSessionClient input buffered during initialization', () => {
    function message(text: string, localId: string, seq: number) {
        return {
            id: `message-${seq}`, seq, localId,
            content: { role: 'user', content: { type: 'text', text }, meta: { sentFrom: 'webapp' } },
        }
    }

    it.each([false, true])('cancels buffered input before a user-message handler is ready (callback=%s)', async (withCallback) => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const socket = socketHarness.sockets[0]!
        const update = socket.listeners.get('update')![0]!
        const cancel = vi.fn(() => false)
        if (withCallback) client.onCancelQueuedMessage(cancel)
        await update({ body: { t: 'new-message', message: message('cancel me', 'local-1', 1) } })
        await update({ body: { t: 'new-message', message: message('keep me', 'local-2', 2) } })
        const ack = vi.fn()

        await update({ body: { t: 'cancel-queued-message', localId: 'local-1' } }, ack)
        expect(ack).toHaveBeenCalledWith({ removed: true, inFlight: false, indeterminate: false, consumed: false })
        expect(cancel).not.toHaveBeenCalled()
        const onMessage = vi.fn()
        client.onUserMessage(onMessage)
        expect(onMessage).toHaveBeenCalledTimes(1)
        expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ content: { type: 'text', text: 'keep me' } }), 'local-2')
        client.close()
    })

    it('accepts the hub replay of a row it saw before but no longer holds, and keeps dropping a held one', async () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const socket = socketHarness.sockets[0]!
        const update = socket.listeners.get('update')![0]!
        const onMessage = vi.fn()
        client.onUserMessage(onMessage)
        await update({ body: { t: 'new-message', message: message('once', 'local-1', 1) } })
        expect(onMessage).toHaveBeenCalledTimes(1)

        // The batch was released without an ACK (a DSH turn that failed before dispatch): the queue's own verifier
        // proves this process does not hold it, so the hub's replay is the delivery, not a duplicate.
        client.setDeliveryVerifier(() => ({ 'local-1': 'absent' }))
        await update({ body: { t: 'new-message', message: message('once', 'local-1', 1) } })
        expect(onMessage).toHaveBeenCalledTimes(2)

        // Held (still in the queue) and unknown (memory rolled over) stay deduped — no double delivery.
        client.setDeliveryVerifier(() => ({ 'local-1': 'held' }))
        await update({ body: { t: 'new-message', message: message('once', 'local-1', 1) } })
        expect(onMessage).toHaveBeenCalledTimes(2)
        client.setDeliveryVerifier(() => ({ 'local-1': 'unknown' }))
        await update({ body: { t: 'new-message', message: message('once', 'local-1', 1) } })
        expect(onMessage).toHaveBeenCalledTimes(2)
        client.close()
    })

    it('forgets by localId the hub message id it was accepted under, so the hub replay is delivered again', async () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const socket = socketHarness.sockets[0]!
        const update = socket.listeners.get('update')![0]!
        const onMessage = vi.fn()
        client.onUserMessage(onMessage)
        await update({ body: { t: 'new-message', message: message('released', 'local-1', 1) } })
        expect(onMessage).toHaveBeenCalledTimes(1)
        // A released batch: the queue only knows the localId. That has to clear the dedup entry keyed by message.id.
        client.forgetIncomingMessages(['local-1'])
        await update({ body: { t: 'new-message', message: message('released', 'local-1', 1) } })
        expect(onMessage).toHaveBeenCalledTimes(2)
        client.close()
    })

    it.each([false, true])('replaces buffered input on retry without flushing twice (callback=%s)', async (withCallback) => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const socket = socketHarness.sockets[0]!
        const update = socket.listeners.get('update')![0]!
        const cancel = vi.fn(() => 'consumed' as const)
        if (withCallback) client.onCancelQueuedMessage(cancel)
        await update({ body: { t: 'new-message', message: message('original', 'local-1', 1) } })
        const ack = vi.fn()
        await update({ body: { t: 'retry-queued-message', localId: 'local-1', message: message('replacement', 'local-1', 1) } }, ack)
        expect(ack).toHaveBeenCalledWith({ removed: false, accepted: true })
        expect(cancel).not.toHaveBeenCalled()
        const onMessage = vi.fn()
        client.onUserMessage(onMessage)
        expect(onMessage).toHaveBeenCalledTimes(1)
        expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ content: { type: 'text', text: 'replacement' } }), 'local-1')
        client.close()
    })

    it.each(['confirm-after-reset', 'denied', 'timeout', 'new-connection', 'ordinary', 'partial'] as const)(
        'only dispatches after a positive ACK for every DSH row (%s)', async (scenario) => {
            socketHarness.sockets.length = 0
            const client = new ApiSessionClient('token', createSession({ metadata: { path: '/tmp/work', host: 'local', flavor: 'dsh' } }))
            const socket = socketHarness.sockets[0]!
            const update = socket.listeners.get('update')![0]!
            try {
                if (scenario !== 'ordinary' && scenario !== 'partial') {
                    const ack = vi.fn()
                    await update({ body: { t: 'retry-queued-message', localId: 'local-1', message: message('retry', 'local-1', 1) } }, ack)
                    expect(ack).toHaveBeenCalledWith({ removed: false, accepted: true })
                }
                if (scenario === 'new-connection') socket.id = 'replacement-socket'
                let attempts = 0
                socket.emitWithAckImpl = async (_event, payload) => {
                    const ids = (payload as { localIds: string[] }).localIds
                    expect(ids).toHaveLength(1)
                    if (scenario === 'timeout') throw new Error('connection timed out')
                    if (scenario === 'partial') return { ok: ids[0] === 'local-2' }
                    attempts++
                    return { ok: scenario === 'confirm-after-reset' && attempts === 2 }
                }
                expect(await client.reserveDshPromptDelivery(scenario === 'partial' ? ['local-1', 'local-2'] : ['local-1']))
                    .toBe(scenario === 'confirm-after-reset')
                const resets = socket.emitted.filter(({ event }) => event === 'messages-indeterminate')
                expect(resets).toHaveLength(scenario === 'confirm-after-reset' || scenario === 'denied' ? 1 : 0)
                expect(attempts).toBe(scenario === 'partial' || scenario === 'timeout' ? 0
                    : scenario === 'confirm-after-reset' || scenario === 'denied' ? 2 : 1)
            } finally {
                client.close()
            }
        }
    )

    it.each([false, true])('gates forced localId reuse on the before-reuse callback (allow=%s)', async (allow) => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const socket = socketHarness.sockets[0]!
        const update = socket.listeners.get('update')![0]!
        const gate = vi.fn(async () => allow)
        client.onBeforeReuseLocalId(gate)
        await update({ body: { t: 'new-message', message: message('original', 'local-1', 1) } })
        const ack = vi.fn()
        await update({ body: { t: 'retry-queued-message', localId: 'local-1', message: message('replacement', 'local-1', 1) } }, ack)
        // The gate always runs before the localId is reused, and its verdict
        // decides whether the forced copy is admitted.
        expect(gate).toHaveBeenCalledWith('local-1')
        expect(ack).toHaveBeenCalledWith({ removed: false, accepted: allow })
        const onMessage = vi.fn()
        client.onUserMessage(onMessage)
        if (allow) {
            expect(onMessage).toHaveBeenCalledTimes(1)
            expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ content: { type: 'text', text: 'replacement' } }), 'local-1')
        } else {
            // The buffered original was cancelled and the replacement was
            // refused: nothing flushes. The hub keeps the row queued.
            expect(onMessage).not.toHaveBeenCalled()
        }
        client.close()
    })

    it('skips the before-reuse gate when the cancel already reported the row consumed', async () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const socket = socketHarness.sockets[0]!
        const update = socket.listeners.get('update')![0]!
        const gate = vi.fn(async () => true)
        client.onCancelQueuedMessage(() => 'consumed' as const)
        client.onBeforeReuseLocalId(gate)
        // Nothing buffered under local-1, so the cancel reaches the flavor
        // callback, which reports the row as already consumed.
        const ack = vi.fn()
        await update({ body: { t: 'retry-queued-message', localId: 'local-1', message: message('replacement', 'local-1', 1) } }, ack)
        expect(ack).toHaveBeenCalledWith({ removed: false, accepted: false, consumed: true })
        expect(gate).not.toHaveBeenCalled()
        client.close()
    })

    it('keeps the invalidation alive for an overlapping retry on the same localId', async () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const socket = socketHarness.sockets[0]!
        const update = socket.listeners.get('update')![0]!
        let releaseGate!: () => void
        const gatePromise = new Promise<boolean>((resolve) => {
            releaseGate = () => resolve(true)
        })
        const gate = vi.fn(() => gatePromise)
        client.onBeforeReuseLocalId(gate)
        const firstAck = vi.fn()
        const firstDone = update({ body: { t: 'retry-queued-message', localId: 'local-1', message: message('one', 'local-1', 1) } }, firstAck)
        const secondAck = vi.fn()
        const secondDone = update({ body: { t: 'retry-queued-message', localId: 'local-1', message: message('two', 'local-1', 1) } }, secondAck)
        // Cancel while BOTH gates are pending.
        const cancelAck = vi.fn()
        await update({ body: { t: 'cancel-queued-message', localId: 'local-1' } }, cancelAck)
        releaseGate()
        await Promise.all([firstDone, secondDone])
        // The invalidation outlives the first gate's cleanup: neither
        // overlapping retry may dispatch the cancelled prompt.
        expect(firstAck).toHaveBeenCalledWith({ removed: false, accepted: false })
        expect(secondAck).toHaveBeenCalledWith({ removed: false, accepted: false })
        const onMessage = vi.fn()
        client.onUserMessage(onMessage)
        expect(onMessage).not.toHaveBeenCalled()
        client.close()
    })

    it('a cancel landing while the reuse gate is in flight invalidates the forced retry', async () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const socket = socketHarness.sockets[0]!
        const update = socket.listeners.get('update')![0]!
        let releaseGate!: () => void
        const gate = vi.fn(() => new Promise<boolean>((resolve) => {
            releaseGate = () => resolve(true)
        }))
        client.onBeforeReuseLocalId(gate)
        const retryAck = vi.fn()
        const retryDone = update({ body: { t: 'retry-queued-message', localId: 'local-1', message: message('replacement', 'local-1', 1) } }, retryAck)
        // The gate is pending; the user cancels the row in that window.
        const cancelAck = vi.fn()
        await update({ body: { t: 'cancel-queued-message', localId: 'local-1' } }, cancelAck)
        expect(cancelAck).toHaveBeenCalled()
        releaseGate()
        await retryDone
        // The gate allowed the reuse, but the cancel invalidated it: nothing
        // dispatches and the hub keeps the row queued.
        expect(retryAck).toHaveBeenCalledWith({ removed: false, accepted: false })
        const onMessage = vi.fn()
        client.onUserMessage(onMessage)
        expect(onMessage).not.toHaveBeenCalled()
        client.close()
    })

    it.each(['in-flight', 'consumed', 'indeterminate'] as const)('keeps %s cancellation semantics after input leaves the buffer', async (result) => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const update = socketHarness.sockets[0]!.listeners.get('update')![0]!
        const cancel = vi.fn(async () => result)
        client.onCancelQueuedMessage(cancel)
        const ack = vi.fn()
        await update({ body: { t: 'cancel-queued-message', localId: 'local-1' } }, ack)
        expect(cancel).toHaveBeenCalledWith('local-1')
        expect(ack).toHaveBeenCalledWith({
            removed: false, inFlight: result === 'in-flight', indeterminate: result === 'indeterminate', consumed: result === 'consumed',
        })
        client.close()
    })
})

describe('ApiSessionClient lazy materialization', () => {
    it('does not connect or materialize without a real user message', async () => {
        socketHarness.sockets.length = 0
        const materialize = vi.fn(async () => createSession())
        const client = new ApiSessionClient('token', createSession(), { materialize })

        client.updateMetadata(() => ({ path: '/tmp/project', host: 'localhost', codexSessionId: 'codex-thread' }))
        client.sendSessionEvent({ type: 'ready' })
        client.keepAlive(false, 'local')
        await client.flush({ timeoutMs: 100 })

        expect(client.getState()).toBe('pending')
        expect(materialize).not.toHaveBeenCalled()
        expect(socketHarness.sockets[0]?.connectCalls).toBe(0)
        expect(socketHarness.sockets[0]?.emitted).toEqual([])
        client.close()
    })

    it('materializes on the first user message and replays queued events', async () => {
        socketHarness.sockets.length = 0
        const materialize = vi.fn(async (snapshot) => createSession({
            namespace: 'default',
            metadata: snapshot.metadata,
            metadataVersion: 1,
            agentState: snapshot.agentState,
            agentStateVersion: 1
        }))
        const client = new ApiSessionClient('token', createSession(), { materialize })
        client.updateMetadata(() => ({ path: '/tmp/project', host: 'localhost', codexSessionId: 'codex-thread' }))
        client.sendSessionEvent({ type: 'ready' })

        client.sendUserMessage('hello')
        expect(await client.materialize()).toBe(true)

        expect(materialize).toHaveBeenCalledWith({
            metadata: { path: '/tmp/project', host: 'localhost', codexSessionId: 'codex-thread' },
            agentState: { controlledByUser: false }
        }, expect.any(AbortSignal))
        expect(client.getState()).toBe('active')
        expect(socketHarness.sockets[0]?.connectCalls).toBe(1)
        expect(socketHarness.sockets[0]?.emitted.map((entry) => entry.event)).toEqual([
            'message',
            'message',
            'rpc-register',
            'session-alive'
        ])
        client.close()
    })

    it('materializes on non-text user activity and preserves following agent events', async () => {
        socketHarness.sockets.length = 0
        const pendingMaterialization = deferred<Session>()
        const materialize = vi.fn(async () => await pendingMaterialization.promise)
        const client = new ApiSessionClient('token', createSession(), { materialize })

        client.notifyUserActivity()
        client.sendAgentMessage({ type: 'message', message: 'image response' })
        expect(client.getState()).toBe('materializing')

        pendingMaterialization.resolve(createSession({ namespace: 'default' }))
        expect(await client.materialize()).toBe(true)

        expect(materialize).toHaveBeenCalledTimes(1)
        const messages = socketHarness.sockets[0]?.emitted.filter((entry) => entry.event === 'message')
        expect(messages).toHaveLength(1)
        client.close()
    })

    it('preserves all replayed transcript messages while materialization is in flight', async () => {
        socketHarness.sockets.length = 0
        const pendingMaterialization = deferred<Session>()
        const client = new ApiSessionClient('token', createSession(), {
            materialize: async () => await pendingMaterialization.promise
        })
        const expectedMessages: string[] = []

        for (let index = 0; index < 150; index += 1) {
            const userMessage = `user-${index}`
            const agentMessage = `agent-${index}`
            expectedMessages.push(userMessage, agentMessage)
            client.sendUserMessage(userMessage)
            client.sendAgentMessage({ type: 'message', message: agentMessage })
        }

        pendingMaterialization.resolve(createSession({ namespace: 'default' }))
        expect(await client.materialize()).toBe(true)

        const emittedMessages = socketHarness.sockets[0]?.emitted
            .filter((entry) => entry.event === 'message')
            .map((entry) => {
                const payload = entry.args[0] as {
                    message: {
                        role: 'user' | 'agent'
                        content: { text?: string; data?: { message?: string } }
                    }
                }
                return payload.message.role === 'user'
                    ? payload.message.content.text
                    : payload.message.content.data?.message
            })

        expect(emittedMessages).toEqual(expectedMessages)
        client.close()
    })

    it('keeps an error event when the pending droppable queue overflows during materialization', async () => {
        socketHarness.sockets.length = 0
        const pendingMaterialization = deferred<Session>()
        const client = new ApiSessionClient('token', createSession(), {
            materialize: async () => await pendingMaterialization.promise
        })

        client.notifyUserActivity()
        client.sendSessionEvent({ type: 'error', message: 'Antigravity quota reached' })
        for (let index = 0; index < 300; index += 1) {
            client.sendSessionEvent({ type: 'ready' })
        }

        pendingMaterialization.resolve(createSession({ namespace: 'default' }))
        expect(await client.materialize()).toBe(true)

        const events = socketHarness.sockets[0]?.emitted
            .filter((entry) => entry.event === 'message')
            .map((entry) => (entry.args[0] as { message: { content: { data: { type: string; message?: string } } } }).message.content.data)
        expect(events).toContainEqual({ type: 'error', message: 'Antigravity quota reached' })
        client.close()
    })

    it('drains in-flight materialization and initial socket delivery before closing', async () => {
        socketHarness.sockets.length = 0
        const pendingMaterialization = deferred<Session>()
        const client = new ApiSessionClient('token', createSession(), {
            materialize: async () => await pendingMaterialization.promise
        })
        const socket = socketHarness.sockets[0]
        if (!socket) throw new Error('expected socket')
        socket.connectImmediately = false

        client.sendUserMessage('persist me')
        client.sendAgentMessage({ type: 'message', message: 'persist response' })
        client.sendSessionDeath('completed')

        let flushed = false
        const flushTask = client.flush({ timeoutMs: 1_000 }).then(() => {
            flushed = true
        })
        await Promise.resolve()
        expect(flushed).toBe(false)

        pendingMaterialization.resolve(createSession({ namespace: 'default' }))
        await vi.waitFor(() => expect(socket.connectCalls).toBe(1))
        expect(flushed).toBe(false)

        socket.triggerConnectError()
        await Promise.resolve()
        expect(flushed).toBe(false)

        socket.triggerConnect()
        await flushTask

        expect(socket.emitted.map((entry) => entry.event)).toEqual([
            'message',
            'message',
            'session-end',
            'rpc-register',
            'session-alive'
        ])
        client.close()
    })

    it('skips materialization backoff and performs one final attempt during shutdown drain', async () => {
        socketHarness.sockets.length = 0
        const materialize = vi.fn(async () => {
            if (materialize.mock.calls.length === 1) {
                throw Object.assign(new Error('hub unavailable'), { isAxiosError: true })
            }
            return createSession({ namespace: 'default' })
        })
        const client = new ApiSessionClient('token', createSession(), { materialize })

        client.sendUserMessage('hello')
        await vi.waitFor(() => expect(materialize).toHaveBeenCalledTimes(1))
        await Promise.resolve()

        await client.flush({ timeoutMs: 500 })

        expect(materialize).toHaveBeenCalledTimes(2)
        expect(client.getState()).toBe('active')
        expect(socketHarness.sockets[0]?.emitted.some((entry) => entry.event === 'message')).toBe(true)
        client.close()
    })

    it('aborts in-flight materialization when closed', async () => {
        socketHarness.sockets.length = 0
        const observedSignals: AbortSignal[] = []
        const materialize = vi.fn(async (_snapshot, signal: AbortSignal) => {
            observedSignals.push(signal)
            return await new Promise<Session>((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            })
        })
        const client = new ApiSessionClient('token', createSession(), { materialize })

        const task = client.materialize()
        await Promise.resolve()
        client.close()

        expect(await task).toBe(false)
        expect(observedSignals[0]?.aborted).toBe(true)
        expect(client.getState()).toBe('closed')
    })

    it('reconnects a disconnected active session during final flush', async () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const socket = socketHarness.sockets[0]
        if (!socket) throw new Error('expected socket')
        socket.connected = false
        socket.connectImmediately = false
        client.sendSessionDeath('completed')

        let flushed = false
        const flushTask = client.flush({ timeoutMs: 500 }).then(() => {
            flushed = true
        })
        await vi.waitFor(() => expect(socket.connectCalls).toBe(2))
        expect(flushed).toBe(false)

        socket.triggerConnect()
        await flushTask

        expect(socket.emitted.some((entry) => entry.event === 'session-end')).toBe(true)
        client.close()
    })

    it('reports an unconfirmed final flush when the socket cannot reconnect before the deadline', async () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const socket = socketHarness.sockets[0]
        if (!socket) throw new Error('expected socket')
        socket.connected = false
        socket.connectImmediately = false
        client.sendSessionDeath('cleared')

        await expect(client.flush({ timeoutMs: 20 })).resolves.toBe(false)

        expect(socket.connectCalls).toBeGreaterThan(0)
        client.close()
    })

    it('emits hub-archived from update-session metadata (#1910)', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
        const session = createSession({
            namespace: 'default',
            metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
            metadataVersion: 1
        })
        const client = new ApiSessionClient('token', session)
        const socket = socketHarness.sockets[0]
        if (!socket) throw new Error('expected socket')

        let archived = false
        client.on('hub-archived', () => { archived = true })

        socket.trigger('update', {
            body: {
                t: 'update-session',
                sid: session.id,
                metadata: {
                    version: 2,
                    value: {
                        path: '/tmp',
                        host: 'h',
                        flavor: 'claude',
                        lifecycleState: 'archived',
                        archivedBy: 'hub',
                        archiveReason: 'Archived from hub (CLI unreachable)'
                    }
                },
                agentState: null
            }
        })

        expect(archived).toBe(true)
        expect(client.getMetadata()?.lifecycleState).toBe('archived')
        client.close()
    })

    it('stops metadata CAS when hub returns archived on version-mismatch (#1911 M1)', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
        const session = createSession({
            namespace: 'default',
            metadata: { path: '/tmp', host: 'h', flavor: 'claude', lifecycleState: 'running' },
            metadataVersion: 1
        })
        const client = new ApiSessionClient('token', session)
        const socket = socketHarness.sockets[0]
        if (!socket) throw new Error('expected socket')

        let ackCalls = 0
        let archived = false
        client.on('hub-archived', () => { archived = true })
        socket.emitWithAckImpl = async (event) => {
            if (event !== 'update-metadata') return {}
            ackCalls += 1
            return {
                result: 'version-mismatch',
                version: 2,
                metadata: {
                    path: '/tmp',
                    host: 'h',
                    flavor: 'claude',
                    lifecycleState: 'archived',
                    archivedBy: 'hub',
                    archiveReason: 'Archived from hub'
                }
            }
        }

        client.updateMetadata((meta) => ({ ...meta, lifecycleState: 'running', hostPid: 42 }))

        await vi.waitFor(() => {
            expect(client.getMetadata()?.lifecycleState).toBe('archived')
            expect(archived).toBe(true)
        })
        await new Promise((r) => setTimeout(r, 50))
        expect(ackCalls).toBe(1)
        client.close()
    })

    it('exits via hub-archived on success+merge-preserve ack (#1911 criterion 6)', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
        const session = createSession({
            namespace: 'default',
            metadata: { path: '/tmp', host: 'h', flavor: 'claude', lifecycleState: 'running' },
            metadataVersion: 1
        })
        const client = new ApiSessionClient('token', session)
        const socket = socketHarness.sockets[0]
        if (!socket) throw new Error('expected socket')

        let ackCalls = 0
        let archived = false
        client.on('hub-archived', () => { archived = true })
        socket.emitWithAckImpl = async (event) => {
            if (event !== 'update-metadata') return {}
            ackCalls += 1
            // Hub merge-preserved archive fields and returned success.
            return {
                result: 'success',
                version: 2,
                metadata: {
                    path: '/tmp',
                    host: 'h',
                    flavor: 'claude',
                    lifecycleState: 'archived',
                    archivedBy: 'hub',
                    archiveReason: 'Archived from hub',
                    hostPid: 42
                }
            }
        }

        client.updateMetadata((meta) => ({ ...meta, lifecycleState: 'running', hostPid: 42 }))

        await vi.waitFor(() => {
            expect(archived).toBe(true)
            expect(client.getMetadata()?.lifecycleState).toBe('archived')
        })
        await new Promise((r) => setTimeout(r, 50))
        expect(ackCalls).toBe(1)
        client.close()
    })

    it('reconciles hub-archived metadata on reconnect (#1910)', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockResolvedValue({
            data: {
                session: {
                    metadataVersion: 1,
                    metadata: { path: '/tmp', host: 'h', flavor: 'claude' }
                },
                messages: []
            }
        })

        const client = new ApiSessionClient('token', createSession({
            namespace: 'default',
            metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
            metadataVersion: 1
        }))
        const socket = socketHarness.sockets[0]
        if (!socket) throw new Error('expected socket')

        let archived = false
        client.on('hub-archived', () => { archived = true })

        // Establish first connection so hasConnectedOnce is true.
        socket.triggerConnect()
        await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalled())

        axiosHarness.get.mockImplementation(async (url: string) => {
            if (String(url).includes('/messages')) {
                return { data: { messages: [] } }
            }
            return {
                data: {
                    session: {
                        metadataVersion: 5,
                        metadata: {
                            path: '/tmp',
                            host: 'h',
                            flavor: 'claude',
                            lifecycleState: 'archived',
                            archivedBy: 'hub',
                            archiveReason: 'Archived from hub (CLI unreachable)'
                        }
                    }
                }
            }
        })
        socket.connected = false
        socket.trigger('disconnect', 'transport close')
        socket.triggerConnect()

        await vi.waitFor(() => expect(archived).toBe(true))
        expect(client.getMetadata()?.archivedBy).toBe('hub')
        client.close()
    })
})

describe('ApiSessionClient incoming user messages', () => {
    for (const fault of ['version-race', 'persisted-ack-loss'] as const) {
        it.each([false, true])(`recovers a prepared report ${fault} through the real Hub (${fault}, reconstructed=%s)`, async reconstructed => {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockReset()
            axiosHarness.post.mockReset()
            const directory = mkdtempSync(join(tmpdir(), 'api-rewind-preparation-'))
            const database = join(directory, 'hub.db')
            const hubModule = (path: string) => JSON.stringify(new URL(`../../../hub/src/${path}`, import.meta.url).href)
            const runHub = (body: string) => {
                const source = `import { Store } from ${hubModule('store/index.ts')};
                    import { Database } from 'bun:sqlite';
                    import { SyncEngine } from ${hubModule('sync/syncEngine.ts')};
                    import { RpcRegistry } from ${hubModule('socket/rpcRegistry.ts')};
                    const store = new Store(${JSON.stringify(database)});
                    const db = new Database(${JSON.stringify(database)});
                    const engine = new SyncEngine(store, {}, new RpcRegistry(), { broadcast() {} });
                    const invalidations = [];
                    engine.subscribe(event => { if (event.type === 'messages-invalidated') invalidations.push(event); });
                    const state = id => {
                        const session = store.sessions.getSession(id);
                        return { session, history: { rows: store.messages.getAllMessages(id),
                            checkpoint: session.metadata.opencodeHistoryCheckpoint, indexes: session.metadata.conversationHistoryIndexes,
                            epoch: store.messages.getMessageEpoch(id),
                            read: db.query('SELECT content_revision, read_revision, read_state_version, manual_unread FROM sessions WHERE id = ?').get(id),
                            fts: db.query('SELECT rowid, * FROM message_content_search ORDER BY rowid').all(),
                            lookup: db.query('SELECT * FROM message_content_search_lookup ORDER BY search_rowid').all(),
                            short: db.query('SELECT * FROM message_content_search_short ORDER BY gram, search_rowid').all() }, invalidations };
                    };
                    try { ${body} } finally { engine.stop(); db.close(); store.close(); }`
                const result = spawnSync('bun', ['--eval', source], { encoding: 'utf8', timeout: 15_000 })
                expect(result.status, result.stderr).toBe(0)
                return JSON.parse(result.stdout.trim().split('\n').at(-1)!)
            }
            const initial = runHub(`
                const session = engine.getOrCreateSession('preparation-recovery', { path: '/tmp', host: 'test', flavor: 'opencode',
                    opencodeSessionId: 'native', opencodeWorkerId: 'worker', opencodeWorkerProcess: { workerId: 'worker', pid: ${process.pid}, startMarker: ${JSON.stringify(getProcessStartMarker(process.pid))} }, conversationHistoryIndexes: { local1: 0, local2: 1 },
                    opencodeHistoryCheckpoint: { sessionId: 'native', messageIds: ['u1', 'a1', 'u2', 'a2'],
                        userMessageIds: ['u1', 'u2'], localMessageIds: [] },
                    capabilities: { conversationHistory: { rewindToMessage: true } } }, null, 'default');
                engine.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'remote' });
                for (const [role, localId, text] of [['user','local1','retainedprefix'], ['agent',null,'retainedprefix answer'],
                    ['user','local2','removedsuffix'], ['agent',null,'removedsuffix answer']]) {
                    store.messages.addMessage(session.id, { role, content: role === 'user' ? { type:'text', text }
                        : { type:'codex', data: { type:'message', id:text, message:text } } }, localId ?? undefined);
                    if (localId) store.messages.markMessagesInvoked(session.id, [localId], Date.now());
                }
                let operation;
                engine.rpcGateway.rewindConversation = async (_id, request) => {
                    operation = request.opencodeRewind;
                    return { success:false, outcome:'unknown', error:'dispatch deferred to controller' };
                };
                await engine.rewindConversation(session.id, 'default', 'local2');
                console.log(JSON.stringify({ operation, state: state(session.id) }));`)
            const id = initial.state.session.id as string
            const inspect = () => runHub(`console.log(JSON.stringify(state(${JSON.stringify(id)})));`)
            let inject = true
            const persistedReports: Array<{ phase: string; result: any }> = []
            axiosHarness.get.mockImplementation(async (url: string) => url.endsWith('/messages') ? { data: { messages: [] } }
                : { data: { session: inspect().session } })
            axiosHarness.post.mockImplementation(async (_url: string, input: { report: OpenCodeRewindReport; expectedVersion: number }) => {
                const preparedFault = inject && input.report.phase === 'prepared'
                if (preparedFault) inject = false
                const result = runHub(`
                    const input = ${JSON.stringify(input)};
                    if (${preparedFault && fault === 'version-race'}) {
                        const current = store.sessions.getSession(${JSON.stringify(id)});
                        const changed = store.sessions.updateSessionMetadata(current.id,
                            { ...current.metadata, name:'concurrent metadata update' }, current.metadataVersion, 'default');
                        if (changed.result !== 'success') throw new Error('metadata race setup failed');
                    }
                    try {
                        const operation = engine.reportOpenCodeRewind(${JSON.stringify(id)}, 'default', input.report, input.expectedVersion);
                        console.log(JSON.stringify({ operation, state:state(${JSON.stringify(id)}) }));
                    } catch (error) { console.log(JSON.stringify({ error:String(error.message), state:state(${JSON.stringify(id)}) })); }`)
                persistedReports.push({ phase: input.report.phase, result })
                if (result.error) throw new Error(result.error)
                if (preparedFault && fault === 'persisted-ack-loss') throw new Error('prepared ACK lost after persistence')
                return { data: { operation: result.operation } }
            })
            const client = new ApiSessionClient('token', createSession({ id, metadata: initial.state.session.metadata,
                metadataVersion: initial.state.session.metadataVersion }))
            const nativeRows = [{ id:'u1', type:'user' }, { id:'a1', type:'assistant' }, { id:'u2', type:'user' }, { id:'a2', type:'assistant' }]
            const nativeRequest = vi.fn(async (url: string, init?: RequestInit) => {
                if (init?.method === 'POST') throw new Error('unexpected native mutation before preparation')
                if (url.includes('/message?')) return Response.json({ data:nativeRows, cursor:{} })
                if (url.endsWith('/active')) return Response.json({ data:{} })
                if (url.endsWith('/inbox')) return Response.json({ data:[] })
                return Response.json({ data:{ id:'native' } })
            })
            const gate = new OpenCodeRuntimeGate()
            const options = { directory, berrySessionId:id, workerId:'worker', gate, baseUrl:'http://synthetic-native',
                nativeSessionId:'native', headers:{}, request:nativeRequest, report:(report:OpenCodeRewindReport) => client.reportOpenCodeRewind(report),
                getAuthoritativeOperation: async () => { if (!await client.refreshMetadata()) throw new Error('refresh failed'); return client.getMetadata()?.opencodeRewind },
                flush:async () => true, isIdle:() => true,
                sourceCheckpoint:() => initial.state.session.metadata.opencodeHistoryCheckpoint,
                sourceIndexes:() => ({ local1:0, local2:1 }), requestsFromPreviousWorkerCannotRun:() => false }
            const rewind = new OpenCodeRewind(options)
            try {
                expect(await rewind.execute(initial.operation)).toMatchObject({ success:false, outcome:'unknown' })
                const failed = inspect()
                const intent = rewind.readIntent()!
                const backup = readFileSync(intent.backupPath, 'utf8')
                expect(gate.isBlocked()).toBe(true)
                expect(intent.pendingRequest).toBe(false)
                const recoveryGate = reconstructed ? new OpenCodeRuntimeGate() : gate
                const recovery = reconstructed ? new OpenCodeRewind({ ...options, gate:recoveryGate,
                    workerId:'replacement', previousWorkerCannotRun:() => true }) : rewind
                const result = await recovery.recover(failed.session.metadata.opencodeRewind)
                const after = inspect()
                expect(result).toMatchObject({ success:false, outcome:'rejected', error:'Native source is unchanged' })
                expect(failed.session.metadata.opencodeRewind.phase).toBe(fault === 'version-race' ? 'reserved' : 'unknown')
                expect(persistedReports[0]?.result.error).toBe(fault === 'version-race' ? 'OpenCode rewind metadata version changed' : undefined)
                expect(after.session.metadata.opencodeRewind.phase).toBe('rejected')
                expect(after.history).toEqual(initial.state.history)
                expect(failed.history).toEqual(initial.state.history)
                expect(after.invalidations).toEqual([])
                expect(nativeRequest.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([])
                expect(recovery.readIntent()?.phase).toBe('finalized')
                expect(readFileSync(intent.backupPath, 'utf8')).toBe(backup)
                expect(recoveryGate.isBlocked()).toBe(false)
                const release = recoveryGate.enterRuntime()
                release()
            } finally { client.close() }
        }, 15_000)
    }

    it('catches up a new row below the boundary seq after invocation-ordered Hub rewind', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockReset()
        const hubModule = (path: string) => JSON.stringify(new URL(`../../../hub/src/${path}`, import.meta.url).href)
        const source = `import { Store } from ${hubModule('store/index.ts')};
            import { SyncEngine } from ${hubModule('sync/syncEngine.ts')};
            import { RpcRegistry } from ${hubModule('socket/rpcRegistry.ts')};
            const store = new Store(':memory:');
            const engine = new SyncEngine(store, {}, new RpcRegistry(), { broadcast() {} });
            const checkpoint = { sessionId: 'native', messageIds: ['u1', 'u2', 'u3'],
                userMessageIds: ['u1', 'u2', 'u3'], localMessageIds: [] };
            const session = engine.getOrCreateSession('ordered-catchup', { path: '/tmp', host: 'test', flavor: 'opencode',
                opencodeSessionId: 'native', opencodeWorkerId: 'worker', opencodeWorkerProcess: { workerId: 'worker', pid: 4321, startMarker: 'worker-generation' }, opencodeHistoryCheckpoint: checkpoint,
                conversationHistoryIndexes: { one: 0, two: 1, three: 2 },
                capabilities: { conversationHistory: { rewindToMessage: true } } }, null, 'default');
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'remote' });
            const at = Date.now() - 10000;
            const user = text => ({ role: 'user', content: { type: 'text', text }, meta: { sentFrom: 'webapp' } });
            const first = store.messages.addMessage(session.id, user('retained'), 'one', undefined, at);
            store.messages.markMessagesInvoked(session.id, ['one'], at);
            store.messages.addMessage(session.id, user('later scheduled'), 'three', at + 3000, at + 1000);
            const boundary = store.messages.addMessage(session.id, user('boundary scheduled'), 'two', at + 2000, at + 1500);
            store.messages.markMessagesInvoked(session.id, ['two'], at + 2000);
            store.messages.markMessagesInvoked(session.id, ['three'], at + 3000);
            const oldTail = store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'old tail' } },
                undefined, undefined, at + 4000);
            engine.rpcGateway.rewindConversation = async (_id, { opencodeRewind: operation }) => {
                const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) };
                engine.reportOpenCodeRewind(session.id, 'default', { operation, phase: 'prepared', ...hashes }, store.sessions.getSession(session.id).metadataVersion);
                engine.reportOpenCodeRewind(session.id, 'default', { operation, phase: 'applied', ...hashes,
                    checkpoint: { ...checkpoint, messageIds: ['u1'], userMessageIds: ['u1'] }, indexes: { one: 0 } }, store.sessions.getSession(session.id).metadataVersion);
                return { success: true };
            };
            const result = await engine.rewindConversation(session.id, 'default', 'two');
            const retained = store.messages.getAllMessages(session.id);
            const pending = store.messages.addMessage(session.id, user('new disconnected input'), 'new-input');
            const current = store.sessions.getSession(session.id);
            const messages = engine.getDeliverableMessagesAfter(session.id, { afterSeq: 0, limit: 200, now: Date.now() });
            console.log(JSON.stringify({ result, first, boundary, oldTail, retained, pending, metadata: current.metadata,
                metadataVersion: current.metadataVersion, messages }));
            engine.stop(); store.close();`
        const result = spawnSync('bun', ['--eval', source], { encoding: 'utf8', timeout: 15_000 })
        expect(result.status, result.stderr).toBe(0)
        const hub = JSON.parse(result.stdout.trim().split('\n').at(-1)!)
        expect(hub.result).toEqual({ type: 'success' })
        expect(hub.retained.map((row: { id: string }) => row.id)).toEqual([hub.first.id])
        expect(hub.pending.seq).toBeLessThan(hub.boundary.seq)
        expect(hub.metadata.opencodeRewind.cutoffSeq).toBe(hub.boundary.seq)
        axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) =>
            url.endsWith('/messages') ? { data: { messages: hub.messages.filter((row: { seq: number }) => row.seq > config.params!.afterSeq) } }
                : { data: { session: { metadataVersion: hub.metadataVersion, metadata: hub.metadata } } })
        const client = new ApiSessionClient('token', createSession({ metadataVersion: 1,
            metadata: { path: '/tmp', host: 'test', flavor: 'opencode' } }))
        const socket = socketHarness.sockets[0]
        const received = vi.fn()
        client.onUserMessage(received)
        triggerIncomingUserMessage(socket, { id: hub.oldTail.id, seq: hub.oldTail.seq, text: 'old tail', sentFrom: 'cli' })
        socket.connected = false
        socket.trigger('disconnect', 'transport close')
        socket.triggerConnect()
        try {
            await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'), expect.anything()))
            await vi.waitFor(() => expect((client as unknown as { backfillInFlight: Promise<void> | null }).backfillInFlight).toBeNull())
            expect(received.mock.calls.map(([, id]) => id)).toEqual(['new-input'])
        } finally { client.close() }
    })

    it('does not reissue an evicted invoked postcommit row from durable Hub recovery backfill', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockReset()
        const database = join(mkdtempSync(join(tmpdir(), 'api-rewind-replay-')), 'hub.db')
        const hubModule = (path: string) => JSON.stringify(new URL(`../../../hub/src/${path}`, import.meta.url).href)
        const runHub = (body: string) => {
            const source = `import { Store } from ${hubModule('store/index.ts')};
                import { Database } from 'bun:sqlite';
                import { registerSessionHandlers } from ${hubModule('socket/handlers/cli/sessionHandlers.ts')};
                import { SyncEngine } from ${hubModule('sync/syncEngine.ts')};
                import { RpcRegistry } from ${hubModule('socket/rpcRegistry.ts')};
                const database = ${JSON.stringify(database)}; ${body}`
            const result = spawnSync('bun', ['--eval', source], { encoding: 'utf8', timeout: 15_000 })
            expect(result.status, result.stderr).toBe(0)
            return JSON.parse(result.stdout.trim().split('\n').at(-1)!)
        }
        const initial = runHub(`
            const store = new Store(database);
            const session = store.sessions.getOrCreateSession('rewind-replay',
                { path: '/tmp', host: 'test', flavor: 'opencode' }, null, 'default');
            for (let n = 0; n < 9; n++) store.messages.addMessage(session.id,
                { role: 'agent', content: { type: 'text', text: 'old-' + n } });
            const oldTail = store.messages.getAllMessages(session.id).at(-1);
            store.messages.truncateOpenCodeRewind(session.id, 3, store.messages.getAllMessages(session.id).find(row => row.seq === 3).id);
            const user = text => ({ role: 'user', content: { type: 'text', text }, meta: { sentFrom: 'webapp' } });
            const invoked = store.messages.addMessage(session.id, user('invoked-X'), 'invoked-X');
            const missed = store.messages.addMessage(session.id, user('missed-Y'), 'missed-Y');
            const live = Array.from({ length: 300 }, (_, n) => store.messages.addMessage(session.id,
                { role: 'agent', content: { type: 'text', text: 'later-' + n } }));
            store.close();
            console.log(JSON.stringify({ sessionId: session.id, oldTail, invoked, missed, live }));
        `)
        const response = deferred<{ messages: typeof initial.live }>()
        const committed = { path: '/tmp', host: 'test', flavor: 'opencode' as const, opencodeRewind: {
            operationId: 'eviction-recovery', nativeSessionId: 'native', workerId: 'worker', requestedLocalId: 'removed',
            nativeMessageId: 'native-removed', cutoffSeq: 3, sourceEpoch: 0, sourceMaxSeq: 9,
            reservationVersion: 2, sourceTranscriptHash: 'a'.repeat(64), phase: 'committed' as const
        } }
        axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) => {
            if (!url.endsWith('/messages')) return { data: { session: { metadataVersion: 2, metadata: committed } } }
            const result = await response.promise
            return { data: { messages: result.messages.filter((m: { seq: number }) => m.seq > config.params!.afterSeq).slice(0, 200) } }
        })
        const client = new ApiSessionClient('token', createSession({ id: initial.sessionId, metadataVersion: 1,
            metadata: { path: '/tmp', host: 'test', flavor: 'opencode' } }))
        const socket = socketHarness.sockets[0]
        const queue = new MessageQueue2(() => 'plain')
        queue.onBatchConsumed = ids => client.emitMessagesConsumed(ids)
        client.onUserMessage((message, localId) => queue.push(message.content.text, {}, localId))
        const issued: string[] = []
        await Promise.resolve()
        socket.trigger('update', { body: { t: 'new-message', message: initial.oldTail } })
        socket.trigger('update', { body: { t: 'update-session', metadata: { version: 2, value: committed } } })
        socket.trigger('update', { body: { t: 'new-message', message: initial.invoked } })
        try {
            expect(initial.live.length).toBeGreaterThan(256)
            const first = await queue.waitForMessagesAndGetAsString()
            expect(first?.items.map(item => item.localId)).toEqual(['invoked-X'])
            issued.push(...first!.items.map(item => item.localId!))
            const ack = socket.ackEmits.find(event => event.event === 'messages-consumed')?.args[0]
            expect(ack).toMatchObject({ sid: initial.sessionId, localIds: ['invoked-X'] })
            const persisted = runHub(`
                const store = new Store(database);
                const session = store.sessions.getSession(${JSON.stringify(initial.sessionId)});
                const handlers = new Map();
                const socket = { on(event, handler) { handlers.set(event, handler); return this; },
                    to() { return { emit() {} }; } };
                registerSessionHandlers(socket, { store,
                    resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {} });
                handlers.get('messages-consumed')(${JSON.stringify(ack)});
                store.close();
                const reopened = new Store(database);
                const probeDb = new Database(database);
                const probe = probeDb.query('SELECT invoked_at, delivery_state FROM messages WHERE session_id = ? AND local_id = ?')
                    .get(session.id, 'invoked-X');
                probeDb.close();
                const engine = new SyncEngine(reopened, {}, new RpcRegistry(), { broadcast() {} });
                const messages = [];
                let cursor = 0;
                while (true) {
                    const page = engine.getDeliverableMessagesAfter(session.id, { afterSeq: cursor, limit: 200, now: Date.now() });
                    messages.push(...page);
                    if (page.length < 200) break;
                    cursor = page.at(-1).seq;
                }
                engine.stop(); reopened.close();
                console.log(JSON.stringify({ probe, messages }));
            `)
            // Consuming a row writes `invoked` (a named state), not `queued`: an automatic path back into the deliverable
            // state is what the transition table forbids (`deliveryStateMachine.ts`).
            expect(persisted.probe).toMatchObject({ delivery_state: 'invoked', invoked_at: expect.any(Number) })
            // Hub backfill excludes already-invoked prompts and agent rows, returning only uninvoked prompts.
            expect(persisted.messages.map((m: { localId: string | null }) => m.localId)).toEqual(['missed-Y'])
            expect(persisted.messages[0]).toMatchObject({ invokedAt: null })
            // Non-user agent output advances the cursor without evicting user prompt IDs from seenIds.
            for (const message of initial.live) socket.trigger('update', { body: { t: 'new-message', message } })
            expect((client as unknown as { incomingFilter: { seenIds: Set<string> } })
                .incomingFilter.seenIds.has(initial.invoked.id)).toBe(true)
            response.resolve(persisted)
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                expect.objectContaining({ params: { afterSeq: 0, limit: 200 } })))
            await vi.waitFor(() => expect((client as unknown as { backfillInFlight: Promise<void> | null })
                .backfillInFlight).toBeNull())
            expect(queue.size()).toBeGreaterThan(0)
            const catchup = await queue.waitForMessagesAndGetAsString()
            issued.push(...catchup!.items.map(item => item.localId!))
            expect(issued.filter(id => id === 'invoked-X')).toHaveLength(1)
            expect(issued.filter(id => id === 'missed-Y')).toHaveLength(1)
            expect(catchup?.items.map(item => item.localId)).toEqual(['missed-Y'])
        } finally { response.resolve({ messages: [] }); client.close() }
    })

    describe('BERRY7-CURSOR-R2 invocation contract', () => {
        const committed = { path: '/tmp', host: 'test', flavor: 'opencode' as const, opencodeRewind: {
            operationId: 'invocation-contract', nativeSessionId: 'native', workerId: 'worker', requestedLocalId: 'removed',
            nativeMessageId: 'native-removed', cutoffSeq: 3, sourceEpoch: 0, sourceMaxSeq: 9,
            reservationVersion: 2, sourceTranscriptHash: 'a'.repeat(64), phase: 'committed' as const
        } }
        const user = (id: string, seq: number, invokedAt?: number | null) => ({
            id, seq, createdAt: seq, localId: id, ...(invokedAt === undefined ? {} : { invokedAt }),
            content: { role: 'user', content: { type: 'text', text: id }, meta: { sentFrom: 'webapp' } }
        })

        it.each([false, true])('skips already-invoked user rows during both normal and rewind backfill (%s)', async recovery => {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockReset()
            const metadata = recovery ? committed : { path: '/tmp', host: 'test', flavor: 'claude' as const }
            const agent = { id: 'agent-output', seq: 6, createdAt: 6, localId: null, invokedAt: 123,
                content: { role: 'agent', content: { type: 'text', text: 'history event' } } }
            const messages = [user('invoked-zero', 3, 0), user('uninvoked', 4, null), user('legacy', 5), agent]
            axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) =>
                url.endsWith('/messages')
                    ? { data: { messages: messages.filter(m => m.seq > config.params!.afterSeq) } }
                    : { data: { session: { metadataVersion: 2, metadata } } })
            const client = new ApiSessionClient('token', createSession({ metadataVersion: 1,
                metadata: { path: '/tmp', host: 'test', flavor: metadata.flavor } }))
            const socket = socketHarness.sockets[0]
            const received = vi.fn()
            const output = vi.fn()
            client.onUserMessage(received)
            client.on('message', output)
            await Promise.resolve()
            triggerIncomingUserMessage(socket, { id: 'initial', seq: 2, text: 'local history', sentFrom: 'cli' })
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            try {
                await vi.waitFor(() => expect(output).toHaveBeenCalledWith(agent.content))
                expect(received.mock.calls.map(([, id]) => id)).toEqual(['uninvoked', 'legacy'])
            } finally { client.close() }
        })

        it('advances past an invoked-only recovery page without enqueueing or repeating it', async () => {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockReset()
            const messages = [user('already-invoked', 3, 1)]
            axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) =>
                url.endsWith('/messages')
                    ? { data: { messages: messages.filter(m => m.seq > config.params!.afterSeq) } }
                    : { data: { session: { metadataVersion: 2, metadata: committed } } })
            const client = new ApiSessionClient('token', createSession({ metadataVersion: 1,
                metadata: { path: '/tmp', host: 'test', flavor: 'opencode' } }))
            const socket = socketHarness.sockets[0]
            const received = vi.fn()
            client.onUserMessage(received)
            await Promise.resolve()
            triggerIncomingUserMessage(socket, { id: 'old-tail', seq: 9, text: 'old local tail', sentFrom: 'cli' })
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            try {
                await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                    expect.objectContaining({ params: { afterSeq: 0, limit: 200 } })))
                await vi.waitFor(() => expect((client as unknown as { backfillInFlight: Promise<void> | null })
                    .backfillInFlight).toBeNull())
                expect(received).not.toHaveBeenCalled()
                axiosHarness.get.mockClear()
                socket.connected = false
                socket.trigger('disconnect', 'transport close')
                socket.triggerConnect()
                await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                    expect.objectContaining({ params: { afterSeq: 3, limit: 200 } })))
                expect(received).not.toHaveBeenCalled()
            } finally { client.close() }
        })
    })

    describe('committed Claude rewind cursor', () => {
        const intent = { targetLocalId: 'cut', truncateFromLocalId: 'cut', keepBoundary: 'boundary', droppedPrompts: ['p1'] }
        const base = { path: '/tmp', host: 'test', flavor: 'claude' as const }
        const prompt = (id: string, seq: number) => ({ id, seq, createdAt: seq, localId: id, invokedAt: null,
            content: { role: 'user', content: { type: 'text', text: id }, meta: { sentFrom: 'webapp' } } })

        // Hub truncation after a Claude rewind lets later prompts reuse seqs below
        // the CLI's retained cursor; reconnect backfill must still retrieve them.
        it.each(['intent still pending', 'intent cleared after native proof'] as const)(
            'delivers a prompt that reuses a truncated seq after reconnect (%s)', async phase => {
                socketHarness.sockets.length = 0
                axiosHarness.get.mockReset()
                const hubMessages = [prompt('queued-low', 4)]
                const hubMetadata = { current: { ...base, claudeRewind: intent } as Record<string, unknown>, version: 2 }
                axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) =>
                    url.endsWith('/messages')
                        ? { data: { messages: hubMessages.filter(m => m.seq > config.params!.afterSeq) } }
                        : { data: { session: { metadataVersion: hubMetadata.version, metadata: hubMetadata.current } } })
                const client = new ApiSessionClient('token', createSession({ metadataVersion: 1, metadata: base }))
                const socket = socketHarness.sockets[0]
                const received = vi.fn()
                client.onUserMessage(received)
                await Promise.resolve()
                triggerIncomingUserMessage(socket, { id: 'old-tail', seq: 9, text: 'pre-rewind tail', sentFrom: 'webapp' })
                socket.trigger('update', { body: { t: 'update-session', metadata: { version: 2, value: hubMetadata.current } } })
                if (phase === 'intent cleared after native proof') {
                    hubMetadata.current = { ...base }
                    hubMetadata.version = 3
                    socket.trigger('update', { body: { t: 'update-session', metadata: { version: 3, value: hubMetadata.current } } })
                }
                received.mockClear()
                try {
                    socket.connected = false
                    socket.trigger('disconnect', 'transport close')
                    socket.triggerConnect()
                    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1))
                    expect(received.mock.calls.map(([, id]) => id)).toEqual(['queued-low'])
                    expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                        expect.objectContaining({ params: { afterSeq: 0, limit: 200 } }))
                    // A second reconnect must not deliver the prompt again.
                    socket.connected = false
                    socket.trigger('disconnect', 'transport close')
                    socket.triggerConnect()
                    await vi.waitFor(() => expect((client as unknown as { backfillInFlight: Promise<void> | null })
                        .backfillInFlight).toBeNull())
                    expect(received).toHaveBeenCalledTimes(1)
                } finally { client.close() }
            })
    })

    describe('BERRY7-CURSOR-R1 unscanned recovery floor', () => {
        const metadata = (operationId = 'floor-a', cutoffSeq = 3) => ({
            path: '/tmp', host: 'test', flavor: 'opencode' as const,
            opencodeRewind: {
                operationId, nativeSessionId: 'native', workerId: 'worker', requestedLocalId: 'removed',
                nativeMessageId: 'native-removed', cutoffSeq, sourceEpoch: 0, sourceMaxSeq: 9,
                reservationVersion: 2, sourceTranscriptHash: 'a'.repeat(64), phase: 'committed' as const
            }
        })
        const prompt = (id: string, seq: number) => ({ id, seq, createdAt: seq, localId: id,
            content: { role: 'user', content: { type: 'text', text: id }, meta: { sentFrom: 'webapp' } } })
        const settled = async (client: ApiSessionClient) => {
            await vi.waitFor(() => expect((client as unknown as { backfillInFlight: Promise<void> | null })
                .backfillInFlight).toBeNull())
        }

        it.each(['old message request', 'reconnect metadata'] as const)(
            'keeps queued3 below live4 while awaiting %s', async held => {
                socketHarness.sockets.length = 0
                axiosHarness.get.mockReset()
                const old = deferred<{ data: { messages: unknown[] } }>()
                const meta = deferred<{ data: { session: { metadataVersion: number; metadata: ReturnType<typeof metadata> } } }>()
                const rows = [prompt('queued3', 3), prompt('live4', 4)]
                let metaReads = 0
                axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) => {
                    if (!url.endsWith('/messages')) {
                        if (++metaReads === 1 && held === 'reconnect metadata') return await meta.promise
                        return { data: { session: { metadataVersion: 1,
                            metadata: { path: '/tmp', host: 'test', flavor: 'opencode' } } } }
                    }
                    if (config.params!.afterSeq === 9) return await old.promise
                    return { data: { messages: rows.filter(m => m.seq > config.params!.afterSeq) } }
                })
                const client = new ApiSessionClient('token', createSession({ metadataVersion: 1,
                    metadata: { path: '/tmp', host: 'test', flavor: 'opencode' } }))
                const socket = socketHarness.sockets[0]
                const received = vi.fn()
                client.onUserMessage(received)
                await Promise.resolve() // Finish initial-connect continuation before disconnecting.
                triggerIncomingUserMessage(socket, { id: 'old-tail', seq: 9, text: 'old tail', sentFrom: 'cli' })
                socket.connected = false
                socket.trigger('disconnect', 'transport close')
                socket.triggerConnect()
                try {
                    if (held === 'old message request') {
                        await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                            expect.objectContaining({ params: { afterSeq: 9, limit: 200 } })))
                    } else {
                        await vi.waitFor(() => expect(metaReads).toBe(1))
                        expect(axiosHarness.get.mock.calls.filter(([url]) => String(url).endsWith('/messages'))).toHaveLength(0)
                    }
                    socket.trigger('update', { body: { t: 'update-session', metadata: { version: 2, value: metadata() } } })
                    socket.trigger('update', { body: { t: 'new-message', message: rows[1] } })
                    socket.trigger('update', { body: { t: 'update-session', metadata: { version: 3, value: metadata() } } })
                    old.resolve({ data: { messages: [prompt('removed-old-suffix', 10)] } })
                    meta.resolve({ data: { session: { metadataVersion: 2, metadata: metadata() } } })
                    await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expect.anything(), 'queued3'))
                    expect(received).toHaveBeenCalledTimes(2)
                    expect(received.mock.calls.some(([, id]) => id === 'removed-old-suffix')).toBe(false)
                    socket.trigger('update', { body: { t: 'new-message', message: rows[0] } })
                    socket.trigger('update', { body: { t: 'new-message', message: rows[1] } })
                    expect(received).toHaveBeenCalledTimes(2)
                    await settled(client)
                } finally {
                    old.resolve({ data: { messages: [] } })
                    meta.resolve({ data: { session: { metadataVersion: 3, metadata: metadata() } } })
                    client.close()
                }
            }
        )

        it('starts repair on live committed metadata without an old query or another reconnect', async () => {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockReset()
            const rows = [prompt('queued3', 3), prompt('live4', 4)]
            axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) =>
                url.endsWith('/messages')
                    ? { data: { messages: rows.filter(m => m.seq > config.params!.afterSeq) } }
                    : { data: { session: { metadataVersion: 3, metadata: metadata() } } })
            const client = new ApiSessionClient('token', createSession({ metadataVersion: 1,
                metadata: { path: '/tmp', host: 'test', flavor: 'opencode' } }))
            const socket = socketHarness.sockets[0]
            const received = vi.fn()
            client.onUserMessage(received)
            await Promise.resolve() // No leftover initial-connect backfill in this live-only case.
            triggerIncomingUserMessage(socket, { id: 'old-tail', seq: 9, text: 'old tail', sentFrom: 'cli' })
            try {
                expect(axiosHarness.get).not.toHaveBeenCalled()
                socket.trigger('update', { body: { t: 'update-session', metadata: { version: 2, value: metadata() } } })
                socket.trigger('update', { body: { t: 'new-message', message: rows[1] } })
                await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expect.anything(), 'queued3'))
                await settled(client)
                expect(received).toHaveBeenCalledTimes(2)
                expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                    expect.objectContaining({ params: { afterSeq: 0, limit: 200 } }))
                const reads = axiosHarness.get.mock.calls.length
                socket.trigger('update', { body: { t: 'update-session', metadata: { version: 3, value: metadata() } } })
                socket.trigger('update', { body: { t: 'new-message', message: rows[0] } })
                expect(received).toHaveBeenCalledTimes(2)
                expect(axiosHarness.get.mock.calls.length).toBe(reads)
            } finally { client.close() }
        })

        it('starts the newer recovery epoch after a superseded old request rejects', async () => {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockReset()
            const held = deferred<{ data: { messages: unknown[] } }>()
            const rows = [prompt('queued3', 3), prompt('live4', 4)]
            axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) => {
                if (!url.endsWith('/messages')) return { data: { session: { metadataVersion: 1,
                    metadata: { path: '/tmp', host: 'test', flavor: 'opencode' } } } }
                if (config.params!.afterSeq === 9) return await held.promise
                return { data: { messages: rows.filter(m => m.seq > config.params!.afterSeq) } }
            })
            const client = new ApiSessionClient('token', createSession({ metadataVersion: 1,
                metadata: { path: '/tmp', host: 'test', flavor: 'opencode' } }))
            const socket = socketHarness.sockets[0]
            const received = vi.fn()
            client.onUserMessage(received)
            await Promise.resolve()
            triggerIncomingUserMessage(socket, { id: 'old-tail', seq: 9, text: 'old tail', sentFrom: 'cli' })
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            try {
                await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                    expect.objectContaining({ params: { afterSeq: 9, limit: 200 } })))
                socket.trigger('update', { body: { t: 'update-session', metadata: { version: 2, value: metadata() } } })
                socket.trigger('update', { body: { t: 'new-message', message: rows[1] } })
                held.reject(new Error('superseded request failed'))
                await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expect.anything(), 'queued3'))
                await settled(client)
                expect(received).toHaveBeenCalledTimes(2)
                expect(axiosHarness.get.mock.calls.filter(([url]) => String(url).endsWith('/messages'))
                    .map(([, config]) => config.params.afterSeq)).toEqual([9, 0])
            } finally { held.resolve({ data: { messages: [] } }); client.close() }
        })

        it.each(['failed', 'interrupted'] as const)(
            'does not raise an earlier floor when a newer rewind follows a %s scan', async outcome => {
                socketHarness.sockets.length = 0
                axiosHarness.get.mockReset()
                let current = metadata()
                let version = 2
                let reads = 0
                const first = deferred<{ data: { messages: unknown[] } }>()
                const rows: ReturnType<typeof prompt>[] = []
                axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) => {
                    if (!url.endsWith('/messages')) return { data: { session: { metadataVersion: version, metadata: current } } }
                    if (++reads === 1) return await first.promise
                    return { data: { messages: rows.filter(m => m.seq > config.params!.afterSeq) } }
                })
                const client = new ApiSessionClient('token', createSession({ metadataVersion: 1,
                    metadata: { path: '/tmp', host: 'test', flavor: 'opencode' } }))
                const socket = socketHarness.sockets[0]
                const received = vi.fn()
                client.onUserMessage(received)
                await Promise.resolve()
                triggerIncomingUserMessage(socket, { id: 'old-tail', seq: 9, text: 'old tail', sentFrom: 'cli' })
                socket.connected = false
                socket.trigger('disconnect', 'transport close')
                socket.triggerConnect()
                try {
                    await vi.waitFor(() => expect(reads).toBe(1))
                    // The first response snapshot predates these queued rows.
                    rows.push(prompt('queued3', 3), prompt('live4', 4))
                    socket.trigger('update', { body: { t: 'new-message', message: rows[1] } })
                    if (outcome === 'interrupted') {
                        socket.connected = false
                        socket.trigger('disconnect', 'transport close')
                        first.resolve({ data: { messages: [] } })
                    } else {
                        first.reject(new Error('transient backfill failure'))
                    }
                    await settled(client)
                    socket.connected = false
                    socket.trigger('disconnect', 'transport close')
                    current = metadata('floor-b', 5)
                    version = 4
                    expect(await client.refreshMetadata()).toBe(true)
                    version = 5
                    expect(await client.refreshMetadata()).toBe(true)
                    axiosHarness.get.mockClear()
                    socket.triggerConnect()
                    await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expect.anything(), 'queued3'))
                    await settled(client)
                    expect(received).toHaveBeenCalledTimes(2)
                    expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                        expect.objectContaining({ params: { afterSeq: 0, limit: 200 } }))
                    axiosHarness.get.mockClear()
                    socket.connected = false
                    socket.trigger('disconnect', 'transport close')
                    socket.triggerConnect()
                    await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                        expect.objectContaining({ params: { afterSeq: 4, limit: 200 } })))
                    expect(received).toHaveBeenCalledTimes(2)
                } finally { first.resolve({ data: { messages: [] } }); client.close() }
            }
        )

        it('keeps the earlier floor when a newer reserved rewind suppresses a response', async () => {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockReset()
            const held = deferred<{ data: { messages: unknown[] } }>()
            const rows = [prompt('queued3', 3), prompt('live4', 4)]
            let reads = 0
            axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) => {
                if (!url.endsWith('/messages')) return { data: { session: { metadataVersion: 2, metadata: metadata() } } }
                if (++reads === 1) return await held.promise
                return { data: { messages: rows.filter(m => m.seq > config.params!.afterSeq) } }
            })
            const client = new ApiSessionClient('token', createSession({ metadataVersion: 1,
                metadata: { path: '/tmp', host: 'test', flavor: 'opencode' } }))
            const socket = socketHarness.sockets[0]
            const received = vi.fn()
            client.onUserMessage(received)
            await Promise.resolve()
            triggerIncomingUserMessage(socket, { id: 'old-tail', seq: 9, text: 'old tail', sentFrom: 'cli' })
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            try {
                await vi.waitFor(() => expect(reads).toBe(1))
                socket.trigger('update', { body: { t: 'new-message', message: rows[1] } })
                const next = metadata('floor-b', 5)
                socket.trigger('update', { body: { t: 'update-session', metadata: { version: 3, value: {
                    ...next, opencodeRewind: { ...next.opencodeRewind, phase: 'reserved' }
                } } } })
                // Hub's durable pending-operation gate may return no deliverable
                // rows. That is not evidence that the old prefix was drained.
                held.resolve({ data: { messages: [] } })
                await settled(client)
                expect(received).toHaveBeenCalledTimes(1)
                socket.trigger('update', { body: { t: 'update-session', metadata: { version: 4, value: next } } })
                await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expect.anything(), 'queued3'))
                await settled(client)
                expect(received).toHaveBeenCalledTimes(2)
                expect(axiosHarness.get.mock.calls.filter(([url]) => String(url).endsWith('/messages'))
                    .map(([, config]) => config.params.afterSeq)).toEqual([0, 0])
            } finally { held.resolve({ data: { messages: [] } }); client.close() }
        })
    })

    it.each([false, true])('delivers a queued lower-seq prompt exactly once on the same client after disconnected commit/consumption (recovery=%s)', async recoverCommitted => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockReset()
        axiosHarness.post.mockReset()
        const operation: OpenCodeRewindOperation = {
            operationId: 'same-client-delivery', nativeSessionId: 'native', workerId: 'worker',
            workerPid: process.pid, workerStartMarker: getProcessStartMarker(process.pid)!,
            requestedLocalId: 'two', nativeMessageId: 'u2', cutoffSeq: 3, sourceEpoch: 0,
            sourceMaxSeq: 9, reservationVersion: 2, sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved'
        }
        let authoritative = operation
        let version = 2
        const metadata = () => ({ path: '/tmp', host: 'test', flavor: 'opencode' as const,
            opencodeSessionId: 'native', opencodeRewind: authoritative })
        const queued: Array<{ id: string; seq: number; createdAt: number; localId: string; content: unknown }> = []
        axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) => {
            if (url.endsWith('/messages')) return { data: { messages: queued.filter(m => m.seq > config.params!.afterSeq) } }
            return { data: { session: { metadataVersion: version, metadata: metadata() } } }
        })
        axiosHarness.post.mockImplementation(async (_url: string, { report }: { report: OpenCodeRewindReport }) => {
            if (authoritative.phase !== 'committed') {
                authoritative = { ...report.operation, phase: report.phase === 'applied' ? 'committed' : report.phase }
                version += 1
            }
            return { data: { operation: authoritative } }
        })
        const client = new ApiSessionClient('token', createSession({ metadata: metadata(), metadataVersion: version }))
        const socket = socketHarness.sockets[0]
        const received = vi.fn()
        client.onUserMessage(received)
        triggerIncomingUserMessage(socket, { id: 'old-tail', seq: 9, text: 'old transcript', sentFrom: 'cli' })
        socket.connected = false
        socket.trigger('disconnect', 'transport close')
        let rows = [{ id: 'u1', type: 'user' }, { id: 'a1', type: 'assistant' },
            { id: 'u2', type: 'user' }, { id: 'a2', type: 'assistant' }]
        let staged: string | undefined
        const nativeRequest = vi.fn(async (url: string, init?: RequestInit) => {
            if (url.endsWith('/revert/stage')) {
                staged = JSON.parse(init!.body as string).messageID
                return Response.json({})
            }
            if (url.endsWith('/revert/commit')) {
                rows = rows.slice(0, 2)
                staged = undefined
                return new Response(null, { status: 204 })
            }
            if (url.includes('/message?')) return Response.json({ data: rows, cursor: {} })
            if (url.endsWith('/active')) return Response.json({ data: {} })
            if (url.endsWith('/inbox')) return Response.json({ data: [] })
            return Response.json({ data: { id: 'native', ...(staged ? { revert: { messageID: staged } } : {}) } })
        })
        let failConsumption = recoverCommitted
        const consumeCommitted = vi.fn(async () => {
            expect(socket.connected).toBe(false)
            expect(authoritative.phase).toBe('committed')
            // A runtime-consumption metadata update can carry the same committed
            // receipt at a newer version, including recovery and duplicate use.
            version += 1
            expect(await client.refreshMetadata()).toBe(true)
            if (failConsumption) {
                failConsumption = false
                throw new Error('interrupted committed runtime consumption')
            }
        })
        const gate = new OpenCodeRuntimeGate()
        const rewind = new OpenCodeRewind({
            directory: mkdtempSync(join(tmpdir(), 'api-rewind-delivery-')), berrySessionId: client.sessionId,
            workerId: 'worker', gate, baseUrl: 'http://synthetic-native', nativeSessionId: 'native', headers: {},
            request: nativeRequest, report: report => client.reportOpenCodeRewind(report),
            getAuthoritativeOperation: async () => { if (!await client.refreshMetadata()) throw new Error('refresh failed'); return client.getMetadata()?.opencodeRewind },
            flush: async () => true, isIdle: () => true,
            sourceCheckpoint: () => ({ sessionId: 'native', messageIds: ['u1', 'a1', 'u2', 'a2'],
                userMessageIds: ['u1', 'u2'], localMessageIds: [] }),
            sourceIndexes: () => ({ one: 0, two: 1 }), requestsFromPreviousWorkerCannotRun: () => true,
            consumeCommitted
        })
        try {
            expect((await rewind.execute(operation)).success).toBe(!recoverCommitted)
            expect(authoritative.phase).toBe('committed')
            if (recoverCommitted) {
                nativeRequest.mockClear()
                expect((await rewind.recover(authoritative)).success).toBe(true)
                expect(nativeRequest).not.toHaveBeenCalled()
            }
            expect(rewind.readIntent()?.phase).toBe('finalized')
            expect(gate.isBlocked()).toBe(false)
            expect(received).not.toHaveBeenCalled()
            // The input is accepted only AFTER disconnected commit/consumption.
            const prompt = { id: 'new-prompt', seq: 3, createdAt: 3, localId: 'new-input',
                content: { role: 'user', content: { type: 'text', text: 'queued after commit' }, meta: { sentFrom: 'webapp' } } }
            queued.push(prompt)
            socket.triggerConnect()
            await vi.waitFor(() => expect(received).toHaveBeenCalledWith(
                expect.objectContaining({ content: { type: 'text', text: 'queued after commit' } }), 'new-input'))
            expect(received).toHaveBeenCalledTimes(1)
            triggerIncomingUserMessage(socket, { id: 'later', seq: 6, text: 'postcommit progress', sentFrom: 'webapp' })
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            // Committed recovery after progress stays terminal: the finalized
            // journal is released without re-consumption (the runner's entry
            // reconciliation owns history refresh), so delivery continues
            // without resetting to the old cutoff.
            expect((await rewind.recover(authoritative)).success).toBe(true)
            axiosHarness.get.mockClear()
            socket.triggerConnect()
            await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                expect.objectContaining({ params: { afterSeq: 6, limit: 200 } })))
            socket.trigger('update', { body: { t: 'new-message', message: prompt } })
            triggerIncomingUserMessage(socket, { id: 'retained-scheduled', seq: 1, text: 'mature scheduled', sentFrom: 'webapp' })
            triggerIncomingUserMessage(socket, { id: 'retained-scheduled', seq: 1, text: 'mature scheduled', sentFrom: 'webapp' })
            expect(received).toHaveBeenCalledTimes(3)
            // Consumption ran during execute plus (recovery=true) the applied-
            // journal recovery; post-progress recovery is terminal and does
            // not re-consume.
            expect(consumeCommitted).toHaveBeenCalledTimes(recoverCommitted ? 2 : 1)
        } finally { client.close() }
    })

    it.each(['live update', 'reconnect refresh', 'metadata acknowledgement'] as const)(
        'backfills an immediate prompt below the old cursor after committed rewind (%s)', async commitDelivery => {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockReset()
            const metadata = { path: '/tmp', host: 'test', flavor: 'opencode' as const }
            const committed = { ...metadata, opencodeRewind: {
                operationId: 'rewind-delivery', nativeSessionId: 'native', workerId: 'worker',
                requestedLocalId: 'removed-turn', nativeMessageId: 'native-removed',
                cutoffSeq: 3, sourceEpoch: 0, sourceMaxSeq: 9, reservationVersion: 2,
                sourceTranscriptHash: 'a'.repeat(64), phase: 'committed' as const
            } }
            let version = 2
            const prompt = { id: 'post-rewind-prompt', seq: 3, createdAt: 3, localId: 'new-prompt',
                content: { role: 'user', content: { type: 'text', text: 'queued during disconnect' },
                    meta: { sentFrom: 'webapp' } } }
            axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) => {
                if (url.endsWith('/messages')) {
                    return { data: { messages: config.params!.afterSeq < prompt.seq ? [prompt] : [] } }
                }
                return { data: { session: { metadataVersion: version, metadata: committed } } }
            })
            const client = new ApiSessionClient('token', createSession({ metadata, metadataVersion: 1 }))
            const socket = socketHarness.sockets[0]
            const received = vi.fn()
            client.onUserMessage(received)
            triggerIncomingUserMessage(socket, { id: 'old-tail', seq: 9, text: 'old local tail', sentFrom: 'cli' })
            if (commitDelivery === 'live update') {
                socket.trigger('update', { body: { t: 'update-session', metadata: { version, value: committed } } })
            } else if (commitDelivery === 'metadata acknowledgement') {
                socket.emitWithAckImpl = async event => event === 'update-metadata'
                    ? { result: 'success', version, metadata: committed } : {}
                client.updateMetadata(meta => ({ ...meta, hostPid: 42 }))
                expect(await client.flushMetadata()).toBe(true)
            }
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            try {
                await vi.waitFor(() => expect(received).toHaveBeenCalledWith(
                    expect.objectContaining({ content: { type: 'text', text: 'queued during disconnect' } }), 'new-prompt'))
                expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                    expect.objectContaining({ params: { afterSeq: 0, limit: 200 } }))
                // The same committed tombstone in later metadata must not
                // repeatedly rewind the cursor or erase ID deduplication.
                version = 3
                socket.trigger('update', { body: { t: 'update-session', metadata: { version, value: committed } } })
                socket.trigger('update', { body: { t: 'new-message', message: prompt } })
                expect(received).toHaveBeenCalledTimes(1)
                triggerIncomingUserMessage(socket, { id: 'later', seq: 6, text: 'later prompt', sentFrom: 'webapp' })
                axiosHarness.get.mockClear()
                socket.connected = false
                socket.trigger('disconnect', 'transport close')
                socket.triggerConnect()
                await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                    expect.objectContaining({ params: { afterSeq: 6, limit: 200 } })))
                expect(received).toHaveBeenCalledTimes(2)
            } finally { client.close() }
        }
    )

    it.each(['reserved', 'prepared', 'unknown', 'rejected'] as const)(
        'does not rewind the delivery cursor for a noncommitted operation (%s)', async phase => {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockReset()
            const metadata = { path: '/tmp', host: 'test', flavor: 'opencode' as const, opencodeRewind: {
                operationId: 'not-committed', nativeSessionId: 'native', workerId: 'worker',
                requestedLocalId: 'removed', nativeMessageId: 'native-removed', cutoffSeq: 3,
                sourceEpoch: 0, sourceMaxSeq: 9, reservationVersion: 2,
                sourceTranscriptHash: 'a'.repeat(64), phase
            } }
            axiosHarness.get.mockImplementation(async (url: string) => url.endsWith('/messages')
                ? { data: { messages: [] } } : { data: { session: { metadataVersion: 2, metadata } } })
            const client = new ApiSessionClient('token', createSession({ metadataVersion: 1,
                metadata: { path: '/tmp', host: 'test', flavor: 'opencode' } }))
            const socket = socketHarness.sockets[0]
            triggerIncomingUserMessage(socket, { id: 'old-tail', seq: 9, text: 'old tail', sentFrom: 'cli' })
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            try {
                await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                    expect.objectContaining({ params: { afterSeq: 9, limit: 200 } })))
            } finally { client.close() }
        }
    )

    it.each([1, 201])('restarts an in-flight old-cursor backfill without losing postcommit progress (%s queued)', async queuedCount => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockReset()
        const metadata = { path: '/tmp', host: 'test', flavor: 'opencode' as const }
        const pending = deferred<{ data: { messages: unknown[] } }>()
        const prompts = Array.from({ length: queuedCount }, (_, index) => ({
            id: `new-after-rewind-${index}`, seq: index + 3, createdAt: index + 3, localId: `new-prompt-${index}`,
            content: { role: 'user', content: { type: 'text', text: `new retained history ${index}` }, meta: { sentFrom: 'webapp' } }
        }))
        axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) => {
            if (!url.endsWith('/messages')) return { data: { session: { metadataVersion: 1, metadata } } }
            if (config.params!.afterSeq === 9) return await pending.promise
            return { data: { messages: prompts.filter(m => m.seq > config.params!.afterSeq).slice(0, 200) } }
        })
        const client = new ApiSessionClient('token', createSession({ metadata, metadataVersion: 1 }))
        const socket = socketHarness.sockets[0]
        const received = vi.fn()
        client.onUserMessage(received)
        triggerIncomingUserMessage(socket, { id: 'old-tail', seq: 9, text: 'old tail', sentFrom: 'cli' })
        socket.connected = false
        socket.trigger('disconnect', 'transport close')
        socket.triggerConnect()
        try {
            await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                expect.objectContaining({ params: { afterSeq: 9, limit: 200 } })))
            // A second reconnect must join the old request, not start another
            // high-cursor backfill while that response is still outstanding.
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            await vi.waitFor(() => expect(axiosHarness.get.mock.calls.filter(([url]) => !String(url).endsWith('/messages'))).toHaveLength(2))
            expect(axiosHarness.get.mock.calls.filter(([url]) => String(url).endsWith('/messages'))).toHaveLength(1)
            const committed = {
                ...metadata, opencodeRewind: {
                    operationId: 'rewind-in-flight', nativeSessionId: 'native', workerId: 'worker',
                    requestedLocalId: 'removed', nativeMessageId: 'native-removed', cutoffSeq: 3,
                    sourceEpoch: 0, sourceMaxSeq: 9, reservationVersion: 2,
                    sourceTranscriptHash: 'a'.repeat(64), phase: 'committed' as const
                }
            }
            socket.trigger('update', { body: { t: 'update-session', metadata: { version: 2, value: committed } } })
            const progressSeq = queuedCount + 20
            triggerIncomingUserMessage(socket, { id: 'postcommit-progress', seq: progressSeq,
                text: 'live postcommit progress', sentFrom: 'webapp' })
            socket.trigger('update', { body: { t: 'update-session', metadata: { version: 3, value: committed } } })
            pending.resolve({ data: { messages: [{ ...prompts[0], id: 'deleted-old-response', seq: 10,
                localId: 'removed-prompt', content: { ...prompts[0].content,
                    content: { type: 'text', text: 'deleted stale response' } } }] } })
            await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(queuedCount + 1))
            expect(received).toHaveBeenCalledWith(expect.objectContaining({
                content: { type: 'text', text: 'new retained history 0' } }), 'new-prompt-0')
            expect(received.mock.calls.some(([, id]) => id === 'removed-prompt')).toBe(false)
            // ID duplicates stay rejected, and the next reconnect starts at the
            // live progress cursor rather than the retained cutoff or old9.
            socket.trigger('update', { body: { t: 'new-message', message: prompts[0] } })
            expect(received).toHaveBeenCalledTimes(queuedCount + 1)
            axiosHarness.get.mockClear()
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'),
                expect.objectContaining({ params: { afterSeq: progressSeq, limit: 200 } })))
        } finally { pending.resolve({ data: { messages: [] } }); client.close() }
    })

    it.each([true, false])('replays explicitly marked native queue input only for shared sessions (%s)', shared => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({
            metadata: { path: '/tmp', host: 'test', capabilities: { concurrentClients: shared } }
        }))
        const socket = socketHarness.sockets[0]
        const received = vi.fn()
        client.onUserMessage(received)
        const message = { id: 'native-queued', seq: 10, localId: 'native-client-id', content: {
            role: 'user', content: { type: 'text', text: 'queued before exit' },
            meta: { sentFrom: 'cli', isNativeQueuedMessage: true }
        } }
        socket.trigger('update', { body: { t: 'new-message', message } })
        socket.trigger('update', { body: { t: 'new-message', message } })
        expect(received).toHaveBeenCalledTimes(shared ? 1 : 0)
        if (shared) expect(received).toHaveBeenCalledWith(expect.objectContaining({
            content: { type: 'text', text: 'queued before exit' }
        }), 'native-client-id')
        client.close()
    })
    it('ignores CLI-originated transcript messages while advancing the incoming cursor', () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const socket = socketHarness.sockets[0]
        if (!socket) throw new Error('expected socket')
        const onUserMessage = vi.fn()
        client.onUserMessage(onUserMessage)

        triggerIncomingUserMessage(socket, {
            id: 'historical-cli-message',
            seq: 10,
            text: 'historical prompt from the local transcript',
            sentFrom: 'cli'
        })
        triggerIncomingUserMessage(socket, {
            seq: 10,
            text: 'legacy duplicate at the filtered cursor',
            sentFrom: 'webapp'
        })
        triggerIncomingUserMessage(socket, {
            id: 'live-web-message',
            seq: 11,
            text: 'new prompt from the phone',
            sentFrom: 'webapp'
        })

        expect(onUserMessage).toHaveBeenCalledTimes(1)
        expect(onUserMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.objectContaining({ text: 'new prompt from the phone' })
            }),
            undefined
        )
        client.close()
    })

    it('delivers only remote prompts from a mixed reconnect backfill', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockReset()
        axiosHarness.get.mockResolvedValue({
            data: {
                messages: [
                    {
                        id: 'backfilled-cli-message',
                        seq: 2,
                        createdAt: 2,
                        localId: null,
                        content: {
                            role: 'user',
                            content: { type: 'text', text: 'historical local prompt' },
                            meta: { sentFrom: 'cli' }
                        }
                    },
                    {
                        id: 'backfilled-web-message',
                        seq: 3,
                        createdAt: 3,
                        localId: null,
                        content: {
                            role: 'user',
                            content: { type: 'text', text: 'remote prompt after reconnect' },
                            meta: { sentFrom: 'webapp' }
                        }
                    }
                ]
            }
        })
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
        const socket = socketHarness.sockets[0]
        if (!socket) throw new Error('expected socket')
        const receivedTexts: string[] = []
        client.onUserMessage((message) => {
            receivedTexts.push(message.content.text)
        })
        triggerIncomingUserMessage(socket, {
            id: 'initial-web-message',
            seq: 1,
            text: 'initial remote prompt',
            sentFrom: 'webapp'
        })

        socket.connected = false
        socket.trigger('disconnect', 'transport close')
        socket.triggerConnect()

        await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledOnce())
        await vi.waitFor(() => expect(receivedTexts).toEqual([
            'initial remote prompt',
            'remote prompt after reconnect'
        ]))
        expect(axiosHarness.get).toHaveBeenCalledWith(
            expect.stringContaining('/cli/sessions/'),
            expect.objectContaining({
                params: { afterSeq: 1, limit: 200 }
            })
        )
        client.close()
    })

    it.each(['webapp', 'telegram-bot'] as const)(
        'delivers %s-originated user messages',
        (sentFrom) => {
            socketHarness.sockets.length = 0
            const client = new ApiSessionClient('token', createSession({ namespace: 'default' }))
            const socket = socketHarness.sockets[0]
            if (!socket) throw new Error('expected socket')
            const onUserMessage = vi.fn()
            client.onUserMessage(onUserMessage)

            triggerIncomingUserMessage(socket, {
                id: `${sentFrom}-message`,
                seq: 1,
                text: `prompt from ${sentFrom}`,
                sentFrom
            })

            expect(onUserMessage).toHaveBeenCalledOnce()
            expect(onUserMessage).toHaveBeenCalledWith(
                expect.objectContaining({
                    meta: { sentFrom }
                }),
                undefined
            )
            client.close()
        }
    )
})

describe('isExternalUserMessage', () => {
    const baseUserMsg = {
        type: 'user' as const,
        uuid: 'test-uuid',
        userType: 'external' as const,
        isSidechain: false,
        message: { role: 'user', content: 'hello' },
    }

    it('returns true for a real user text message', () => {
        expect(isExternalUserMessage(baseUserMsg)).toBe(true)
    })

    it('returns false when isMeta is true (skill injections)', () => {
        expect(isExternalUserMessage({ ...baseUserMsg, isMeta: true })).toBe(false)
    })

    it('returns false when isSidechain is true', () => {
        expect(isExternalUserMessage({ ...baseUserMsg, isSidechain: true })).toBe(false)
    })

    it('returns true when content is an array of text blocks', () => {
        expect(
            isExternalUserMessage({
                ...baseUserMsg,
                message: { role: 'user', content: [{ type: 'text', text: 'hello array' }] },
            } as never)
        ).toBe(true)
    })

    it('returns false when content is a non-text array (tool results)', () => {
        expect(
            isExternalUserMessage({
                ...baseUserMsg,
                message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'y' }] },
            } as never)
        ).toBe(false)
    })

    it('returns false for assistant messages', () => {
        expect(
            isExternalUserMessage({
                type: 'assistant',
                uuid: 'test-uuid',
                message: { role: 'assistant', content: 'hi' },
            } as never)
        ).toBe(false)
    })

    // System-injected content detection
    it('returns false for <task-notification> messages', () => {
        expect(
            isExternalUserMessage({
                ...baseUserMsg,
                message: { role: 'user', content: '<task-notification>\n<task-id>abc123</task-id>\n</task-notification>' },
            })
        ).toBe(false)
    })

    it('returns false for <command-name> messages', () => {
        expect(
            isExternalUserMessage({
                ...baseUserMsg,
                message: { role: 'user', content: '<command-name>/clear</command-name>' },
            })
        ).toBe(false)
    })

    it('returns false for <local-command-caveat> messages', () => {
        expect(
            isExternalUserMessage({
                ...baseUserMsg,
                message: { role: 'user', content: '<local-command-caveat>Caveat: ...</local-command-caveat>' },
            })
        ).toBe(false)
    })

    it('returns false for <system-reminder> messages', () => {
        expect(
            isExternalUserMessage({
                ...baseUserMsg,
                message: { role: 'user', content: '<system-reminder>\nToday is 2026.\n</system-reminder>' },
            })
        ).toBe(false)
    })

    it('returns true for user text that mentions XML-like strings but is not injected', () => {
        expect(
            isExternalUserMessage({
                ...baseUserMsg,
                message: { role: 'user', content: 'How do I use the <task-notification> tag?' },
            })
        ).toBe(true)
    })

    it('returns false for <task-notification> with leading whitespace', () => {
        expect(
            isExternalUserMessage({
                ...baseUserMsg,
                message: { role: 'user', content: '  \n<task-notification>\n<task-id>x</task-id>\n</task-notification>' },
            })
        ).toBe(false)
    })
})

describe('IncomingMessageFilter (the upstream review bot R3 finding #1)', () => {
    it('accepts a mature scheduled message whose seq is below the latest cursor', () => {
        // schedule seq=10, immediate seq=11 acks first → cursor=11.
        // seq=10 matures: seq-only dedup would drop it; id-based dedup must accept.
        const filter = new IncomingMessageFilter()
        expect(filter.accept({ id: 'msg-imm', seq: 11 })).toBe(true)
        expect(filter.accept({ id: 'msg-sched', seq: 10 })).toBe(true)
    })

    it('rejects an exact id duplicate (re-emit on the next mature tick)', () => {
        const filter = new IncomingMessageFilter()
        expect(filter.accept({ id: 'msg-1', seq: 1 })).toBe(true)
        expect(filter.accept({ id: 'msg-1', seq: 1 })).toBe(false)
    })

    it('falls back to seq-only dedup for messages without an id', () => {
        const filter = new IncomingMessageFilter()
        expect(filter.accept({ seq: 5 })).toBe(true)
        // seq <= cursor and no id → drop (legacy behaviour preserved).
        expect(filter.accept({ seq: 4 })).toBe(false)
        expect(filter.accept({ seq: 5 })).toBe(false)
    })

    it('advances cursorSeq monotonically regardless of arrival order', () => {
        const filter = new IncomingMessageFilter()
        filter.accept({ id: 'a', seq: 11 })
        filter.accept({ id: 'b', seq: 10 })
        expect(filter.cursorSeq()).toBe(11)
    })

    it('rewinds only the sequence cursor and preserves seen IDs, including an empty retained prefix', () => {
        const filter = new IncomingMessageFilter()
        filter.accept({ id: 'old-tail', seq: 9 })
        filter.rewindCursor(2)
        expect(filter.cursorSeq()).toBe(2)
        expect(filter.accept({ id: 'old-tail', seq: 9 })).toBe(false)
        expect(filter.accept({ id: 'new-prompt', seq: 3 })).toBe(true)
        filter.rewindCursor(8)
        expect(filter.cursorSeq()).toBe(3)
        filter.rewindCursor(0)
        expect(filter.cursorSeq()).toBe(0)
        expect(filter.accept({ id: 'first-new-turn', seq: 1 })).toBe(true)
        expect(filter.accept({ id: 'new-prompt', seq: 3 })).toBe(false)
    })

    it('bounds the seen-id set to the configured capacity (LRU eviction)', () => {
        const filter = new IncomingMessageFilter(3)
        filter.accept({ id: 'a', seq: 1 })
        filter.accept({ id: 'b', seq: 2 })
        filter.accept({ id: 'c', seq: 3 })
        filter.accept({ id: 'd', seq: 4 })
        // 'a' should have been evicted — re-presenting it is treated as new.
        expect(filter.accept({ id: 'a', seq: 5 })).toBe(true)
        // 'd' is still in the set.
        expect(filter.accept({ id: 'd', seq: 6 })).toBe(false)
    })

    it('refreshes recency on dedup hit so re-emits survive bursts of unrelated ids', () => {
        // Models the documented contract: the hub re-emits the same id every 5 s
        // until the CLI acks.  If the dedup were FIFO (insert-order only), a
        // burst of capacity-many unrelated ids between re-emits would evict the
        // pending id and the next re-emit would double-deliver.
        const filter = new IncomingMessageFilter(3)
        // Pre-fill so 'pending' is not at the head.
        filter.accept({ id: 'a', seq: 1 })
        filter.accept({ id: 'pending', seq: 2 })
        filter.accept({ id: 'b', seq: 3 })
        // Re-emit pending → recency refresh moves it to the tail.
        expect(filter.accept({ id: 'pending', seq: 4 })).toBe(false)
        // Burst that evicts oldest entries.  Without the refresh 'pending' would
        // be at insert position 2 and would be evicted; with the refresh it is
        // now the newest entry and survives.
        filter.accept({ id: 'c', seq: 5 })
        filter.accept({ id: 'd', seq: 6 })
        // 'a' (oldest) and then 'b' should have been evicted; 'pending' must
        // still dedup.
        expect(filter.accept({ id: 'pending', seq: 7 })).toBe(false)
        expect(filter.accept({ id: 'a', seq: 8 })).toBe(true)
        expect(filter.accept({ id: 'b', seq: 9 })).toBe(true)
    })
})

describe('strict OpenCode rewind metadata and socket entry', () => {
    type StrictReader = { readRewindMetadata(): Promise<{ metadata: NonNullable<Session['metadata']>; version: number } | null> };
    it('returns the parsed equal-version REST snapshot itself without rewriting the equal-version cache', async () => {
        const cached = { path: '/cached', host: 'test', name: 'cached' };
        const authoritative = { path: '/fresh', host: 'test', name: 'fresh' };
        const client = new ApiSessionClient('test-token', createSession({ metadataVersion: 10, metadata: cached }));
        try {
            axiosHarness.get.mockResolvedValue({ data: { session: { metadataVersion: 10, metadata: authoritative } } });
            expect(await (client as unknown as StrictReader).readRewindMetadata()).toEqual({ metadata: authoritative, version: 10 });
            expect(client.getMetadata()).toMatchObject(cached);
        } finally { client.close(); }
    });

    it('rejects null, malformed, stale and failed strict metadata snapshots', async () => {
        const client = new ApiSessionClient('test-token', createSession({ metadataVersion: 10, metadata: { path: '/cached', host: 'test' } }));
        try {
            for (const session of [{ metadataVersion: 11, metadata: null }, { metadataVersion: 11, metadata: { titleLocked: true } },
                { metadataVersion: 9, metadata: { path: '/stale', host: 'test' } }]) {
                axiosHarness.get.mockResolvedValue({ data: { session } });
                expect(await (client as unknown as StrictReader).readRewindMetadata()).toBeNull();
            }
            axiosHarness.get.mockRejectedValue(new Error('offline'));
            expect(await (client as unknown as StrictReader).readRewindMetadata()).toBeNull();
        } finally { client.close(); }
    });

    it('rejects a snapshot superseded by a socket version while REST is in flight', async () => {
        const client = new ApiSessionClient('test-token', createSession({ metadataVersion: 10, metadata: { path: '/old', host: 'test' } }));
        const socket = socketHarness.sockets.at(-1)!; const held = deferred<unknown>();
        try {
            axiosHarness.get.mockReturnValue(held.promise);
            const reading = (client as unknown as StrictReader).readRewindMetadata();
            socket.trigger('update', { body: { t: 'update-session', metadata: { version: 12, value: { path: '/new', host: 'test' } } } });
            held.resolve({ data: { session: { metadataVersion: 11, metadata: { path: '/stale', host: 'test' } } } });
            expect(await reading).toBeNull();
            expect(client.getMetadata()).toMatchObject({ path: '/new' });
        } finally { client.close(); }
    });

    it('does not invent authoritative absence or materialize a lazy pending session', async () => {
        const materialize = vi.fn(async () => createSession());
        const client = new ApiSessionClient('test-token', createSession(), { materialize });
        try {
            axiosHarness.get.mockClear();
            expect(await client.readRewindMetadata()).toBeNull();
            expect(axiosHarness.get).not.toHaveBeenCalled();
            expect(materialize).not.toHaveBeenCalled();
        } finally { client.close(); }
    });

    it('emits a synchronous opt-in reconnect start before REST and queued acknowledgement', async () => {
        const client = new ApiSessionClient('test-token', createSession({ metadataVersion: 1, metadata: { path: '/fixture', host: 'test' } }));
        const socket = socketHarness.sockets.at(-1)!; const held = deferred<unknown>(); const gate = new OpenCodeRuntimeGate();
        await new Promise<void>(resolve => setImmediate(resolve));
        const queue = new MessageQueue2<{ permissionMode: 'default' }>(() => 'mode'); const acknowledged = vi.fn();
        queue.beforeDequeue = () => { gate.enterRuntime(); }; queue.onBatchConsumed = acknowledged;
        let fence: symbol | undefined; const order: string[] = [];
        const rpcConnect = vi.spyOn(client.rpcHandlerManager, 'onSocketConnect').mockImplementation(() => { order.push('rpc'); });
        client.on('connection-start', () => { order.push('start'); fence = (gate as unknown as { acquireEntryFence(): symbol }).acquireEntryFence(); });
        client.on('connected', () => { order.push('connected'); });
        try {
            axiosHarness.get.mockImplementation(() => { order.push('REST'); return held.promise; });
            queue.push('queued input', { permissionMode: 'default' }, 'queued'); socket.triggerConnect();
            expect(order[0]).toBe('start'); expect(gate.isBlocked()).toBe(true);
            expect(order.indexOf('rpc')).toBeGreaterThan(order.indexOf('start'));
            expect(order.indexOf('REST')).toBeGreaterThan(order.indexOf('rpc'));
            await expect(queue.waitForMessagesAndGetAsString()).rejects.toThrow('reconciliation');
            expect(acknowledged).not.toHaveBeenCalled(); expect(queue.size()).toBe(1);
            expect(order).not.toContain('connected');
        } finally {
            held.resolve({ data: { session: { metadataVersion: 1, metadata: { path: '/fixture', host: 'test' } } } });
            rpcConnect.mockRestore();
            if (fence) (gate as unknown as { releaseEntryFence(token: symbol): void }).releaseEntryFence(fence);
            queue.close(); client.close();
        }
    });
});

describe('explicit title action metadata refresh', () => {
    it('observes user lock changes without rolling back a newer socket metadata version', async () => {
        const client = new ApiSessionClient('test-token', createSession({
            metadataVersion: 10, metadata: { path: '/tmp', host: 'test', name: 'Pinned', titleLocked: true }
        }))
        try {
            axiosHarness.get.mockResolvedValue({ data: { session: {
                metadataVersion: 11, metadata: { path: '/tmp', host: 'test', name: 'Pinned', titleLocked: false }
            } } })
            expect(await client.refreshMetadata()).toBe(true)
            expect(client.getMetadata()?.titleLocked).toBe(false)
            axiosHarness.get.mockResolvedValue({ data: { session: {
                metadataVersion: 9, metadata: { path: '/tmp', host: 'test', name: 'Old', titleLocked: true }
            } } })
            expect(await client.refreshMetadata()).toBe(true)
            expect(client.getMetadata()).toMatchObject({ name: 'Pinned', titleLocked: false })
        } finally { client.close() }
    })

    it('reports an unavailable or malformed Hub response instead of trusting cached lock state', async () => {
        const client = new ApiSessionClient('test-token', createSession())
        try {
            axiosHarness.get.mockRejectedValue(new Error('Offline'))
            expect(await client.refreshMetadata()).toBe(false)
            axiosHarness.get.mockResolvedValue({ data: { session: { metadataVersion: 99, metadata: { titleLocked: true } } } })
            expect(await client.refreshMetadata()).toBe(false)
        } finally { client.close() }
    })
})

describe('ApiSessionClient runtime heartbeat', () => {
    it('replays the latest runtime when the socket connects (#2053)', () => {
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets.at(-1)!
        socket.connected = false
        socket.emitted.length = 0

        client.keepAlive(true, 'remote', { permissionMode: 'bypassPermissions' })
        expect(socket.emitted).toEqual([])

        socket.triggerConnect()
        expect(socket.emitted.filter((entry) => entry.event === 'session-alive').map((entry) => entry.args[0])).toEqual([
            { sid: client.sessionId, time: expect.any(Number), thinking: true, mode: 'remote', permissionMode: 'bypassPermissions', deliveryVerify: false }
        ])
        client.close()
    })

    it('names in each heartbeat what the launcher holds, so the hub sends only what is missing — and nothing when it holds nothing or gave no source', () => {
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets.at(-1)!
        socket.emitted.length = 0
        const lastHeartbeat = () => socket.emitted.filter((entry) => entry.event === 'session-alive').map((entry) => entry.args[0]).at(-1)

        client.keepAlive(false, 'remote')
        expect(lastHeartbeat()).not.toHaveProperty('heldLocalIds')

        let held: string[] | null = []
        client.setHeldLocalIdsSource(() => held)
        client.keepAlive(false, 'remote')
        expect(lastHeartbeat()).not.toHaveProperty('heldLocalIds')

        held = ['lid-a', 'lid-b']
        client.keepAlive(false, 'remote')
        expect(lastHeartbeat()).toMatchObject({ sid: client.sessionId, thinking: false, mode: 'remote', heldLocalIds: ['lid-a', 'lid-b'] })

        // Too many to name whole: the field is left out, and the hub replays everything.
        held = null
        client.keepAlive(false, 'remote')
        expect(lastHeartbeat()).not.toHaveProperty('heldLocalIds')
        client.close()
    })

    it('releases queued messages, latestKeepAlive, and terminal replay buffer on close()', () => {
        const client = new ApiSessionClient('token', createSession())
        client.emitAgentTerminalOutput('x'.repeat(4096))
        client.keepAlive(true, 'remote', { model: 'gpt-5' })
        const internals = client as unknown as {
            pendingMessages: unknown[]
            pendingHubPromptEchoes: unknown[]
            agentTerminalLocalBuffer: string
            latestKeepAlive: unknown
        }
        internals.pendingMessages.push({ message: { role: 'user', content: { type: 'text', text: 'queued' } } })
        internals.pendingHubPromptEchoes.push({ text: 'echo', localIds: ['loc-1'] })

        client.close()

        expect(internals.agentTerminalLocalBuffer).toBe('')
        expect(internals.pendingMessages).toEqual([])
        expect(internals.pendingHubPromptEchoes).toEqual([])
        expect(internals.latestKeepAlive).toBeNull()
    })
})


describe('ApiSessionClient durable status identity', () => {
    it('preserves an explicit Hub localId independently of the inner event ID', () => {
        socketHarness.sockets.length = 0;
        const client = new ApiSessionClient('token', createSession({ namespace: 'default' }));
        client.sendSessionEvent({ type: 'message', message: 'Compaction started' }, 'event-id', { localId: 'native-apply:started' });
        const sent = socketHarness.sockets[0]!.emitted.find(entry => entry.event === 'message');
        expect(sent?.args[0]).toMatchObject({ localId: 'native-apply:started', message: { content: { id: 'event-id', type: 'event', data: { type: 'message', message: 'Compaction started' } } } });
        client.close();
    });
});

describe('ApiSessionClient metadata cancellation and reconnect ordering', () => {
    it('abandons a retrying updateMetadata write without sending when signal aborts', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
        const client = new ApiSessionClient('token', createSession({
            namespace: 'default',
            metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
            metadataVersion: 1
        }))
        const socket = socketHarness.sockets[0]!
        let attempts = 0
        const abortController = new AbortController()
        socket.emitWithAckImpl = async (event) => {
            if (event !== 'update-metadata') return {}
            attempts += 1
            abortController.abort()
            throw new Error('transient failure')
        }

        client.updateMetadata((meta) => ({ ...meta, name: 'pending' }), { signal: abortController.signal })
        await vi.waitFor(() => expect(attempts).toBe(1))

        expect(await client.flushMetadata(5_000)).toBe(true)
        expect(attempts).toBe(1)
        expect(client.getMetadata()?.name).toBeUndefined()
        client.close()
    })

    it('does not emit update-metadata while disconnected and skips if aborted before reconnect', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
        const client = new ApiSessionClient('token', createSession({
            namespace: 'default',
            metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
            metadataVersion: 1
        }))
        const socket = socketHarness.sockets[0]!
        socket.connected = false
        let emitCalls = 0
        const abortController = new AbortController()
        socket.emitWithAckImpl = async (event) => {
            if (event === 'update-metadata') emitCalls += 1
            return { result: 'success', version: 2, metadata: { path: '/tmp', host: 'h', flavor: 'claude' } }
        }

        client.updateMetadata((meta) => ({ ...meta, name: 'pending' }), { signal: abortController.signal })
        await new Promise((r) => setTimeout(r, 50))
        expect(emitCalls).toBe(0)

        abortController.abort()
        socket.triggerConnect()
        expect(await client.flushMetadata(5_000)).toBe(true)
        expect(emitCalls).toBe(0)
        client.close()
    })

    it('invokes onReconnect after refreshMetadata completes on reconnect', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockClear()
        const client = new ApiSessionClient('token', createSession({
            namespace: 'default',
            metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
            metadataVersion: 1
        }))
        const socket = socketHarness.sockets[0]!

        const refreshDeferred = deferred<{ data: { session: { metadataVersion: number; metadata: Record<string, unknown> } } }>()
        axiosHarness.get.mockImplementation(async (url: string) => {
            if (String(url).includes('/messages')) return { data: { messages: [] } }
            return await refreshDeferred.promise
        })

        let observedName: unknown = 'not-called'
        client.onReconnect(() => {
            observedName = client.getMetadata()?.name ?? null
        })

        socket.connected = false
        socket.trigger('disconnect', 'transport close')
        socket.triggerConnect()

        await new Promise((r) => setTimeout(r, 20))
        expect(observedName).toBe('not-called')

        refreshDeferred.resolve({
            data: {
                session: {
                    metadataVersion: 2,
                    metadata: { path: '/tmp', host: 'h', flavor: 'claude', name: 'Refreshed' }
                }
            }
        })

        await vi.waitFor(() => expect(observedName).toBe('Refreshed'))
        client.close()
    })

    it('does not apply a delayed ack locally after AbortSignal aborts (item 2)', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
        const client = new ApiSessionClient('token', createSession({
            namespace: 'default',
            metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
            metadataVersion: 1
        }))
        const socket = socketHarness.sockets[0]!
        const ackDeferred = deferred<Record<string, unknown>>()
        let emitCalls = 0
        socket.emitWithAckImpl = async (event, payload) => {
            if (event !== 'update-metadata') return {}
            emitCalls += 1
            if (emitCalls === 1) {
                return await ackDeferred.promise
            }
            const req = payload as { expectedVersion: number }
            // Hub already cleared claudeRewind at version 3 via rejected RPC.
            if (req.expectedVersion < 3) {
                return {
                    result: 'version-mismatch',
                    version: 3,
                    metadata: { path: '/tmp', host: 'h', flavor: 'claude' }
                }
            }
            return {
                result: 'success',
                version: 4,
                metadata: { ...(payload as { metadata: Record<string, unknown> }).metadata }
            }
        }

        const abortController = new AbortController()
        client.updateMetadata(
            (meta) => ({
                ...meta,
                claudeRewind: {
                    targetLocalId: 'm1',
                    truncateFromLocalId: 'm1',
                    keepBoundary: 'uuid-0',
                    droppedPrompts: ['uuid-1']
                }
            }),
            { signal: abortController.signal }
        )

        await vi.waitFor(() => expect(emitCalls).toBe(1))
        abortController.abort()
        // The delayed ack for the aborted write arrives after abort.
        ackDeferred.resolve({
            result: 'success',
            version: 2,
            metadata: {
                path: '/tmp',
                host: 'h',
                flavor: 'claude',
                claudeRewind: {
                    targetLocalId: 'm1',
                    truncateFromLocalId: 'm1',
                    keepBoundary: 'uuid-0',
                    droppedPrompts: ['uuid-1']
                }
            }
        })

        expect(await client.flushMetadata(5_000)).toBe(true)
        // Must NOT regain claudeRewind locally after abort.
        expect(client.getMetadata()?.claudeRewind).toBeUndefined()

        // Subsequent write recovers via version-mismatch without resurrecting claudeRewind.
        client.updateMetadata((meta) => ({ ...meta, name: 'AfterClear' }))
        expect(await client.flushMetadata(5_000)).toBe(true)
        expect(client.getMetadata()?.claudeRewind).toBeUndefined()
        expect(client.getMetadata()?.name).toBe('AfterClear')
        client.close()
    })

    it('passes metadataRefreshed flag to onReconnect handler on success vs failure (item 3a)', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockClear()
        const client = new ApiSessionClient('token', createSession({
            namespace: 'default',
            metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
            metadataVersion: 1
        }))
        const socket = socketHarness.sockets[0]!
        const seenFlags: Array<boolean | undefined> = []
        client.onReconnect((refreshed?: boolean) => {
            seenFlags.push(refreshed)
        })

        axiosHarness.get.mockImplementation(async (url: string) => {
            if (String(url).includes('/messages')) return { data: { messages: [] } }
            return { data: { session: { metadataVersion: 2, metadata: { path: '/tmp', host: 'h', flavor: 'claude' } } } }
        })
        socket.connected = false
        socket.trigger('disconnect', 'transport close')
        socket.triggerConnect()
        await vi.waitFor(() => expect(seenFlags).toEqual([true]))

        axiosHarness.get.mockImplementation(async (url: string) => {
            if (String(url).includes('/messages')) return { data: { messages: [] } }
            throw new Error('network down')
        })
        socket.connected = false
        socket.trigger('disconnect', 'transport close')
        socket.triggerConnect()
        await vi.waitFor(() => expect(seenFlags).toEqual([true, false]))
        client.close()
    })

    it('stops retrying updateMetadata when close() transitions state to closed (item 4)', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
        const client = new ApiSessionClient('token', createSession({
            namespace: 'default',
            metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
            metadataVersion: 1
        }))
        const socket = socketHarness.sockets[0]!
        socket.connected = false
        let handlerCalls = 0
        client.updateMetadata((meta) => {
            handlerCalls += 1
            return { ...meta, name: 'pending' }
        })

        await vi.waitFor(() => expect(handlerCalls).toBeGreaterThanOrEqual(1))
        client.close()
        const callsAtClose = handlerCalls

        // Without stopping on closed state, backoff keeps retrying every 250-1000ms forever.
        await new Promise((r) => setTimeout(r, 1_100))
        expect(handlerCalls).toBe(callsAtClose)
    })

    it('retries timed-out updateMetadata ack, releases metadataLock, and allows subsequent writes', async () => {
        vi.useFakeTimers()
        try {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
            const client = new ApiSessionClient('token', createSession({
                namespace: 'default',
                metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
                metadataVersion: 1
            }))
            const socket = socketHarness.sockets[0]!
            const firstEmitStarted = deferred<void>()
            let secondEmitAcked = false
            let thirdEmitAcked = false
            const seenNames: Array<unknown> = []

            let emitCalls = 0
            socket.emitWithAckImpl = async (event, payload) => {
                if (event !== 'update-metadata') return {}
                emitCalls += 1
                const req = payload as { expectedVersion: number; metadata: Record<string, unknown> }
                seenNames.push(req.metadata.name)
                if (emitCalls === 1) {
                    firstEmitStarted.resolve()
                    return await new Promise<never>(() => {})
                }
                if (emitCalls === 2) {
                    secondEmitAcked = true
                    return {
                        result: 'success',
                        version: req.expectedVersion + 1,
                        metadata: req.metadata
                    }
                }
                thirdEmitAcked = true
                return {
                    result: 'success',
                    version: req.expectedVersion + 1,
                    metadata: req.metadata
                }
            }

            client.updateMetadata((meta) => ({ ...meta, name: 'first' }))
            client.updateMetadata((meta) => ({ ...meta, name: 'second' }))

            await firstEmitStarted.promise
            // Before the fix, update-metadata uses untimed emitWithAck, so advancing past 5s + backoff never retries.
            await vi.advanceTimersByTimeAsync(5_000)
            await vi.advanceTimersByTimeAsync(1_100)
            await vi.advanceTimersByTimeAsync(10)

            expect(socket.timeoutEmits.filter((entry) => entry.event === 'update-metadata')).toEqual([
                { event: 'update-metadata', ms: 5_000 },
                { event: 'update-metadata', ms: 5_000 },
                { event: 'update-metadata', ms: 5_000 }
            ])
            expect(secondEmitAcked).toBe(true)
            expect(thirdEmitAcked).toBe(true)
            expect(seenNames).toEqual(['first', 'first', 'second'])
            expect(client.getMetadata()?.name).toBe('second')
            client.close()
        } finally {
            vi.useRealTimers()
        }
    })

    it('stops retrying an aborted updateMetadata write after ack timeout and releases metadataLock', async () => {
        vi.useFakeTimers()
        try {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
            const client = new ApiSessionClient('token', createSession({
                namespace: 'default',
                metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
                metadataVersion: 1
            }))
            const socket = socketHarness.sockets[0]!
            const firstEmitStarted = deferred<void>()
            let subsequentAcked = false
            const emittedNames: Array<unknown> = []

            let emitCalls = 0
            socket.emitWithAckImpl = async (event, payload) => {
                if (event !== 'update-metadata') return {}
                emitCalls += 1
                const req = payload as { expectedVersion: number; metadata: Record<string, unknown> }
                emittedNames.push(req.metadata.name)
                if (emitCalls === 1) {
                    firstEmitStarted.resolve()
                    return await new Promise<never>(() => {})
                }
                subsequentAcked = true
                return {
                    result: 'success',
                    version: req.expectedVersion + 1,
                    metadata: req.metadata
                }
            }

            const abortController = new AbortController()
            client.updateMetadata(
                (meta) => ({ ...meta, name: 'aborted-intent' }),
                { signal: abortController.signal }
            )

            await firstEmitStarted.promise
            abortController.abort()
            client.updateMetadata((meta) => ({ ...meta, name: 'after-abort' }))

            await vi.advanceTimersByTimeAsync(5_000)
            await vi.advanceTimersByTimeAsync(1_100)
            await vi.advanceTimersByTimeAsync(10)

            expect(subsequentAcked).toBe(true)
            expect(socket.timeoutEmits.filter((entry) => entry.event === 'update-metadata')).toEqual([
                { event: 'update-metadata', ms: 5_000 },
                { event: 'update-metadata', ms: 5_000 }
            ])
            expect(emittedNames).toEqual(['aborted-intent', 'after-abort'])
            expect(client.getMetadata()?.name).toBe('after-abort')
            client.close()
        } finally {
            vi.useRealTimers()
        }
    })
})

describe('ApiSessionClient ACK closed loop and LRU isolation (#15)', () => {
    const remoteUser = (id: string, seq: number, localId: string, invokedAt?: number | null) => ({
        id,
        seq,
        createdAt: seq,
        localId,
        ...(invokedAt === undefined ? {} : { invokedAt }),
        content: {
            role: 'user',
            content: { type: 'text', text: `prompt-${localId}` },
            meta: { sentFrom: 'webapp' }
        }
    })
    const agentRow = (seq: number) => ({
        id: `agent-${seq}`,
        seq,
        createdAt: seq,
        localId: null,
        content: {
            role: 'agent',
            content: { type: 'output', data: { type: 'text', text: `out-${seq}` } }
        }
    })

    it('skips live historical rows with invocation evidence even on a fresh client', () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        const received = vi.fn()
        client.onUserMessage(received)
        try {
            const history = { ...remoteUser('old', 5, 'old-id'), invokedAt: 123 }
            socket.trigger('update', { body: { t: 'new-message', message: history } })
            socket.trigger('update', { body: { t: 'new-message', message: remoteUser('fresh', 4, 'fresh-id') } })
            expect(received.mock.calls.map(call => call[1])).toEqual(['fresh-id'])
            expect(socket.ackEmits.filter(e => e.event === 'messages-consumed')).toHaveLength(0)
        } finally {
            client.close()
        }
    })

    it('re-emits messages-consumed on duplicate replay of an already-consumed prompt (S5a), without re-enqueueing', () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        const received = vi.fn()
        client.onUserMessage(received)
        try {
            const msg = remoteUser('hub-1', 1, 'lid-1')
            socket.trigger('update', { body: { t: 'new-message', message: msg } })
            expect(received).toHaveBeenCalledTimes(1)

            // Agent consumes M1 and emits messages-consumed (imagine this emit was lost on a half-open socket).
            client.emitMessagesConsumed(['lid-1'], { steered: true })
            socket.ackEmits.length = 0

            // Hub replays M1 on reconnect because it never received the ACK.
            socket.trigger('update', { body: { t: 'new-message', message: msg } })
            expect(received).toHaveBeenCalledTimes(1)
            expect(socket.ackEmits.filter((e) => e.event === 'messages-consumed').map((e) => e.args[0])).toEqual([
                { sid: '11111111-1111-4111-8111-111111111111', localIds: ['lid-1'], steered: true }
            ])
        } finally {
            client.close()
        }
    })

    it('does NOT emit messages-consumed on duplicate replay of a prompt still waiting locally (not yet consumed)', () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        const received = vi.fn()
        client.onUserMessage(received)
        try {
            const msg = remoteUser('hub-2', 1, 'lid-2')
            socket.trigger('update', { body: { t: 'new-message', message: msg } })
            expect(received).toHaveBeenCalledTimes(1)
            socket.ackEmits.length = 0

            // Replayed before the agent has dequeued/consumed it: drop duplicate, do NOT falsely ACK.
            socket.trigger('update', { body: { t: 'new-message', message: msg } })
            expect(received).toHaveBeenCalledTimes(1)
            expect(socket.ackEmits.filter((e) => e.event === 'messages-consumed')).toHaveLength(0)
        } finally {
            client.close()
        }
    })

    it('does not let 270 agent rows in backfill evict a user prompt from the 256-entry LRU, and closes S5b on replay', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockReset()
        const agentBurst = Array.from({ length: 270 }, (_, i) => agentRow(i + 2))
        axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number; limit?: number } }) => {
            if (!url.endsWith('/messages')) {
                return { data: { session: { metadataVersion: 0, metadata: null } } }
            }
            const afterSeq = config.params?.afterSeq ?? 0
            const limit = config.params?.limit ?? 200
            return { data: { messages: agentBurst.filter((m) => m.seq > afterSeq).slice(0, limit) } }
        })
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        // Match the real Core receipt; an empty payload is not proof of durable consumption.
        socket.emitWithAckImpl = async () => ({ ok: true })
        const received = vi.fn()
        client.onUserMessage(received)
        try {
            const m1 = remoteUser('hub-m1', 1, 'lid-m1')
            socket.trigger('update', { body: { t: 'new-message', message: m1 } })
            expect(received).toHaveBeenCalledTimes(1)
            client.emitMessagesConsumed(['lid-m1'])
            await vi.waitFor(() => {
                expect((client as unknown as { pendingConsumedAcks: Map<string, unknown> }).pendingConsumedAcks.size).toBe(0)
            })

            // Reconnect against an older hub that still returns 270 agent rows on backfill.
            socket.ackEmits.length = 0
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()

            await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'), expect.anything()))
            await vi.waitFor(() => expect((client as unknown as { backfillInFlight: Promise<void> | null }).backfillInFlight).toBeNull())

            // Cursor advanced past all 270 agent rows, yet M1 was NOT evicted from seenIds.
            const filter = (client as unknown as { incomingFilter: { cursorSeq: () => number | null; seenIds: Set<string> } }).incomingFilter
            expect(filter.cursorSeq()).toBe(271)
            expect(filter.seenIds.has('hub-m1')).toBe(true)

            // Hub's session-alive replay arrives for M1: still deduped (runs=1) and re-ACKed.
            socket.trigger('update', { body: { t: 'new-message', message: m1 } })
            expect(received).toHaveBeenCalledTimes(1)
            expect(socket.ackEmits.filter((e) => e.event === 'messages-consumed').map((e) => e.args[0])).toEqual([
                { sid: '11111111-1111-4111-8111-111111111111', localIds: ['lid-m1'] }
            ])
        } finally {
            client.close()
        }
    })

    it('stops a second run and re-ACKs even if >256 later user prompts evicted the message id from seenIds', () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        const received = vi.fn()
        client.onUserMessage(received)
        try {
            const m1 = remoteUser('hub-old', 1, 'lid-old')
            socket.trigger('update', { body: { t: 'new-message', message: m1 } })
            client.emitMessagesConsumed(['lid-old'])

            // 260 distinct user prompts evict hub-old from the 256-entry seenIds LRU.
            for (let i = 2; i <= 261; i++) {
                socket.trigger('update', { body: { t: 'new-message', message: remoteUser(`hub-u-${i}`, i, `lid-u-${i}`) } })
            }
            const filter = (client as unknown as { incomingFilter: { seenIds: Set<string> } }).incomingFilter
            expect(filter.seenIds.has('hub-old')).toBe(false)
            expect(received).toHaveBeenCalledTimes(261)

            socket.ackEmits.length = 0
            socket.trigger('update', { body: { t: 'new-message', message: m1 } })
            expect(received).toHaveBeenCalledTimes(261)
            expect(socket.ackEmits.filter((e) => e.event === 'messages-consumed').map((e) => e.args[0])).toEqual([
                { sid: '11111111-1111-4111-8111-111111111111', localIds: ['lid-old'] }
            ])
        } finally {
            client.close()
        }
    })

    it('skips user rows with invokedAt != null during non-rewind backfill without occupying seenIds', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockReset()
        const backfilled = [
            remoteUser('hub-invoked', 2, 'lid-invoked', 1700000000),
            remoteUser('hub-pending', 3, 'lid-pending', null)
        ]
        axiosHarness.get.mockImplementation(async (url: string, config: { params?: { afterSeq: number } }) =>
            url.endsWith('/messages')
                ? { data: { messages: backfilled.filter((m) => m.seq > (config.params?.afterSeq ?? 0)) } }
                : { data: { session: { metadataVersion: 0, metadata: null } } })

        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        const received = vi.fn()
        client.onUserMessage(received)
        try {
            socket.trigger('update', { body: { t: 'new-message', message: remoteUser('hub-1', 1, 'lid-1') } })
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()

            await vi.waitFor(() => expect(axiosHarness.get).toHaveBeenCalledWith(expect.stringContaining('/messages'), expect.anything()))
            await vi.waitFor(() => expect((client as unknown as { backfillInFlight: Promise<void> | null }).backfillInFlight).toBeNull())

            expect(received.mock.calls.map(([, lid]) => lid)).toEqual(['lid-1', 'lid-pending'])
            const filter = (client as unknown as { incomingFilter: { seenIds: Set<string> } }).incomingFilter
            expect(filter.seenIds.has('hub-invoked')).toBe(false)
            expect(filter.seenIds.has('hub-pending')).toBe(true)
        } finally {
            client.close()
        }
    })
})

describe('ApiSessionClient updateAgentState ack timeout and reconnect', () => {
    it('retries timed-out updateAgentState ack, releases agentStateLock, and allows subsequent writes', async () => {
        vi.useFakeTimers()
        try {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
            const client = new ApiSessionClient('token', createSession({
                namespace: 'default',
                metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
                agentState: { controlledByUser: false },
                agentStateVersion: 1
            }))
            const socket = socketHarness.sockets[0]!
            const firstEmitStarted = deferred<void>()
            let secondEmitAcked = false
            let thirdEmitAcked = false
            const seenProposals: Array<unknown> = []

            let emitCalls = 0
            socket.emitWithAckImpl = async (event, payload) => {
                if (event !== 'update-state') return {}
                emitCalls += 1
                const req = payload as { expectedVersion: number; agentState: Record<string, unknown> }
                seenProposals.push(req.agentState.codexPlanProposalId)
                if (emitCalls === 1) {
                    firstEmitStarted.resolve()
                    return await new Promise<never>(() => {})
                }
                if (emitCalls === 2) {
                    secondEmitAcked = true
                    return {
                        result: 'success',
                        version: req.expectedVersion + 1,
                        agentState: req.agentState
                    }
                }
                thirdEmitAcked = true
                return {
                    result: 'success',
                    version: req.expectedVersion + 1,
                    agentState: req.agentState
                }
            }

            client.updateAgentState((state) => ({ ...state, codexPlanProposalId: 'first' }))
            client.updateAgentState((state) => ({ ...state, codexPlanProposalId: 'second' }))

            await firstEmitStarted.promise
            // Before the fix, update-state uses untimed emitWithAck, so advancing past 5s + backoff never retries
            // and agentStateLock stays wedged forever.
            await vi.advanceTimersByTimeAsync(5_000)
            await vi.advanceTimersByTimeAsync(1_100)
            await vi.advanceTimersByTimeAsync(10)

            expect(socket.timeoutEmits.filter((entry) => entry.event === 'update-state')).toEqual([
                { event: 'update-state', ms: 5_000 },
                { event: 'update-state', ms: 5_000 },
                { event: 'update-state', ms: 5_000 }
            ])
            expect(secondEmitAcked).toBe(true)
            expect(thirdEmitAcked).toBe(true)
            expect(seenProposals).toEqual(['first', 'first', 'second'])
            expect(client.getAgentStateSnapshot()?.codexPlanProposalId).toBe('second')
            client.close()
        } finally {
            vi.useRealTimers()
        }
    })

    it('waits in backoff while disconnected and sends updateAgentState once the socket reconnects', async () => {
        vi.useFakeTimers()
        try {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
            const client = new ApiSessionClient('token', createSession({
                namespace: 'default',
                metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
                agentState: { controlledByUser: false },
                agentStateVersion: 1
            }))
            const socket = socketHarness.sockets[0]!
            socket.connected = false

            let emitCalls = 0
            socket.emitWithAckImpl = async (event, payload) => {
                if (event !== 'update-state') return {}
                emitCalls += 1
                const req = payload as { expectedVersion: number; agentState: Record<string, unknown> }
                return {
                    result: 'success',
                    version: req.expectedVersion + 1,
                    agentState: req.agentState
                }
            }

            client.updateAgentState((state) => ({ ...state, steeringActive: true }))
            await vi.advanceTimersByTimeAsync(100)
            // Must not emit into a disconnected socket and wait forever for an ack.
            expect(emitCalls).toBe(0)

            socket.triggerConnect()
            await vi.advanceTimersByTimeAsync(1_100)

            expect(emitCalls).toBe(1)
            expect(socket.timeoutEmits.filter((entry) => entry.event === 'update-state')).toEqual([
                { event: 'update-state', ms: 5_000 }
            ])
            expect(client.getAgentStateSnapshot()?.steeringActive).toBe(true)
            client.close()
        } finally {
            vi.useRealTimers()
        }
    })

    it('stops retrying updateAgentState after timeout when close() transitions state to closed', async () => {
        vi.useFakeTimers()
        try {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
            const client = new ApiSessionClient('token', createSession({
                namespace: 'default',
                metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
                agentState: { controlledByUser: false },
                agentStateVersion: 1
            }))
            const socket = socketHarness.sockets[0]!
            const firstEmitStarted = deferred<void>()
            let handlerCalls = 0
            let emitCalls = 0

            socket.emitWithAckImpl = async (event) => {
                if (event !== 'update-state') return {}
                emitCalls += 1
                if (emitCalls === 1) {
                    firstEmitStarted.resolve()
                    return await new Promise<never>(() => {})
                }
                return { result: 'error', reason: 'should not retry after close' }
            }

            client.updateAgentState((state) => {
                handlerCalls += 1
                return { ...state, steeringActive: true }
            })

            await firstEmitStarted.promise
            client.close()
            const callsAtClose = handlerCalls

            await vi.advanceTimersByTimeAsync(15_000)

            expect(socket.timeoutEmits.filter((entry) => entry.event === 'update-state')).toEqual([
                { event: 'update-state', ms: 5_000 }
            ])
            expect(handlerCalls).toBe(callsAtClose)
            expect(emitCalls).toBe(1)
        } finally {
            vi.useRealTimers()
        }
    })

    it('skips updateAgentState and exits backoff when the session is hub-archived', async () => {
        vi.useFakeTimers()
        try {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
            const client = new ApiSessionClient('token', createSession({
                namespace: 'default',
                metadata: { path: '/tmp', host: 'h', flavor: 'claude', lifecycleState: 'archived', archivedBy: 'hub' },
                agentState: { controlledByUser: false },
                agentStateVersion: 1
            }))
            const socket = socketHarness.sockets[0]!
            let emitCalls = 0
            socket.emitWithAckImpl = async (event) => {
                if (event === 'update-state') emitCalls += 1
                return {}
            }

            client.updateAgentState((state) => ({ ...state, steeringActive: true }))
            await vi.advanceTimersByTimeAsync(2_000)

            expect(emitCalls).toBe(0)
            client.close()
        } finally {
            vi.useRealTimers()
        }
    })
})

describe('ApiSessionClient messages-consumed ACK retry & pendingConsumedAcks flush (OPT-13)', () => {
    it('does not let an older successful ACK retire newer unconfirmed steering flags', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'consumed-stale-ack-'))
        const init = () => new ApiSessionClient('token', createSession(), { persistConsumption: dir })
        const first = init()
        const socket = socketHarness.sockets.at(-1)!
        let resolveOld!: (value: { ok: boolean }) => void
        const pending = new Promise<{ ok: boolean }>(resolve => { resolveOld = resolve })
        let attempts = 0
        socket.emitWithAckImpl = async () => ++attempts === 1 ? pending : { ok: false }
        try {
            first.emitMessagesConsumed(['same-id'])
            first.emitMessagesConsumed(['same-id'], { steered: true })
            resolveOld({ ok: true })
            await new Promise(resolve => setTimeout(resolve, 0))
            expect(attempts).toBe(2)
            first.close()
            const next = init()
            try {
                expect((next as unknown as { pendingConsumedAcks: Map<string, unknown> }).pendingConsumedAcks.get('same-id')).toEqual({ steered: true })
            } finally { next.close() }
        } finally { first.close(); rmSync(dir, { recursive: true, force: true }) }
    })

    it('restarts with an unconfirmed receipt and re-acks it without executing again', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'consumed-ack-restart-'))
        const init = () => new ApiSessionClient('token', createSession(), { persistConsumption: dir })
        const first = init()
        socketHarness.sockets.at(-1)!.emitWithAckImpl = async () => ({ ok: false })
        first.emitMessagesConsumed(['confirmed-locally'], { steered: true })
        await Promise.resolve()
        first.close()
        const next = init()
        try {
            const socket = socketHarness.sockets.at(-1)!
            socket.emitWithAckImpl = async () => ({ ok: true })
            const delivered = vi.fn()
            next.onUserMessage(delivered)
            const input = next as unknown as { handleIncomingMessage: (payload: unknown) => void }
            input.handleIncomingMessage({ localId: 'confirmed-locally', id: 'm1', seq: 1,
                content: { role: 'user', content: { type: 'text', text: 'one' } } })
            await vi.waitFor(() => expect(socket.ackEmits.some(entry => entry.event === 'messages-consumed')).toBe(true))
            expect(delivered).not.toHaveBeenCalled()
            await vi.waitFor(() => expect((next as unknown as { pendingConsumedAcks: Map<string, unknown> }).pendingConsumedAcks.size).toBe(0))
        } finally {
            next.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('routes sendUserMessage and sendAgentMessage localIds through emitMessagesConsumed with 5s ack timeout', async () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        socket.emitWithAckImpl = async () => ({ ok: true })
        try {
            client.sendUserMessage('hello from cli', undefined, 'user-lid-1')
            client.sendAgentMessage({ type: 'text', text: 'hi' }, 'agent-lid-2')
            await Promise.resolve()

            // Neither call should bypass emitMessagesConsumed with a bare socket.emit.
            expect(socket.emitted.filter((e) => e.event === 'messages-consumed')).toHaveLength(0)
            const consumedEmits = socket.ackEmits.filter((e) => e.event === 'messages-consumed')
            expect(consumedEmits).toEqual([
                { event: 'messages-consumed', ms: 5_000, args: [{ sid: '11111111-1111-4111-8111-111111111111', localIds: ['user-lid-1'] }] },
                { event: 'messages-consumed', ms: 5_000, args: [{ sid: '11111111-1111-4111-8111-111111111111', localIds: ['agent-lid-2'] }] }
            ])
        } finally {
            client.close()
        }
    })

    it('retries only unconfirmed receipts on a healthy connection, without replaying input', async () => {
        vi.useFakeTimers()
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        const input = vi.fn()
        client.onUserMessage(input)
        try {
            socket.emitWithAckImpl = async () => new Promise(() => {})
            client.emitMessagesConsumed(['lost', 'later-confirmed'], { steered: true })
            await vi.advanceTimersByTimeAsync(5_100)
            socket.emitWithAckImpl = async () => ({ ok: true })
            client.emitMessagesConsumed(['later-confirmed'], { steered: true })
            await vi.advanceTimersByTimeAsync(30_000)
            expect(socket.ackEmits.filter(e => e.event === 'messages-consumed').map(e => e.args[0])).toEqual([
                { sid: createSession().id, localIds: ['lost', 'later-confirmed'], steered: true },
                { sid: createSession().id, localIds: ['later-confirmed'], steered: true },
                { sid: createSession().id, localIds: ['lost'], steered: true }
            ])
            expect(input).not.toHaveBeenCalled()
        } finally {
            client.close()
            vi.useRealTimers()
        }
    })

    it('retains pendingConsumedAcks on { ok: false } or timeout (including legacy hub no-ack) and flushes on reconnect', async () => {
        vi.useFakeTimers()
        try {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockResolvedValue({ data: { session: { metadataVersion: 0, metadata: null }, messages: [] } })
            const client = new ApiSessionClient('token', createSession())
            const socket = socketHarness.sockets[0]!

            let phase: 'timeout' | 'reject' | 'ok' = 'timeout'
            socket.emitWithAckImpl = async (event) => {
                if (event !== 'messages-consumed') return {}
                if (phase === 'timeout') return await new Promise(() => {})
                if (phase === 'reject') return { ok: false }
                return { ok: true }
            }

            // 1. Half-open / legacy hub timeout does not crash and retains lid-timeout.
            client.emitMessagesConsumed(['lid-timeout'], { steered: true })
            await vi.advanceTimersByTimeAsync(5_100)

            // 2. Hub explicitly returns { ok: false } -> retains lid-rejected.
            phase = 'reject'
            client.emitMessagesConsumed(['lid-rejected'])
            await vi.advanceTimersByTimeAsync(0)

            // 3. Reconnect with healthy hub -> both pending acks flush and clear.
            phase = 'ok'
            socket.ackEmits.length = 0
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            await vi.advanceTimersByTimeAsync(0)

            const flushed = socket.ackEmits.filter((e) => e.event === 'messages-consumed').map((e) => e.args[0])
            expect(flushed).toContainEqual({ sid: '11111111-1111-4111-8111-111111111111', localIds: ['lid-timeout'], steered: true })
            expect(flushed).toContainEqual({ sid: '11111111-1111-4111-8111-111111111111', localIds: ['lid-rejected'] })

            // 4. Subsequent reconnect emits nothing because both were confirmed { ok: true }.
            socket.ackEmits.length = 0
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            await vi.advanceTimersByTimeAsync(0)
            expect(socket.ackEmits.filter((e) => e.event === 'messages-consumed')).toHaveLength(0)

            client.close()
        } finally {
            vi.useRealTimers()
        }
    })

    it('keeps terminals alive on transient disconnect, emits terminal:reattach on reconnect, and coalesces agent-terminal output (OPT-16)', async () => {
        vi.useFakeTimers()
        try {
            socketHarness.sockets.length = 0
            const client = new ApiSessionClient('token', createSession())
            const socket = socketHarness.sockets.at(-1)!
            socket.triggerConnect()

            // Spy on terminalManager lifecycle hooks without spawning a real shell PTY.
            const internals = client as unknown as {
                terminalManager: {
                    onDisconnect: () => void
                    onReconnect: () => string[]
                    closeAll: () => void
                }
            }
            const onDisconnectSpy = vi.spyOn(internals.terminalManager, 'onDisconnect')
            const closeAllSpy = vi.spyOn(internals.terminalManager, 'closeAll')
            const onReconnectSpy = vi.spyOn(internals.terminalManager, 'onReconnect').mockReturnValue(['term-1', 'term-2'])

            // Transient disconnect calls onDisconnect (NOT closeAll).
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            expect(onDisconnectSpy).toHaveBeenCalledTimes(1)
            expect(closeAllSpy).not.toHaveBeenCalled()

            // Reconnect emits terminal:reattach with surviving terminal ids.
            socket.emitted.length = 0
            socket.triggerConnect()
            expect(onReconnectSpy).toHaveBeenCalled()
            expect(socket.emitted).toContainEqual({
                event: 'terminal:reattach',
                args: [{ sessionId: client.sessionId, terminalIds: ['term-1', 'term-2'] }]
            })

            // agent-terminal:refresh echoes targetSocketId on local replay for Hub unicast.
            client.emitAgentTerminalOutput('screen-line-1\r\n')
            socket.emitted.length = 0
            socket.trigger('agent-terminal:refresh', { sessionId: client.sessionId, targetSocketId: 'viewer-99' })
            expect(socket.emitted).toContainEqual({
                event: 'agent-terminal:output',
                args: [{
                    sessionId: client.sessionId,
                    terminalId: 'agent',
                    data: 'screen-line-1\r\n',
                    targetSocketId: 'viewer-99'
                }]
            })

            // Live agent-terminal:output coalesces rapid chunks over 20ms window.
            socket.emitted.length = 0
            client.emitAgentTerminalOutput('part-1 ')
            client.emitAgentTerminalOutput('part-2 ')
            client.emitAgentTerminalOutput('part-3')
            expect(socket.emitted.filter((e) => e.event === 'agent-terminal:output')).toHaveLength(0)
            await vi.advanceTimersByTimeAsync(25)
            const coalesced = socket.emitted.filter((e) => e.event === 'agent-terminal:output')
            expect(coalesced).toHaveLength(1)
            expect(coalesced[0]?.args[0]).toEqual({
                sessionId: client.sessionId,
                terminalId: 'agent',
                data: 'part-1 part-2 part-3'
            })

            client.close()
            expect(closeAllSpy).toHaveBeenCalledTimes(1)
        } finally {
            vi.useRealTimers()
        }
    })

    it('rebuilds session socket on hub entry switch while preserving incomingFilter, consumedLocalIds, pendingConsumedAcks, pendingMessages, and routing REST backfill to the new entry (OPT-10)', async () => {
        const { HubEntryManager, writeActiveHubEntryFile } = await import('./hubEntryManager')
        const tmpDir = mkdtempSync(join(tmpdir(), 'berry-bot-session-failover-'))
        const stateFile = join(tmpDir, 'active-hub-entry.json')
        try {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockReset()
            axiosHarness.post.mockReset()

            const manager = new HubEntryManager({
                primaryUrl: 'https://primary.example/',
                fallbackUrlsEnv: 'https://fallback-a.example/,https://fallback-b.example/',
                enablePrimaryProbe: false,
                stateFilePath: stateFile,
                watchStateFile: false,
                // This test is about the switch mechanics; the dwell that keeps a flapping state file from tearing a
                // connected socket down is pinned in hubEntryManager.test.ts.
                minSwitchDwellMs: 0,
            })

            const client = new ApiSessionClient('token', createSession(), { hubEntryManager: manager })
            const primarySocket = socketHarness.sockets.at(-1)!
            expect(primarySocket.url).toBe('https://primary.example/cli')
            expect(primarySocket.options.timeout).toBe(8_000)

            // Receive a user prompt (seq=10, localId='loc-pending') while no callback is attached -> stays in pendingMessages
            // and advance incomingFilter cursor to seq=10.
            primarySocket.trigger('update', {
                id: 'u-1',
                seq: 1,
                createdAt: Date.now(),
                body: {
                    t: 'new-message',
                    sid: client.sessionId,
                    message: {
                        id: 'msg-10',
                        seq: 10,
                        localId: 'loc-pending',
                        createdAt: Date.now(),
                        content: { role: 'user', content: { type: 'text', text: 'queued before switch' } }
                    }
                }
            })

            // Mark another prompt as consumed while ACK fails/drops so it remains in consumedLocalIds & pendingConsumedAcks.
            primarySocket.emitWithAckImpl = async () => ({ ok: false })
            client.emitMessagesConsumed(['loc-consumed'], { clearQueuedThinkingGrace: true })
            await Promise.resolve()

            // Runner persists active-hub-entry.json switching to fallback-a, then signals wake() (SIGUSR2).
            writeActiveHubEntryFile({
                url: 'https://fallback-a.example',
                primaryUrl: 'https://primary.example',
                fallbackUrls: ['https://fallback-a.example', 'https://fallback-b.example'],
                updatedAt: Date.now() + 1_000,
                runnerPid: process.pid,
            }, stateFile)

            // Mock REST refreshMetadata + backfillMessages on the NEW entry!
            axiosHarness.get.mockImplementation(async (url: string) => {
                if (url.endsWith(`/cli/sessions/${encodeURIComponent(client.sessionId)}`)) {
                    return { data: { session: { metadataVersion: 1, metadata: { path: '/tmp', host: 'test-host' } } } }
                }
                return {
                    data: {
                        messages: [
                            // Duplicate of already-seen msg-10 (must be deduped by preserved incomingFilter!)
                            {
                                id: 'msg-10',
                                seq: 10,
                                localId: 'loc-pending',
                                createdAt: Date.now(),
                                content: { role: 'user', content: { type: 'text', text: 'queued before switch' } }
                            },
                            // Replay of already-consumed localId (must NOT re-enqueue, preserved consumedLocalIds!)
                            {
                                id: 'msg-11',
                                seq: 11,
                                localId: 'loc-consumed',
                                createdAt: Date.now(),
                                content: { role: 'user', content: { type: 'text', text: 'already consumed' } }
                            },
                            // Genuine new message arrived on fallback-a
                            {
                                id: 'msg-12',
                                seq: 12,
                                localId: 'loc-new',
                                createdAt: Date.now(),
                                content: { role: 'user', content: { type: 'text', text: 'arrived on fallback' } }
                            }
                        ]
                    }
                }
            })

            // Trigger SIGUSR2 wake() while connected -> syncs active-hub-entry.json and rebuilds socket!
            client.wake()

            expect(primarySocket.closed).toBe(true)
            expect(socketHarness.sockets).toHaveLength(2)
            const fallbackSocket = socketHarness.sockets[1]!
            expect(fallbackSocket.url).toBe('https://fallback-a.example/cli')
            expect(client.currentHubEntry()).toBe('https://fallback-a.example')

            // Wait for async refreshMetadata + backfillMessages triggered by fallbackSocket connect
            await vi.waitFor(() => {
                const calledUrls = axiosHarness.get.mock.calls.map((call) => String(call[0]))
                expect(calledUrls).toContain(`https://fallback-a.example/cli/sessions/${encodeURIComponent(client.sessionId)}`)
                expect(calledUrls).toContain(`https://fallback-a.example/cli/sessions/${encodeURIComponent(client.sessionId)}/messages`)
            })

            // Pending consumed ACK was flushed onto the new fallback socket!
            expect(fallbackSocket.ackEmits.some((e) =>
                e.event === 'messages-consumed'
                && (e.args[0] as { localIds?: string[] })?.localIds?.includes('loc-consumed')
            )).toBe(true)

            // Attach message consumer and verify preserved pendingMessages:
            // msg-10 (original) + msg-12 (new), NO duplicate msg-10 and NO re-enqueued loc-consumed!
            const delivered: Array<{ text: string; localId?: string }> = []
            client.onUserMessage((msg, localId) => {
                delivered.push({ text: msg.content.text, localId })
            })
            expect(delivered).toEqual([
                { text: 'queued before switch', localId: 'loc-pending' },
                { text: 'arrived on fallback', localId: 'loc-new' },
            ])

            client.close()
            manager.dispose()
        } finally {
            const { rmSync } = await import('node:fs')
            rmSync(tmpDir, { recursive: true, force: true })
        }
    })
})

describe('ApiSessionClient RPC handlers across a reconnect the hub forced', () => {
    // After one RPC ran out its whole time, the hub's stall watchdog probes the CLI's socket with `:ping`
    // and, when that too times out on a socket that still reads connected, closes the transport from its
    // side. To the CLI that is its transport going away, and socket.io connects again by itself. What the
    // hub can call after that depends on the CLI saying its RPC methods again on the new connection.
    const SESSION = '11111111-1111-4111-8111-111111111111'
    type SocketState = (typeof socketHarness.sockets)[number]
    beforeEach(() => {
        // A reconnect fetches what the hub holds for the session: an empty page ends that at once.
        axiosHarness.get.mockResolvedValue({ data: { messages: [] } })
        axiosHarness.post.mockResolvedValue({ data: {} })
    })
    afterEach(() => {
        axiosHarness.get.mockReset()
        axiosHarness.post.mockReset()
    })
    const registrations = (socket: SocketState): string[] => socket.emitted
        .filter((entry) => entry.event === 'rpc-register')
        .map((entry) => (entry.args[0] as { method: string }).method)
    /** What the hub does when it calls a method; the answer is what the CLI's handler returned, as JSON. */
    const call = (socket: SocketState, method: string, params: unknown): Promise<string> => new Promise((resolve) => {
        socket.trigger('rpc-request', { method, params: JSON.stringify(params) }, resolve)
    })

    it('says every method again on each connect, so set-session-config is still answered after the hub forced the socket to reconnect', async () => {
        socketHarness.sockets.length = 0
        const applied: unknown[] = []
        const client = new ApiSessionClient('token', createSession())
        registerSessionConfigRpc({
            rpcHandlerManager: client.rpcHandlerManager,
            flavor: 'claude',
            modelMode: 'nullable',
            onApply: (config) => { applied.push(config) },
        })
        // The harness's socket connects at once, as the constructor asks it to: the methods are said on that first connection.
        const socket = socketHarness.sockets[0]!
        expect(socket.connectCalls).toBe(1)
        expect([...registrations(socket)].sort()).toEqual([`${SESSION}:${RPC_METHODS.Ping}`, `${SESSION}:${RPC_METHODS.SetSessionConfig}`].sort())
        expect(registrations(socket)).toContain(`${SESSION}:${RPC_METHODS.Ping}`)
        expect(JSON.parse(await call(socket, `${SESSION}:${RPC_METHODS.SetSessionConfig}`, { model: 'before' }))).toEqual({ applied: { model: 'before' } })

        // The hub closes the transport from its side: the CLI sees the socket go — not of its own will — and
        // socket.io connects again on the same socket.
        socket.connected = false
        socket.trigger('disconnect', 'transport close')
        socket.triggerConnect()
        expect(registrations(socket).filter((method) => method === `${SESSION}:${RPC_METHODS.SetSessionConfig}`)).toHaveLength(2)
        expect(registrations(socket).filter((method) => method === `${SESSION}:${RPC_METHODS.Ping}`)).toHaveLength(2)
        expect(JSON.parse(await call(socket, `${SESSION}:${RPC_METHODS.SetSessionConfig}`, { model: 'after-the-reconnect' })))
            .toEqual({ applied: { model: 'after-the-reconnect' } })
        expect(applied).toEqual([{ model: 'before' }, { model: 'after-the-reconnect' }])
        client.close()
    })
})

describe('ApiSessionClient hub entry switch while a REST call is in flight on the entry being left', () => {
    const SESSION = '11111111-1111-4111-8111-111111111111'
    /** How many REST reads the hub has answered so far. */
    let answered: number
    beforeEach(() => {
        axiosHarness.get.mockReset()
        axiosHarness.post.mockReset()
        answered = 0
        // The hub answers on a later tick, the way an answer over the network arrives — never within the asker's own turn.
        axiosHarness.get.mockImplementation(async (url: string) => {
            await new Promise((resolve) => setTimeout(resolve, 1))
            answered += 1
            return url.endsWith(`/cli/sessions/${SESSION}`)
                ? { data: { session: { metadataVersion: 0, metadata: null } } }
                : { data: { messages: [] } }
        })
    })
    afterEach(() => {
        axiosHarness.get.mockReset()
        axiosHarness.post.mockReset()
    })

    it('an entry switch made while a reconnect is still fetching the metadata on the old entry is final: the old entry\'s late answer does not pull the session back, and the socket is built once', async () => {
        const { HubEntryManager } = await import('./hubEntryManager')
        socketHarness.sockets.length = 0
        const manager = new HubEntryManager({
            primaryUrl: 'https://primary.example',
            fallbackUrlsEnv: 'https://fallback-a.example',
            enablePrimaryProbe: false,
            stateFilePath: null,
        })
        const switches: string[] = []
        manager.onChange((entry, reason) => switches.push(`${reason} -> ${entry}`))
        const client = new ApiSessionClient('token', createSession(), { hubEntryManager: manager })
        const primary = socketHarness.sockets[0]!
        // The harness's socket connected in the constructor. A second connect on it is a reconnect, which fetches the
        // session's metadata from the hub: a REST call to the primary is in flight.
        primary.triggerConnect()
        expect(axiosHarness.get).toHaveBeenCalledTimes(1)

        // The entry moves to the fallback while that call is in flight — a connect-failure rotation here; the
        // runner's record (SIGUSR2 → wake) arrives the same way. The socket is built once, for the fallback, and its
        // connect asks for the metadata there too.
        expect(manager.selectEntry('https://fallback-a.example', 'connect-failure')).toBe(true)
        expect(socketHarness.sockets).toHaveLength(2)
        const fallback = socketHarness.sockets[1]!
        expect(fallback.url).toBe('https://fallback-a.example/cli')
        expect(primary.closed).toBe(true)
        expect(axiosHarness.get).toHaveBeenCalledTimes(2)

        // Both answers arrive. Before, the primary's answer put the primary back, the socket was rebuilt for it and
        // its connect asked on the primary; the fallback's answer then put the fallback back, and so on — the socket
        // rebuilt on every switch, for as long as both entries kept answering (with a socket that connects at once
        // and answers that arrive in the same turn, that was a loop that never let the event loop run).
        await vi.waitFor(() => expect(answered).toBe(2))
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(answered).toBe(2)
        expect(switches).toEqual(['connect-failure -> https://fallback-a.example'])
        expect(manager.getActiveBaseUrl()).toBe('https://fallback-a.example')
        expect(client.currentHubEntry()).toBe('https://fallback-a.example')
        expect(socketHarness.sockets).toHaveLength(2)
        expect(fallback.connectCalls).toBe(1)

        client.close()
        manager.dispose()
    })
})

describe('ApiSessionClient R3-06 reconnect jitter, sequential sync, backfill retry, and wake double-connect guard', () => {
    it('computes reconnect jitter in [0, 2500ms] normally and [500, 5000ms] in wake grace window', () => {
        expect(computeReconnectSyncJitterMs(false, () => 0)).toBe(0)
        expect(computeReconnectSyncJitterMs(false, () => 0.5)).toBe(1_250)
        expect(computeReconnectSyncJitterMs(false, () => 1)).toBe(2_500)

        expect(computeReconnectSyncJitterMs(true, () => 0)).toBe(500)
        expect(computeReconnectSyncJitterMs(true, () => 0.5)).toBe(2_750)
        expect(computeReconnectSyncJitterMs(true, () => 1)).toBe(5_000)

        expect(parseRetryAfterMs({ response: { status: 429, headers: { 'retry-after': '7' } } })).toBe(7_000)
        expect(parseRetryAfterMs({ response: { status: 429, headers: { 'Retry-After': '3.5' } } })).toBe(3_500)
        expect(parseRetryAfterMs({ response: { status: 500, headers: { 'retry-after': '7' } } })).toBeNull()
        const futureDate = new Date(1_700_000_010_000).toUTCString()
        expect(parseRetryAfterMs({ response: { status: 429, headers: { 'retry-after': futureDate } } }, 1_700_000_000_000)).toBe(10_000)
    })

    it('applies reconnect jitter ([500, 5000ms] in wake grace) and completes refreshMetadata strictly before backfillMessages', async () => {
        vi.useFakeTimers()
        try {
            socketHarness.sockets.length = 0
            axiosHarness.get.mockReset()
            const observedWakeFlags: boolean[] = []
            const metaDeferred = deferred<{ data: { session: { metadataVersion: number; metadata: Record<string, unknown> } } }>()
            const callOrder: string[] = []

            axiosHarness.get.mockImplementation((url: string) => {
                if (String(url).includes('/messages')) {
                    callOrder.push('backfillMessages')
                    return Promise.resolve({ data: { messages: [] } })
                }
                callOrder.push('refreshMetadata')
                return metaDeferred.promise
            })

            const { HubEntryManager } = await import('./hubEntryManager')
            const manager = new HubEntryManager({
                primaryUrl: 'https://primary.example',
                enablePrimaryProbe: false,
            })

            const client = new ApiSessionClient('token', createSession(), {
                hubEntryManager: manager,
                reconnectJitterMs: (inWakeGrace) => {
                    observedWakeFlags.push(inWakeGrace)
                    return inWakeGrace ? 1_500 : 800
                },
            })
            const socket = socketHarness.sockets.at(-1)!
            // Seed incoming cursor so backfillMessages actually runs on reconnect
            socket.trigger('update', {
                id: 'u-seed',
                seq: 1,
                createdAt: Date.now(),
                body: {
                    t: 'new-message',
                    sid: client.sessionId,
                    message: {
                        id: 'msg-1',
                        seq: 1,
                        createdAt: Date.now(),
                        content: { role: 'user', content: { type: 'text', text: 'seed' } },
                    },
                },
            })

            // Enter wake grace window and reconnect
            manager.enterWakeGraceWindow(12_000)
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()

            // Before 1500ms wake jitter elapses, neither refreshMetadata nor backfillMessages has fired
            await vi.advanceTimersByTimeAsync(1_499)
            expect(observedWakeFlags).toEqual([true])
            expect(callOrder).toEqual([])

            // At 1500ms, ONLY refreshMetadata fires; backfillMessages waits until refreshMetadata resolves!
            await vi.advanceTimersByTimeAsync(1)
            expect(callOrder).toEqual(['refreshMetadata'])

            metaDeferred.resolve({
                data: {
                    session: {
                        metadataVersion: 2,
                        metadata: { path: '/tmp', host: 'h', flavor: 'claude' },
                    },
                },
            })
            await Promise.resolve()
            await Promise.resolve()
            await Promise.resolve()

            expect(callOrder).toEqual(['refreshMetadata', 'backfillMessages'])
            client.close()
            manager.dispose()
        } finally {
            vi.useRealTimers()
        }
    })

    it('retries failed backfillIfNeeded with exponential backoff (2s->4s->8s->16s->30s, max 6), honors 429 Retry-After, and clears on success or disconnect', async () => {
        vi.useFakeTimers()
        try {
            expect(BACKFILL_RETRY_DELAYS_MS).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000])
            expect(BACKFILL_MAX_RETRIES).toBe(6)

            socketHarness.sockets.length = 0
            axiosHarness.get.mockReset()
            let backfillCalls = 0
            axiosHarness.get.mockImplementation(async (url: string) => {
                if (!String(url).includes('/messages')) {
                    return { data: { session: { metadataVersion: 1, metadata: { path: '/tmp', host: 'h' } } } }
                }
                backfillCalls += 1
                if (backfillCalls === 1) {
                    // First attempt fails with HTTP 429 Retry-After: 5
                    throw Object.assign(new Error('Too Many Requests'), {
                        isAxiosError: true,
                        response: { status: 429, headers: { 'retry-after': '5' } },
                    })
                }
                if (backfillCalls === 2) {
                    // Second attempt fails with generic 500 -> exponential backoff slot #2 (4s)
                    throw Object.assign(new Error('Server Error'), {
                        isAxiosError: true,
                        response: { status: 500, headers: {} },
                    })
                }
                // Third attempt succeeds!
                return { data: { messages: [] } }
            })

            const client = new ApiSessionClient('token', createSession(), {
                reconnectJitterMs: () => 0,
            })
            const socket = socketHarness.sockets.at(-1)!
            socket.trigger('update', {
                id: 'u-1',
                seq: 1,
                createdAt: Date.now(),
                body: {
                    t: 'new-message',
                    sid: client.sessionId,
                    message: {
                        id: 'msg-1',
                        seq: 1,
                        createdAt: Date.now(),
                        content: { role: 'user', content: { type: 'text', text: 'hi' } },
                    },
                },
            })

            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            await vi.advanceTimersByTimeAsync(0)
            expect(backfillCalls).toBe(1)

            // Retry-After: 5s -> must NOT fire at 2s (normal backoff slot #1) or 4.9s
            await vi.advanceTimersByTimeAsync(4_900)
            expect(backfillCalls).toBe(1)

            // Fires at 5s -> fails with 500 -> schedules backoff slot #2 (4s)
            await vi.advanceTimersByTimeAsync(100)
            expect(backfillCalls).toBe(2)

            await vi.advanceTimersByTimeAsync(3_900)
            expect(backfillCalls).toBe(2)

            // Fires at +4s -> succeeds and clears retry timer!
            await vi.advanceTimersByTimeAsync(100)
            expect(backfillCalls).toBe(3)

            // No further retries scheduled after success
            await vi.advanceTimersByTimeAsync(60_000)
            expect(backfillCalls).toBe(3)

            // Now fail again and disconnect before retry timer fires -> timer is cancelled cleanly
            axiosHarness.get.mockImplementation(async (url: string) => {
                if (!String(url).includes('/messages')) {
                    return { data: { session: { metadataVersion: 1, metadata: { path: '/tmp', host: 'h' } } } }
                }
                backfillCalls += 1
                throw new Error('offline')
            })
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.triggerConnect()
            await vi.advanceTimersByTimeAsync(0)
            expect(backfillCalls).toBe(4)

            // Disconnect cancels the pending 2s retry timer
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            await vi.advanceTimersByTimeAsync(60_000)
            expect(backfillCalls).toBe(4)

            client.close()
        } finally {
            vi.useRealTimers()
        }
    })

    it('suppresses wake() within 3s of rebuildSocket() while handshake is still in flight (eliminating SIGUSR2 x fs.watch double-connect)', async () => {
        vi.useFakeTimers()
        try {
            expect(REBUILD_SOCKET_WAKE_COOLDOWN_MS).toBe(3_000)
            socketHarness.sockets.length = 0
            const { HubEntryManager } = await import('./hubEntryManager')
            const manager = new HubEntryManager({
                primaryUrl: 'https://primary.example',
                fallbackUrlsEnv: 'https://fallback-a.example',
                enablePrimaryProbe: false,
                minSwitchDwellMs: 0,
            })

            const client = new ApiSessionClient('token', createSession(), {
                hubEntryManager: manager,
                reconnectJitterMs: () => 0,
            })

            // Simulate fs.watch switching entry -> rebuildSocket() initiates handshake (connected stays false!)
            manager.selectEntry('https://fallback-a.example', 'external-sync')
            const rebuiltSocket = socketHarness.sockets.at(-1)!
            rebuiltSocket.connected = false
            expect(rebuiltSocket.connectCalls).toBe(1)

            // SIGUSR2 arrives 100ms later while TLS handshake is in flight -> MUST be suppressed!
            vi.advanceTimersByTime(100)
            client.wake()
            expect(rebuiltSocket.connectCalls).toBe(1)

            // Still suppressed at 2.9s
            vi.advanceTimersByTime(2_800)
            client.wake()
            expect(rebuiltSocket.connectCalls).toBe(1)

            // Once 3s cooldown has passed and socket is still disconnected, wake() triggers reconnect
            vi.advanceTimersByTime(200)
            client.wake()
            expect(rebuiltSocket.connectCalls).toBe(2)

            client.close()
            manager.dispose()
        } finally {
            vi.useRealTimers()
        }
    })

    it('emits compact message-stream-delta via prefix diffing for live text/reasoning snapshots and falls back to full message on non-prefix rewrite (R3-08)', () => {
        socketHarness.sockets.length = 0
        const session = createSession()
        const client = new ApiSessionClient('token', session, {
            reconnectJitterMs: () => 0,
        })
        const sock = socketHarness.sockets.at(-1)!
        sock.emitted.length = 0

        // 1. Live text snapshots with strict prefix growth emit compact deltas.
        client.sendAgentMessage({ type: 'message', id: 'st-text', message: 'Hello', streamSnapshot: true, live: true })
        client.sendAgentMessage({ type: 'message', id: 'st-text', message: 'Hello world', streamSnapshot: true, live: true })
        // Duplicate identical snapshot is suppressed.
        client.sendAgentMessage({ type: 'message', id: 'st-text', message: 'Hello world', streamSnapshot: true, live: true })
        client.sendAgentMessage({ type: 'message', id: 'st-text', message: 'Hello world!', streamSnapshot: true, live: true })

        expect(sock.emitted).toEqual([
            {
                event: 'message-stream-delta',
                args: [{ sid: session.id, streamId: 'st-text', kind: 'text', seq: 1, offset: 0, delta: 'Hello' }]
            },
            {
                event: 'message-stream-delta',
                args: [{ sid: session.id, streamId: 'st-text', kind: 'text', seq: 2, offset: 5, delta: ' world' }]
            },
            {
                event: 'message-stream-delta',
                args: [{ sid: session.id, streamId: 'st-text', kind: 'text', seq: 3, offset: 11, delta: '!' }]
            }
        ])

        // 2. Settled message emits message-stream-end then full settled message.
        sock.emitted.length = 0
        client.sendAgentMessage({ type: 'message', id: 'st-text', message: 'Hello world!', streamSnapshot: true })
        expect(sock.emitted.map((e) => e.event)).toEqual(['message-stream-end', 'message'])
        expect(sock.emitted[0]?.args[0]).toMatchObject({
            sid: session.id,
            streamId: 'st-text',
            kind: 'text',
            finalText: 'Hello world!'
        })

        // 3. Live reasoning snapshot: strict prefix -> delta; non-prefix rewrite -> end + full snapshot fallback.
        sock.emitted.length = 0
        client.sendAgentMessage({ type: 'reasoning', id: 'st-r', message: 'step 1', live: true })
        client.sendAgentMessage({ type: 'reasoning', id: 'st-r', message: 'step 1 -> 2', live: true })
        client.sendAgentMessage({ type: 'reasoning', id: 'st-r', message: 'rewritten completely', live: true })

        expect(sock.emitted.map((e) => e.event)).toEqual([
            'message-stream-delta',
            'message-stream-delta',
            'message-stream-end',
            'message'
        ])
        expect(sock.emitted[1]?.args[0]).toMatchObject({
            streamId: 'st-r',
            kind: 'reasoning',
            offset: 6,
            delta: ' -> 2'
        })

        // 4. Direct sendStreamDelta / endStreamDelta helpers work explicitly.
        sock.emitted.length = 0
        client.sendStreamDelta('direct-1', 'text', 'abc', 0)
        client.sendStreamDelta('direct-1', 'text', 'def', 3)
        client.endStreamDelta('direct-1', 'text', { finalText: 'abcdef' })
        expect(sock.emitted.map((e) => e.event)).toEqual([
            'message-stream-delta',
            'message-stream-delta',
            'message-stream-end'
        ])

        client.close()
    })

    it('advertises blob-push-request capability and streams generated image over HTTP PUT on socket directive', async () => {
        const { registerGeneratedImage } = await import('@/modules/common/generatedImages')
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
        const registered = registerGeneratedImage({
            id: 'img-socket-bypass',
            path: '/tmp/socket-bypass.png',
            bytes: pngBytes,
            mimeType: 'image/png'
        })

        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(JSON.stringify({ ok: true, bytes: pngBytes.byteLength }), { status: 200 })
        )

        const session = createSession({
            id: 'session-blob-push',
            metadata: { path: '/tmp', host: 'localhost', os: 'darwin', flavor: 'claude' } as Session['metadata']
        })
        const client = new ApiSessionClient('tok', session)
        const sock = socketHarness.sockets.at(-1)!

        // Capability advertised automatically via rpc-register on connect.
        expect(sock.emitted.some(
            (e) => e.event === 'rpc-register' && (e.args[0] as { method?: string })?.method === 'session-blob-push:blob-push-request'
        )).toBe(true)

        const ticket = 'b'.repeat(64)
        sock.trigger('blob-push-request', {
            sessionId: session.id,
            ticket,
            kind: 'generated-image',
            imageId: registered.id
        })

        await vi.waitFor(() => {
            expect(fetchSpy).toHaveBeenCalledTimes(1)
        })
        const [url, init] = fetchSpy.mock.calls[0]!
        expect(String(url)).toContain(`/cli/blob-transfer/${ticket}`)
        expect(init?.method).toBe('PUT')
        expect(init?.body).toEqual(new Uint8Array(pngBytes))

        fetchSpy.mockRestore()
        client.close()
    })
})

describe('ApiSessionClient delivery assertions (what this process owes the hub)', () => {
    // 2026-12-22: the line dropped between a reservation and its settlement. What this process then decided about the
    // row was said into a socket that was already dead, and never again — so the hub's ledger and this process
    // disagreed until the session was restarted by hand, 3h27m later.

    type Socket = (typeof socketHarness.sockets)[number]

    function userMessage(localId: string, seq: number, text = 'once') {
        return {
            id: `m-${localId}`, seq, localId, createdAt: 1,
            content: { role: 'user', content: { type: 'text', text } }
        }
    }
    const indeterminateEmits = (socket: Socket) => socket.emitted
        .filter(({ event }) => event === 'messages-indeterminate').map(({ args }) => args[0])
    const steerStateAsks = (socket: Socket) => socket.ackEmits
        .filter(({ event }) => event === 'messages-steer-state').map(({ args }) => args[0])
    const reconnect = async (socket: Socket) => {
        socket.connected = false
        socket.trigger('disconnect', 'transport close')
        socket.triggerConnect()
    }

    it('keeps a restore the hub could not hear, and says it on reconnect', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockResolvedValue({ data: { session: { metadataVersion: 0, metadata: null }, messages: [] } })
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        try {
            // The line drops before anything is asked.
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            expect(await client.restoreSteerDelivery(['a', 'b'])).toBe('unknown')
            expect(steerStateAsks(socket)).toEqual([])

            socket.emitWithAckImpl = async () => ({ ok: true })
            socket.ackEmits.length = 0
            socket.triggerConnect()
            await vi.waitFor(() => expect(steerStateAsks(socket)).toEqual([
                { sid: createSession().id, localIds: ['a', 'b'], state: 'queued' }
            ]))
            // Answered: nothing is owed any more, and a later reconnect does not say it again.
            await vi.waitFor(() => expect((client as unknown as { deliveryAssertions: { size: number } }).deliveryAssertions.size).toBe(0))
            socket.ackEmits.length = 0
            await reconnect(socket)
            await new Promise(resolve => setTimeout(resolve, 20))
            expect(steerStateAsks(socket)).toEqual([])
        } finally {
            client.close()
        }
    })

    it('asks again on a later heartbeat for a restore the hub did not answer, and stops once it does', async () => {
        vi.useFakeTimers()
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        try {
            socket.emitWithAckImpl = async (event) => event === 'messages-steer-state' ? new Promise(() => {}) : {}
            // The hub stays silent: the ask times out, and "it never answered" is kept as just that.
            const pending = client.restoreSteerDelivery(['a'])
            await vi.advanceTimersByTimeAsync(5_100)
            expect(await pending).toBe('unknown')
            socket.ackEmits.length = 0

            // Not asked again at once…
            client.keepAlive(false, undefined)
            expect(steerStateAsks(socket)).toEqual([])
            // …but on the first heartbeat after its backoff.
            await vi.advanceTimersByTimeAsync(5_100)
            socket.emitWithAckImpl = async () => ({ ok: true })
            client.keepAlive(false, undefined)
            await vi.advanceTimersByTimeAsync(0)
            expect(steerStateAsks(socket)).toEqual([{ sid: createSession().id, localIds: ['a'], state: 'queued' }])

            // Confirmed: no heartbeat asks again.
            socket.ackEmits.length = 0
            await vi.advanceTimersByTimeAsync(10 * 60_000)
            client.keepAlive(false, undefined)
            expect(steerStateAsks(socket)).toEqual([])
        } finally {
            client.close()
            vi.useRealTimers()
        }
    })

    it('tells the hub about a replay it refuses as outcome unknown — once, and again on a reconnect while it still holds the row that way', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockResolvedValue({ data: { session: { metadataVersion: 0, metadata: null }, messages: [] } })
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        const update = socket.listeners.get('update')![0]!
        const onMessage = vi.fn()
        client.onUserMessage(onMessage)
        try {
            client.setDeliveryVerifier(() => ({ 'local-1': 'held' }))
            await update({ body: { t: 'new-message', message: userMessage('local-1', 1) } })
            expect(onMessage).toHaveBeenCalledTimes(1)

            // The process now keeps the row as "outcome unknown": the hub's replay is not a delivery…
            client.setDeliveryVerifier(() => ({ 'local-1': 'unknown' }))
            await update({ body: { t: 'new-message', message: userMessage('local-1', 1) } })
            await update({ body: { t: 'new-message', message: userMessage('local-1', 1) } })
            expect(onMessage).toHaveBeenCalledTimes(1)
            // …and the hub is told so — once, however many times it replays, instead of nothing at all.
            expect(indeterminateEmits(socket)).toEqual([{ sid: createSession().id, localIds: ['local-1'] }])

            socket.emitted.length = 0
            await reconnect(socket)
            await vi.waitFor(() => expect(indeterminateEmits(socket)).toEqual([{ sid: createSession().id, localIds: ['local-1'] }]))

            // A retry, a cancel or a late ACK settled the row: a reconnect after that says nothing about it.
            client.setDeliveryVerifier(() => ({ 'local-1': 'held' }))
            socket.emitted.length = 0
            await reconnect(socket)
            await new Promise(resolve => setTimeout(resolve, 20))
            expect(indeterminateEmits(socket)).toEqual([])
        } finally {
            client.close()
        }
    })

    it('says an unknown outcome on reconnect when it was made while the line was down', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockResolvedValue({ data: { session: { metadataVersion: 0, metadata: null }, messages: [] } })
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        try {
            client.setDeliveryVerifier(() => ({ 'x': 'unknown' }))
            socket.connected = false
            socket.trigger('disconnect', 'transport close')
            socket.emitted.length = 0
            client.emitSteerIndeterminate(['x'])
            expect(indeterminateEmits(socket)).toEqual([])

            socket.triggerConnect()
            await vi.waitFor(() => expect(indeterminateEmits(socket)).toEqual([{ sid: createSession().id, localIds: ['x'] }]))
        } finally {
            client.close()
        }
    })

    it('withdraws what it still owed about a row once that row is consumed', async () => {
        socketHarness.sockets.length = 0
        axiosHarness.get.mockResolvedValue({ data: { session: { metadataVersion: 0, metadata: null }, messages: [] } })
        const client = new ApiSessionClient('token', createSession())
        const socket = socketHarness.sockets[0]!
        socket.emitWithAckImpl = async () => ({ ok: true })
        try {
            client.setDeliveryVerifier(() => ({ 'x': 'unknown' }))
            client.emitSteerIndeterminate(['x'])
            expect(indeterminateEmits(socket)).toHaveLength(1)
            client.emitMessagesConsumed(['x'])

            socket.emitted.length = 0
            await reconnect(socket)
            await new Promise(resolve => setTimeout(resolve, 20))
            expect(indeterminateEmits(socket)).toEqual([])
        } finally {
            client.close()
        }
    })

    it('answers verify-delivery only from the socket this client is on', async () => {
        socketHarness.sockets.length = 0
        const client = new ApiSessionClient('token', createSession())
        const stale = socketHarness.sockets[0]!
        const staleAnswer = vi.fn()
        const ask = { sid: createSession().id, localIds: ['local-1'], createdAtByLocalId: { 'local-1': Date.now() } }
        client.setDeliveryVerifier(() => ({ 'local-1': 'held' }))
        // Taken before the rebuild: a rebuild removes the old socket's listeners, and this stands for the one case
        // where that removal did not take (a socket whose listener bookkeeping threw on the way out).
        const staleListener = stale.listeners.get('verify-delivery')![0]!
        try {
            // The hub entry changed under the client: it let go of this socket and made another.
            ;(client as unknown as { rebuildSocket: (reason: string) => void }).rebuildSocket('connect-failure')
            const current = socketHarness.sockets.at(-1)!
            expect(current).not.toBe(stale)

            staleListener(ask, staleAnswer)
            expect(staleAnswer).toHaveBeenCalledExactlyOnceWith({ verdicts: [] })

            const answer = vi.fn()
            current.listeners.get('verify-delivery')![0]!(ask, answer)
            expect(answer).toHaveBeenCalledExactlyOnceWith({ verdicts: [{ localId: 'local-1', state: 'held' }] })
        } finally {
            client.close()
        }
    })
})

describe('ApiSessionClient dispatch records (written down before the fact)', () => {
    const roots: string[] = []
    afterEach(() => {
        for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
    })
    const home = (): string => {
        const root = mkdtempSync(join(tmpdir(), 'dispatch-journal-'))
        roots.push(root)
        return root
    }
    /** A session whose launcher writes records down before it sends (`WRITE_AHEAD_FLAVORS`), or one that does not. */
    const open = (root: string, journaled = true, more: { agentRecord?: true } = {}) => new ApiSessionClient('token', createSession(), {
        persistConsumption: root,
        ...(journaled ? { dispatchJournal: true } : {}),
        ...more
    })
    const message = (text: string, localId: string, seq: number, createdAt?: number) => ({
        id: `message-${seq}`, seq, localId, ...(createdAt !== undefined ? { createdAt } : {}),
        content: { role: 'user', content: { type: 'text', text, meta: { sentFrom: 'webapp' } } },
    })
    const deliver = async (_client: ApiSessionClient, row: ReturnType<typeof message>) => {
        await socketHarness.sockets.at(-1)!.listeners.get('update')![0]!({ body: { t: 'new-message', message: row } })
    }
    /** The hub's question about rows it cannot settle on its own, and what the process answered. */
    const ask = async (client: ApiSessionClient, localIds: string[], createdAtByLocalId?: Record<string, number>) => {
        const answer = vi.fn()
        socketHarness.sockets.at(-1)!.listeners.get('verify-delivery')![0]!({ sid: client.sessionId, localIds, createdAtByLocalId }, answer)
        await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1))
        return (answer.mock.calls[0]![0] as { verdicts: Array<{ localId: string, state: string }> }).verdicts
    }
    const recordsOnDisk = (root: string): string[] => {
        const place = join(root, 'pending-dispatch')
        try {
            return readdirSync(place).flatMap(scope => readdirSync(join(place, scope)))
        } catch {
            return []
        }
    }
    const heartbeats = () => socketHarness.sockets.at(-1)!.emitted
        .filter(entry => entry.event === 'session-alive').map(entry => entry.args[0] as Record<string, unknown>)

    it('answers for an inherited row from what the earlier process wrote down, and from nothing else', async () => {
        // The process that held this session died. What it knew went with its memory; what it wrote down before the
        // facts is what is left.
        const root = home()
        const first = open(root)
        const delivered = vi.fn()
        first.onUserMessage(delivered)
        await deliver(first, message('never left the process', 'never-left', 1, Date.now() - 120_000))
        await deliver(first, message('may have left', 'may-have-left', 2, Date.now() - 120_000))
        first.notePromptWritten(['may-have-left'], 'may have left')
        expect(delivered).toHaveBeenCalledTimes(2)
        expect(recordsOnDisk(root)).toHaveLength(2)
        // The crash: nothing cleaned up, nothing acknowledged.
        first.close()

        const after = open(root)
        try {
            // A process that has just started holds none of them in memory.
            after.setDeliveryVerifier(() => ({ 'never-left': 'absent', 'may-have-left': 'absent', 'never-seen': 'absent' }))
            expect(await ask(after, ['never-left', 'may-have-left', 'never-seen'], {
                'never-left': Date.now() - 120_000, 'may-have-left': Date.now() - 120_000, 'never-seen': Date.now() - 120_000,
            })).toEqual([
                // Taken into a queue, never written down as sent: it never reached the agent, and the hub may send it again.
                { localId: 'never-left', state: 'absent' },
                // Written down as about to go out: it may have. Not this process's to clear.
                { localId: 'may-have-left', state: 'unknown' },
                // No record is no proof.
                { localId: 'never-seen', state: 'unknown' },
            ])
        } finally {
            after.close()
        }
    })

    it('does not call a row absent that the record says was on its way out, even one younger than this process', async () => {
        // An upgrade replaces the process in the middle of a dispatch. The row was made seconds before the new process
        // started, so "older than this process" does not hold for it — and the new process, which never saw it, would
        // have answered `absent` from memory. The hub would have run it a second time.
        const root = home()
        const first = open(root)
        await deliver(first, message('on its way out', 'x', 1, Date.now()))
        first.notePromptWritten(['x'], 'on its way out')
        first.close()
        const after = open(root)
        try {
            after.setDeliveryVerifier(() => ({ x: 'absent' }))
            expect(await ask(after, ['x'], { x: Date.now() })).toEqual([{ localId: 'x', state: 'unknown' }])
        } finally {
            after.close()
        }
    })

    it('takes the replay of an old row its record proves never left, and refuses in a word one the record says went out', async () => {
        // A row that was queued before this process started is one memory can never vouch for, here or after a restart.
        // The launcher let the batch go without an ACK, so the hub brings the row again — and until there was a record
        // every replay of it was dropped in silence, for as long as the hub cared to send it.
        const root = home()
        const client = open(root)
        try {
            const delivered = vi.fn()
            client.onUserMessage(delivered)
            const socket = socketHarness.sockets.at(-1)!
            const old = Date.now() - 120_000
            await deliver(client, message('queued before this process started', 'old', 1, old))
            client.setDeliveryVerifier(() => ({ old: 'absent' }))
            await deliver(client, message('queued before this process started', 'old', 1, old))
            // Received here, never written down as sent: the replay is the delivery.
            expect(delivered).toHaveBeenCalledTimes(2)

            await deliver(client, message('old and on its way out', 'gone', 2, old))
            client.notePromptWritten(['gone'], 'old and on its way out')
            client.setDeliveryVerifier(() => ({ gone: 'absent', old: 'held' }))
            socket.emitted.length = 0
            await deliver(client, message('old and on its way out', 'gone', 2, old))
            // It may have reached the agent: not run a second time, and not dropped without telling the hub why.
            expect(delivered).toHaveBeenCalledTimes(3)
            expect(socket.emitted.filter(entry => entry.event === 'messages-indeterminate').map(entry => entry.args[0]))
                .toEqual([{ sid: client.sessionId, localIds: ['gone'] }])
        } finally {
            client.close()
        }

        // Without a record the same replay is still refused: nothing else was weakened.
        const plain = open(home(), false)
        try {
            const delivered = vi.fn()
            plain.onUserMessage(delivered)
            const old = Date.now() - 120_000
            await deliver(plain, message('queued before this process started', 'old', 1, old))
            plain.setDeliveryVerifier(() => ({ old: 'absent' }))
            await deliver(plain, message('queued before this process started', 'old', 1, old))
            expect(delivered).toHaveBeenCalledTimes(1)
        } finally {
            plain.close()
        }
    })

    it('forgets the record once the hub has acknowledged the prompt as consumed', async () => {
        const root = home()
        const client = open(root)
        try {
            socketHarness.sockets.at(-1)!.emitWithAckImpl = async () => ({ ok: true })
            await deliver(client, message('x', 'x', 1))
            expect(client.notePromptWritten(['x'], 'x')).toBe(true)
            expect(recordsOnDisk(root)).toHaveLength(1)
            client.emitMessagesConsumed(['x'])
            await vi.waitFor(() => expect(recordsOnDisk(root)).toEqual([]))
        } finally {
            client.close()
        }
    })

    it('keeps what it wrote down about a row it let go of, so the process after a crash can still answer for it', async () => {
        // 2026-12-22, again: the line dropped between the batch leaving the queue and the reservation reaching the hub.
        // The batch was let go of so the hub's replay can bring it — but the hub may never have heard that, and may
        // still hold the row as taken for delivery. Only the record "taken into the queue, never written to the agent"
        // lets the next process answer `absent` for it, and only `absent` makes the hub send it again by itself.
        const root = home()
        const first = open(root)
        await deliver(first, message('let go with the line down', 'released', 1, Date.now() - 120_000))
        first.forgetIncomingMessages(['released'])
        expect(recordsOnDisk(root)).toHaveLength(1)
        first.close()

        const after = open(root)
        try {
            after.setDeliveryVerifier(() => ({ released: 'absent' }))
            expect(await ask(after, ['released'], { released: Date.now() - 120_000 })).toEqual([{ localId: 'released', state: 'absent' }])
        } finally {
            after.close()
        }
    })

    it('answers false when the record cannot be made, and true when there is nothing to write down', async () => {
        const blocked = home()
        writeFileSync(join(blocked, 'pending-dispatch'), 'not a directory')
        const failing = open(blocked)
        try {
            expect(failing.notePromptWritten(['x'], 'x')).toBe(false)
        } finally {
            failing.close()
        }
        const plain = open(home(), false)
        try {
            expect(plain.notePromptWritten(['x'], 'x')).toBe(true)
        } finally {
            plain.close()
        }
    })

    it('says in every heartbeat, the first one included, whether it writes records down', () => {
        const journaled = open(home())
        try {
            expect(heartbeats()[0]).toMatchObject({ sid: journaled.sessionId, deliveryJournal: true })
            journaled.keepAlive(false, 'remote')
            journaled.setDeliveryVerifier(() => ({}))
            expect(heartbeats().length).toBeGreaterThanOrEqual(3)
            expect(heartbeats().every(beat => beat.deliveryJournal === true)).toBe(true)
        } finally {
            journaled.close()
        }
        const plain = open(home(), false)
        try {
            plain.keepAlive(false, 'remote')
            plain.setDeliveryVerifier(() => ({}))
            expect(heartbeats().length).toBeGreaterThanOrEqual(3)
            expect(heartbeats().every(beat => !('deliveryJournal' in beat))).toBe(true)
        } finally {
            plain.close()
        }
    })
})

describe('ApiSessionClient and the agent\'s own record', () => {
    const roots: string[] = []
    beforeEach(() => {
        // Only the clock: "not on the record" may not mean "never arrived" until `AGENT_ABSENT_GRACE_MS` has passed.
        vi.useFakeTimers({ toFake: ['Date'] })
    })
    afterEach(() => {
        vi.useRealTimers()
        for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
    })
    /** Move the clock past the time an agent may be given to put a prompt on its record. */
    const pastTheGrace = (): number => {
        vi.setSystemTime(Date.now() + AGENT_ABSENT_GRACE_MS + 1)
        return Date.now()
    }
    const home = (): string => {
        const root = mkdtempSync(join(tmpdir(), 'agent-record-'))
        roots.push(root)
        return root
    }
    /** A session of a flavor whose launcher can read the agent's record back, and keeps the write-ahead record. */
    const open = (root: string) => new ApiSessionClient('token', createSession(), { persistConsumption: root, dispatchJournal: true, agentRecord: true })
    const message = (text: string, localId: string, seq: number, createdAt?: number) => ({
        id: `message-${seq}`, seq, localId, ...(createdAt !== undefined ? { createdAt } : {}),
        content: { role: 'user', content: { type: 'text', text, meta: { sentFrom: 'webapp' } } },
    })
    const deliver = async (_client: ApiSessionClient, row: ReturnType<typeof message>) => {
        await socketHarness.sockets.at(-1)!.listeners.get('update')![0]!({ body: { t: 'new-message', message: row } })
    }
    /** The hub's question; resolved once the process has answered, which may take a read of the agent's record. */
    const ask = async (client: ApiSessionClient, localIds: string[], createdAtByLocalId?: Record<string, number>) => {
        const answer = vi.fn()
        socketHarness.sockets.at(-1)!.listeners.get('verify-delivery')![0]!({ sid: client.sessionId, localIds, createdAtByLocalId }, answer)
        await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1))
        return (answer.mock.calls[0]![0] as { verdicts: Array<{ localId: string, state: string }> }).verdicts
    }
    const agentRecord = (entries: Array<{ digest?: string; at?: number }>, complete = true) => async (): Promise<AgentRecord | null> => (
        { entries, complete, clockSlackMs: 5_000 }
    )
    const OLD = () => Date.now() - 120_000
    /** The batches of prompts this client has told the hub were consumed. */
    const hubHeard = (client: ApiSessionClient): string[][] => socketHarness.sockets.at(-1)!.ackEmits
        .filter(entry => entry.event === 'messages-consumed' && (entry.args[0] as { sid?: string })?.sid === client.sessionId)
        .map(entry => (entry.args[0] as { localIds?: string[] }).localIds ?? [])

    /** The process that served the session before: it wrote a prompt down as about to go out, and died. */
    const crashedAfterWriting = async (root: string, localId: string, text: string): Promise<void> => {
        const first = open(root)
        first.setNativeSessionSource(() => 'native-1')
        const row = message(text, localId, 1, OLD())
        const written = vi.fn((_taken?: boolean) => true)
        first.onUserMessage(() => { written(first.notePromptWritten([localId], text)) })
        await deliver(first, row)
        expect(written).toHaveBeenCalledWith(true)
        first.close()
    }

    it('answers from the agent\'s record for a prompt an earlier process wrote down as about to go out', async () => {
        const root = home()
        const text = 'deploy the release'
        await crashedAfterWriting(root, 'x', text)

        const after = open(root)
        try {
            after.setDeliveryVerifier(() => ({ x: 'absent' }))
            // The record of the agent session the prompt was written into, by the id written down with it.
            const read = vi.fn((_session: string | null) => agentRecord([{ digest: dispatchDigest(text), at: Date.now() }])())
            after.setAgentRecordSource({ read })
            expect(await ask(after, ['x'], { x: OLD() })).toEqual([{ localId: 'x', state: 'invoked' }])
            expect(read.mock.calls[0]![0]).toBe('native-1')
            // The hub writes that verdict down as what a launcher's own receipt would have made it; the process sends
            // nothing of its own on the strength of a read.
            expect(socketHarness.sockets.at(-1)!.ackEmits.some(entry => entry.event === 'messages-consumed')).toBe(false)
        } finally {
            after.close()
        }
    })

    it('answers absent only when the record cannot have missed the prompt, and unknown for every other kind of not finding it', async () => {
        const root = home()
        await crashedAfterWriting(root, 'x', 'deploy the release')
        const created = { x: OLD() }
        pastTheGrace()

        const absent = open(root)
        try {
            absent.setDeliveryVerifier(() => ({ x: 'absent' }))
            absent.setAgentRecordSource({ read: agentRecord([]) })
            expect(await ask(absent, ['x'], created)).toEqual([{ localId: 'x', state: 'absent', by: 'agent-record' }])
        } finally {
            absent.close()
        }
        for (const source of [
            // A record that may drop prompts.
            { read: agentRecord([], false) },
            // A record that could not be read just now: the agent\'s server is not up yet.
            { read: async () => null },
            // A record that fails to be read.
            { read: async () => { throw new Error('EIO') } },
        ] as Array<{ read: () => Promise<AgentRecord | null> }>) {
            const client = open(root)
            try {
                client.setDeliveryVerifier(() => ({ x: 'absent' }))
                client.setAgentRecordSource(source)
                expect(await ask(client, ['x'], created)).toEqual([{ localId: 'x', state: 'unknown' }])
            } finally {
                client.close()
            }
        }
        // Until the launcher has installed the read at all.
        const bare = open(root)
        try {
            bare.setDeliveryVerifier(() => ({ x: 'absent' }))
            expect(await ask(bare, ['x'], created)).toEqual([{ localId: 'x', state: 'unknown' }])
        } finally {
            bare.close()
        }
    })

    it('does not credit an earlier run of the same words, nor look up a prompt the queue already accounts for', async () => {
        const root = home()
        const text = 'continue'
        await crashedAfterWriting(root, 'x', text)
        await crashedAfterWriting(root, 'held', text)
        pastTheGrace()
        const after = open(root)
        try {
            after.setDeliveryVerifier(() => ({ x: 'absent', held: 'held' }))
            const read = vi.fn(agentRecord([{ digest: dispatchDigest(text), at: Date.now() - 3_600_000 }]))
            after.setAgentRecordSource({ read })
            expect(await ask(after, ['x', 'held'], { x: OLD(), held: OLD() })).toEqual([
                // The only entry is an hour older than the write: it is last hour\'s "continue".
                { localId: 'x', state: 'absent', by: 'agent-record' },
                // The process holds this one; nothing is asked of the agent about a row that is not in question.
                { localId: 'held', state: 'held' },
            ])
            expect(read).toHaveBeenCalledTimes(1)
        } finally {
            after.close()
        }
    })

    it('answers in time without the record when the agent takes too long to read', async () => {
        vi.useFakeTimers()
        try {
            const root = home()
            await crashedAfterWriting(root, 'x', 'deploy the release')
            await vi.advanceTimersByTimeAsync(0)
            expect(recordsOnDisk(root)).toHaveLength(1)
            const after = open(root)
            try {
                after.setDeliveryVerifier(() => ({ x: 'absent' }))
                after.setAgentRecordSource({ read: () => new Promise(() => {}) })
                const answer = vi.fn()
                socketHarness.sockets.at(-1)!.listeners.get('verify-delivery')![0]!({ sid: after.sessionId, localIds: ['x'] }, answer)
                await vi.advanceTimersByTimeAsync(0)
                expect(answer).not.toHaveBeenCalled()
                await vi.advanceTimersByTimeAsync(3_000)
                expect(answer).toHaveBeenCalledTimes(1)
                expect(answer.mock.calls[0]![0]).toEqual({ verdicts: [{ localId: 'x', state: 'unknown' }] })
            } finally {
                after.close()
            }
        } finally {
            vi.useRealTimers()
        }
    })

    it('does not run a replayed prompt the agent already took: tells the hub instead, and runs it once, not twice', async () => {
        const root = home()
        const text = 'deploy the release'
        await crashedAfterWriting(root, 'x', text)

        const after = open(root)
        try {
            const delivered = vi.fn()
            after.onUserMessage(delivered)
            after.setAgentRecordSource({ read: agentRecord([{ digest: dispatchDigest(text), at: Date.now() }]) })
            const socket = socketHarness.sockets.at(-1)!
            // The hub\'s replay on connection: its delivery of a row the new process does not hold.
            await deliver(after, message(text, 'x', 1, OLD()))
            await vi.waitFor(() => expect(socket.ackEmits.some(entry => entry.event === 'messages-consumed')).toBe(true))
            expect(delivered).not.toHaveBeenCalled()
        } finally {
            after.close()
        }
    })

    it('runs a replayed prompt the agent\'s record proves never arrived — once the record is back to "received, not sent"', async () => {
        const root = home()
        const text = 'deploy the release'
        await crashedAfterWriting(root, 'x', text)
        pastTheGrace()

        const after = open(root)
        try {
            const delivered = vi.fn()
            after.onUserMessage(delivered)
            after.setAgentRecordSource({ read: agentRecord([]) })
            await deliver(after, message(text, 'x', 1, OLD()))
            await vi.waitFor(() => expect(delivered).toHaveBeenCalledTimes(1))
            expect(socketHarness.sockets.at(-1)!.ackEmits.filter(entry => entry.event === 'messages-consumed')).toHaveLength(0)
        } finally {
            after.close()
        }
        // Were this process to die before sending it, the next one would find "received, never written" and the hub
        // would send it again — not a stale "written" it could only call unknown.
        const third = open(root)
        try {
            third.setDeliveryVerifier(() => ({ x: 'absent' }))
            third.setAgentRecordSource({ read: agentRecord([]) })
            expect(await ask(third, ['x'], { x: OLD() })).toEqual([{ localId: 'x', state: 'absent' }])
        } finally {
            third.close()
        }
    })

    it('never answers absent, from a whole record, a prompt the launcher said the agent may keep under another text', async () => {
        // Pi writes `/skill:review src` as the skill's text. Missing by the text sent is not "never arrived": sent
        // again, the skill would run twice.
        const root = home()
        const first = open(root)
        first.setNativeSessionSource(() => 'native-1')
        first.onUserMessage(() => { first.notePromptWritten(['x'], '/skill:review src', undefined, undefined, true) })
        await deliver(first, message('/skill:review src', 'x', 1, OLD()))
        first.close()
        pastTheGrace()

        const after = open(root)
        try {
            after.setDeliveryVerifier(() => ({ x: 'absent' }))
            after.setAgentRecordSource({ read: agentRecord([{ digest: dispatchDigest('<skill name="review">…</skill>'), at: Date.now() }]) })
            expect(await ask(after, ['x'], { x: OLD() })).toEqual([{ localId: 'x', state: 'unknown' }])
        } finally {
            after.close()
        }
    })

    it('finds such a prompt again by the text the launcher saw the agent keep it under', async () => {
        const root = home()
        const kept = '<skill name="review">Look at the changes…</skill>'
        const first = open(root)
        first.setNativeSessionSource(() => 'native-1')
        first.onUserMessage(() => {
            first.notePromptWritten(['x'], '/skill:review src', undefined, undefined, true)
            first.notePromptForm(['x'], kept)
        })
        await deliver(first, message('/skill:review src', 'x', 1, OLD()))
        first.close()
        pastTheGrace()

        const after = open(root)
        try {
            after.setDeliveryVerifier(() => ({ x: 'absent' }))
            after.setAgentRecordSource({ read: agentRecord([{ digest: dispatchDigest(kept), at: Date.now() }]) })
            expect(await ask(after, ['x'], { x: OLD() })).toEqual([{ localId: 'x', state: 'invoked' }])
        } finally {
            after.close()
        }
    })

    it('runs once, not twice, a prompt the launcher took back into its queue after the agent had only queued it', async () => {
        // A steer went out and was written down; Pi kept it in memory; the turn was stopped and the launcher asked it
        // back (`clear_queue` handed it over). The process died before it could send it again.
        const root = home()
        const text = 'and also this'
        const first = open(root)
        first.setNativeSessionSource(() => 'native-1')
        first.onUserMessage(() => {
            first.notePromptWritten(['x'], text)
            first.notePromptHeld(['x'])
        })
        await deliver(first, message(text, 'x', 1, OLD()))
        first.close()

        const after = open(root)
        try {
            const delivered = vi.fn()
            after.onUserMessage(delivered)
            // The agent's record is not even asked: nothing says this prompt ever left a process for the agent.
            const read = vi.fn(agentRecord([{ digest: dispatchDigest(text), at: Date.now() }]))
            after.setAgentRecordSource({ read })
            await deliver(after, message(text, 'x', 1, OLD()))
            await vi.waitFor(() => expect(delivered).toHaveBeenCalledTimes(1))
            expect(read).not.toHaveBeenCalled()
        } finally {
            after.close()
        }
    })

    it('drops the hub\'s second delivery of a prompt it is still judging against the agent\'s record, and answers held about it', async () => {
        // The hub sends a row twice, milliseconds apart (as it is stored, and as the session comes up). To the process
        // after a crash the first delivery is neither run nor let go until the agent has had its grace. The second is a
        // repeat. Taken for a refusal, it told the hub "unknown": the row was parked as unverified, its record forgotten,
        // and a prompt that had never reached the agent was never run (2026-12-24, the real-Pi exercise).
        // The grace is waited out with a timer, so the timers run with the clock here.
        vi.useFakeTimers()
        const root = home()
        const text = 'deploy the release'
        await crashedAfterWriting(root, 'x', text)

        const after = open(root)
        try {
            const delivered = vi.fn()
            after.onUserMessage(delivered)
            // The agent's record does not hold the prompt — and it is too soon after the write to say it never began.
            const read = vi.fn(agentRecord([]))
            after.setAgentRecordSource({ read })
            // A launcher's queue that was never given the prompt says so.
            after.setDeliveryVerifier(() => ({ x: 'absent' }))
            const socket = socketHarness.sockets.at(-1)!
            await deliver(after, message(text, 'x', 1, OLD()))
            await deliver(after, message(text, 'x', 1, OLD()))
            // A repeat: nothing said to the hub, nothing run, nothing let go — and "held" when the hub asks.
            expect(socket.emitted.some(entry => entry.event === 'messages-indeterminate')).toBe(false)
            expect(delivered).not.toHaveBeenCalled()
            expect(await ask(after, ['x'], { x: OLD() })).toEqual([{ localId: 'x', state: 'held' }])

            // Once the agent has had its grace, the prompt is proven never to have begun, and it is run once.
            // (The clock runs with the timers here: the retry asks once more just inside the grace, and again just after it.)
            await vi.advanceTimersByTimeAsync(AGENT_ABSENT_GRACE_MS + 1_000)
            await vi.advanceTimersByTimeAsync(0)
            expect(delivered).toHaveBeenCalledTimes(1)
            expect(socket.ackEmits.filter(entry => entry.event === 'messages-consumed')).toHaveLength(0)
        } finally {
            after.close()
        }
    })

    it('waits for the agent to put a just-written prompt on its record before calling it never arrived', async () => {
        // The process died a second after writing the prompt down, and its successor is handed the row at once. The
        // agent — which may have outlived the process that wrote to it — may not have put the prompt on its record yet.
        vi.useFakeTimers()
        const root = home()
        const text = 'deploy the release'
        await crashedAfterWriting(root, 'x', text)

        const after = open(root)
        try {
            const delivered = vi.fn()
            after.onUserMessage(delivered)
            const read = vi.fn(agentRecord([]))
            after.setAgentRecordSource({ read })
            const socket = socketHarness.sockets.at(-1)!
            await deliver(after, message(text, 'x', 1, OLD()))
            await vi.advanceTimersByTimeAsync(0)
            expect(read).toHaveBeenCalledTimes(1)
            // Neither run nor reported: too soon to say it never arrived.
            expect(delivered).not.toHaveBeenCalled()
            expect(socket.emitted.some(entry => entry.event === 'messages-indeterminate')).toBe(false)
            // The agent puts it on its record in the meantime — and the prompt is credited, not re-sent.
            read.mockImplementation(agentRecord([{ digest: dispatchDigest(text), at: Date.now() }]))
            await vi.advanceTimersByTimeAsync(AGENT_ABSENT_GRACE_MS)
            await vi.advanceTimersByTimeAsync(0)
            expect(read).toHaveBeenCalledTimes(2)
            expect(delivered).not.toHaveBeenCalled()
            expect(socket.ackEmits.some(entry => entry.event === 'messages-consumed')).toBe(true)
        } finally {
            after.close()
        }
    })

    it('neither runs nor drops a replayed prompt while the agent\'s record cannot say: the hub is told, and asked again', async () => {
        const root = home()
        const text = 'deploy the release'
        await crashedAfterWriting(root, 'x', text)
        pastTheGrace()

        const after = open(root)
        try {
            const delivered = vi.fn()
            after.onUserMessage(delivered)
            const read = vi.fn<() => Promise<AgentRecord | null>>().mockResolvedValue(null)
            after.setAgentRecordSource({ read })
            const socket = socketHarness.sockets.at(-1)!
            await deliver(after, message(text, 'x', 1, OLD()))
            await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
            // Not run on a guess, and not dropped in silence either.
            expect(delivered).not.toHaveBeenCalled()
            await vi.waitFor(() => expect(socket.emitted.filter(entry => entry.event === 'messages-indeterminate').map(entry => entry.args[0]))
                .toEqual([{ sid: after.sessionId, localIds: ['x'] }]))
            // The record becomes readable: the hub\'s next ask is answered from it.
            read.mockImplementation(agentRecord([{ digest: dispatchDigest(text), at: Date.now() }]))
            after.setDeliveryVerifier(() => ({ x: 'absent' }))
            expect(await ask(after, ['x'], { x: OLD() })).toEqual([{ localId: 'x', state: 'invoked' }])
            expect(delivered).not.toHaveBeenCalled()
        } finally {
            after.close()
        }
    })

    it('answers the hub\'s question about a prompt with the verdict being read for it, not "unknown"', async () => {
        // The hub asks "do you hold this prompt?" at the very moment the replay of that prompt is being judged against
        // the agent's record. Until 2026-12-24 a prompt already being asked about was answered `unknown` — which the
        // hub takes as a refusal to account for it.
        const root = home()
        const text = 'deploy the release'
        await crashedAfterWriting(root, 'x', text)

        const after = open(root)
        try {
            const delivered = vi.fn()
            after.onUserMessage(delivered)
            let finishRead: ((record: AgentRecord | null) => void) | undefined
            const read = vi.fn(() => new Promise<AgentRecord | null>((resolve) => { finishRead = resolve }))
            after.setAgentRecordSource({ read })
            after.setDeliveryVerifier(() => ({ x: 'absent' }))
            const socket = socketHarness.sockets.at(-1)!
            // The replay arrives, and its read of the agent's record is under way...
            await deliver(after, message(text, 'x', 1, OLD()))
            await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
            // ...when the hub asks about the same prompt.
            const answer = vi.fn()
            socket.listeners.get('verify-delivery')![0]!({ sid: after.sessionId, localIds: ['x'], createdAtByLocalId: { x: OLD() } }, answer)
            await new Promise(resolve => setTimeout(resolve, 20))
            expect(answer).not.toHaveBeenCalled()
            expect(read).toHaveBeenCalledTimes(1)
            // One read; both waiting on it get what it says.
            finishRead!({ entries: [{ digest: dispatchDigest(text), at: Date.now() }], complete: true, clockSlackMs: 5_000 })
            await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1))
            expect(answer.mock.calls[0]![0]).toEqual({ verdicts: [{ localId: 'x', state: 'invoked' }] })
            await vi.waitFor(() => expect(socket.ackEmits.some(entry => entry.event === 'messages-consumed')).toBe(true))
            expect(delivered).not.toHaveBeenCalled()
            expect(read).toHaveBeenCalledTimes(1)
        } finally {
            after.close()
        }
    })

    it('tells the hub a prompt was taken only once the agent\'s own record holds it', async () => {
        // The launcher says "taken" as it sends, or as the agent answers for the turn. The agent writes the prompt to
        // its own record a few milliseconds after that (5–13 on Codex 0.175.0) — and until it has, a process that died
        // would leave the hub a row written down as run, with nothing anywhere to say what became of the prompt.
        const root = home()
        const text = 'deploy the release'
        const client = open(root)
        try {
            client.setNativeSessionSource(() => 'native-1')
            let onTheRecord = false
            const read = vi.fn(async (): Promise<AgentRecord | null> => (onTheRecord
                ? { entries: [{ digest: dispatchDigest(text), at: Date.now() }], complete: true, clockSlackMs: 5_000 }
                : { entries: [], complete: true, clockSlackMs: 5_000 }))
            client.setAgentRecordSource({ read })
            socketHarness.sockets.at(-1)!.emitWithAckImpl = async () => ({ ok: true })
            client.notePromptWritten(['x'], text)
            client.emitMessagesConsumed(['x'])
            await vi.waitFor(() => expect(read).toHaveBeenCalled())
            // Taken, as far as the launcher is concerned — and the hub has not been told.
            expect(socketHarness.sockets.at(-1)!.ackEmits.filter(entry => entry.event === 'messages-consumed')).toHaveLength(0)
            // The agent writes the prompt down: that is when the hub is told, and when the record is let go of.
            onTheRecord = true
            await vi.waitFor(() => expect(socketHarness.sockets.at(-1)!.ackEmits.filter(entry => entry.event === 'messages-consumed')).toHaveLength(1))
            expect(await hubHeard(client)).toEqual([['x']])
            // Told, and acknowledged: nothing is left to prove.
            await vi.waitFor(() => expect(recordsOnDisk(root)).toHaveLength(0))
        } finally {
            client.close()
        }
    })

    it('tells the hub anyway once the agent\'s record has had long enough, and at once when there is no record to consult', async () => {
        vi.useFakeTimers()
        const firstSocketOfThisTest = socketHarness.sockets.length
        /** The last batch of prompts a client of this test told the hub was consumed. */
        const lastTheHubHeard = (): string[] | undefined => {
            const acks = socketHarness.sockets.slice(firstSocketOfThisTest).flatMap(socket => socket.ackEmits).filter(entry => entry.event === 'messages-consumed')
            return (acks.at(-1)?.args[0] as { localIds?: string[] } | undefined)?.localIds
        }
        try {
            const root = home()
            // A record this build cannot make sense of: the word is held, and then goes out.
            const held = open(root)
            try {
                socketHarness.sockets.at(-1)!.emitWithAckImpl = async () => ({ ok: true })
                held.setAgentRecordSource({ read: agentRecord([]) })
                held.notePromptWritten(['x'], 'deploy the release')
                held.emitMessagesConsumed(['x'])
                await vi.advanceTimersByTimeAsync(2_000)
                expect(lastTheHubHeard()).toBeUndefined()
                await vi.advanceTimersByTimeAsync(1_100)
                expect(lastTheHubHeard()).toEqual(['x'])
            } finally {
                held.close()
            }
            // A record that cannot be read at all — a new session's first prompt, before the agent has made its file;
            // a stand-in for an agent: the prompt is not going to appear on it a moment from now, and the word goes out
            // at once. Held for the whole wait, it left a session that had answered for the prompt reading as not done
            // with it (2026-12-24, the continuity exercise).
            const unreadable = open(root)
            try {
                socketHarness.sockets.at(-1)!.emitWithAckImpl = async () => ({ ok: true })
                unreadable.setAgentRecordSource({ read: async () => null })
                unreadable.notePromptWritten(['w'], 'deploy the release')
                unreadable.emitMessagesConsumed(['w'])
                await vi.advanceTimersByTimeAsync(0)
                expect(lastTheHubHeard()).toEqual(['w'])
            } finally {
                unreadable.close()
            }
            // No launcher reads an agent's record back here (Cursor, OpenCode): nothing to wait for.
            const cursor = new ApiSessionClient('token', createSession(), { persistConsumption: root, dispatchJournal: true })
            try {
                socketHarness.sockets.at(-1)!.emitWithAckImpl = async () => ({ ok: true })
                cursor.notePromptWritten(['y'], 'deploy the release')
                cursor.emitMessagesConsumed(['y'])
                await vi.advanceTimersByTimeAsync(0)
                expect(lastTheHubHeard()).toEqual(['y'])
            } finally {
                cursor.close()
            }
            // A prompt the launcher handled itself was never written down as about to go out: nothing to wait for.
            const plain = open(root)
            try {
                socketHarness.sockets.at(-1)!.emitWithAckImpl = async () => ({ ok: true })
                plain.setAgentRecordSource({ read: agentRecord([]) })
                plain.emitMessagesConsumed(['z'])
                await vi.advanceTimersByTimeAsync(0)
                expect(lastTheHubHeard()).toEqual(['z'])
            } finally {
                plain.close()
            }
        } finally {
            vi.useRealTimers()
        }
    })

    it('runs the replay as it always did for a flavor whose agent keeps no record anything here can read', async () => {
        const root = home()
        const text = 'deploy the release'
        await crashedAfterWriting(root, 'x', text)
        const cursor = new ApiSessionClient('token', createSession(), { persistConsumption: root, dispatchJournal: true })
        try {
            const delivered = vi.fn()
            cursor.onUserMessage(delivered)
            await deliver(cursor, message(text, 'x', 1, OLD()))
            expect(delivered).toHaveBeenCalledTimes(1)
            expect(socketHarness.sockets.at(-1)!.emitted.some(entry => entry.event === 'messages-indeterminate')).toBe(false)
        } finally {
            cursor.close()
        }
    })
})

function recordsOnDisk(root: string): string[] {
    const place = join(root, 'pending-dispatch')
    try {
        return readdirSync(place).flatMap(scope => readdirSync(join(place, scope)))
    } catch {
        return []
    }
}

describe('ApiSessionClient and the stretch before the launcher\'s queue', () => {
    const roots: string[] = []
    afterEach(() => {
        for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
    })
    const home = (): string => {
        const root = mkdtempSync(join(tmpdir(), 'handoff-held-'))
        roots.push(root)
        return root
    }
    const message = (text: string, localId: string, seq: number, createdAt?: number) => ({
        id: `message-${seq}`, seq, localId, ...(createdAt !== undefined ? { createdAt } : {}),
        content: { role: 'user', content: { type: 'text', text, meta: { sentFrom: 'webapp' } } },
    })
    const deliver = async (row: ReturnType<typeof message>) => {
        await socketHarness.sockets.at(-1)!.listeners.get('update')![0]!({ body: { t: 'new-message', message: row } })
    }
    const ask = async (client: ApiSessionClient, localIds: string[], createdAtByLocalId?: Record<string, number>) => {
        const answer = vi.fn()
        socketHarness.sockets.at(-1)!.listeners.get('verify-delivery')![0]!({ sid: client.sessionId, localIds, createdAtByLocalId }, answer)
        await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1))
        return (answer.mock.calls[0]![0] as { verdicts: Array<{ localId: string; state: string }> }).verdicts
    }
    const settle = (client: ApiSessionClient, localIds: string[], sid: string = client.sessionId): void => {
        socketHarness.sockets.at(-1)!.listeners.get('delivery-settled')![0]!({ sid, localIds })
    }
    const OLD = () => Date.now() - 120_000
    /** The process that served the session before: it wrote a prompt down as about to go out, and died. */
    const crashedAfterWriting = async (root: string, localId: string, text: string): Promise<void> => {
        const first = new ApiSessionClient('token', createSession(), { persistConsumption: root, dispatchJournal: true })
        first.setNativeSessionSource(() => 'native-1')
        const written = vi.fn((_taken?: boolean) => true)
        first.onUserMessage(() => { written(first.notePromptWritten([localId], text)) })
        await deliver(message(text, localId, 1, OLD()))
        expect(written).toHaveBeenCalledWith(true)
        first.close()
    }

    // Until 2026-12-24 a prompt the hub sent again while the launcher was still making it ready read as one the process
    // had seen, did not hold and never consumed: the queue's "never saw it" was all there was, so the replay was taken
    // for the delivery. A session's first prompt ran twice in one turn as a matter of course — the hub sends it once as
    // it is stored and once more as the session comes up, milliseconds apart.

    it('drops the hub\'s replay of a prompt it has taken and parked, the launcher not being ready for it', async () => {
        const client = new ApiSessionClient('token', createSession())
        try {
            await deliver(message('first', 'local-1', 1))
            // The queue has not been given it: as far as the queue is concerned this process never saw it.
            client.setDeliveryVerifier(() => ({ 'local-1': 'absent' }))
            await deliver(message('first', 'local-1', 1))
            const onMessage = vi.fn()
            client.onUserMessage(onMessage)
            expect(onMessage).toHaveBeenCalledTimes(1)
            expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ content: { type: 'text', text: 'first' } }), 'local-1')
        } finally {
            client.close()
        }
    })

    it('drops the hub\'s replay of a prompt the launcher has taken and not yet queued, and delivers it once the launcher lets go of it', async () => {
        const client = new ApiSessionClient('token', createSession())
        try {
            // What a launcher does with a prompt it cannot queue yet: it keeps it aside, and says so.
            const aside = new Set<string>()
            const onMessage = vi.fn((_message: unknown, localId?: string) => { if (localId) aside.add(localId) })
            client.onUserMessage(onMessage)
            client.setHandoffHeldSource(() => [...aside])
            client.setDeliveryVerifier(() => ({ 'local-1': 'absent' }))
            await deliver(message('first', 'local-1', 1))
            await deliver(message('first', 'local-1', 1))
            expect(onMessage).toHaveBeenCalledTimes(1)

            // Let go without queuing it — a batch released back to the hub — and no longer listed: the next delivery
            // is the delivery, as it always was.
            aside.clear()
            await deliver(message('first', 'local-1', 1))
            expect(onMessage).toHaveBeenCalledTimes(2)
        } finally {
            client.close()
        }
    })

    it('answers held when the hub asks about a prompt on its way to the launcher\'s queue', async () => {
        const client = new ApiSessionClient('token', createSession())
        try {
            const aside = new Set<string>()
            client.onUserMessage((_message: unknown, localId?: string) => { if (localId) aside.add(localId) })
            client.setHandoffHeldSource(() => [...aside])
            client.setDeliveryVerifier(() => ({ 'local-1': 'absent' }))
            await deliver(message('first', 'local-1', 1))
            expect(await ask(client, ['local-1'], { 'local-1': Date.now() })).toEqual([{ localId: 'local-1', state: 'held' }])

            // A launcher that gave no list leaves only what is parked in the client to speak.
            aside.clear()
            expect(await ask(client, ['local-1'], { 'local-1': Date.now() })).toEqual([{ localId: 'local-1', state: 'absent' }])
        } finally {
            client.close()
        }
        const parked = new ApiSessionClient('token', createSession())
        try {
            parked.setDeliveryVerifier(() => ({ 'local-2': 'absent' }))
            await deliver(message('parked', 'local-2', 1))
            expect(await ask(parked, ['local-2'], { 'local-2': Date.now() })).toEqual([{ localId: 'local-2', state: 'held' }])
        } finally {
            parked.close()
        }
    })

    it('says nothing it should not about a prompt written down as about to go out: the agent\'s record still has the last word', async () => {
        const root = home()
        await crashedAfterWriting(root, 'x', 'deploy the release')
        const after = new ApiSessionClient('token', createSession(), { persistConsumption: root, dispatchJournal: true, agentRecord: true })
        try {
            // The hub hands the row over, and the launcher keeps it aside while it asks the agent's record.
            const aside = new Set<string>()
            after.onUserMessage((_message: unknown, localId?: string) => { if (localId) aside.add(localId) })
            after.setHandoffHeldSource(() => [...aside])
            after.setDeliveryVerifier(() => ({ x: 'absent' }))
            const read = vi.fn(async (): Promise<AgentRecord | null> => (
                { entries: [{ digest: dispatchDigest('deploy the release'), at: Date.now() }], complete: true, clockSlackMs: 5_000 }
            ))
            after.setAgentRecordSource({ read })
            await deliver(message('deploy the release', 'x', 1, OLD()))
            // Not `held` off the hand-off list: what became of it is read from the agent's record.
            expect(await ask(after, ['x'], { x: OLD() })).toEqual([{ localId: 'x', state: 'invoked' }])
            expect(read).toHaveBeenCalled()
            expect(aside).toEqual(new Set())
        } finally {
            after.close()
        }
    })

    it('names in its heartbeat the prompts on their way to the launcher\'s queue, with the ones already in it', async () => {
        const client = new ApiSessionClient('token', createSession())
        try {
            const socket = socketHarness.sockets.at(-1)!
            const lastHeartbeat = () => socket.emitted.filter(entry => entry.event === 'session-alive').map(entry => entry.args[0] as Record<string, unknown>).at(-1)
            socket.emitted.length = 0
            const aside = new Set(['in-hand-1'])
            client.setHandoffHeldSource(() => [...aside])
            client.keepAlive(false, 'remote')
            expect(lastHeartbeat()?.heldLocalIds).toEqual(['in-hand-1'])

            client.setHeldLocalIdsSource(() => ['queued-1', 'in-hand-1'])
            client.keepAlive(false, 'remote')
            expect(lastHeartbeat()?.heldLocalIds).toEqual(['queued-1', 'in-hand-1'])

            // Parked in the client, for a launcher that is not there yet: on its way too.
            await deliver(message('parked', 'parked-1', 1))
            client.keepAlive(false, 'remote')
            expect(lastHeartbeat()?.heldLocalIds).toEqual(['queued-1', 'in-hand-1', 'parked-1'])

            // The queue would not name all of its own: the list cannot be complete, and says nothing.
            client.setHeldLocalIdsSource(() => null)
            client.keepAlive(false, 'remote')
            expect(lastHeartbeat()).not.toHaveProperty('heldLocalIds')

            // Nor when the two together are more than the hub reads.
            client.setHeldLocalIdsSource(() => [])
            client.setHandoffHeldSource(() => Array.from({ length: HELD_LOCAL_IDS_LIMIT + 1 }, (_, index) => `in-hand-${index}`))
            client.keepAlive(false, 'remote')
            expect(lastHeartbeat()).not.toHaveProperty('heldLocalIds')

            // Nothing parked, nothing aside, nothing queued: nothing to name.
            client.onUserMessage(vi.fn())
            client.setHandoffHeldSource(() => [])
            client.setHeldLocalIdsSource(() => [])
            client.keepAlive(false, 'remote')
            expect(lastHeartbeat()).not.toHaveProperty('heldLocalIds')
        } finally {
            client.close()
        }
    })

    // The answer to `verify-delivery` is not acknowledged the way `messages-consumed` is. Until 2026-12-24 nothing
    // retired the record of a prompt a later process had proven taken from the agent's record: it stayed on disk until
    // it expired, an hour later.

    it('retires what was written down about a prompt once the hub says it settled it on this process\'s answer', async () => {
        const root = home()
        await crashedAfterWriting(root, 'x', 'deploy the release')
        expect(recordsOnDisk(root)).toHaveLength(1)
        const after = new ApiSessionClient('token', createSession(), { persistConsumption: root, dispatchJournal: true, agentRecord: true })
        try {
            after.setDeliveryVerifier(() => ({ x: 'absent' }))
            after.setAgentRecordSource({ read: async () => (
                { entries: [{ digest: dispatchDigest('deploy the release'), at: Date.now() }], complete: true, clockSlackMs: 5_000 }
            ) })
            expect(await ask(after, ['x'], { x: OLD() })).toEqual([{ localId: 'x', state: 'invoked' }])
            // On the answer alone nothing is retired: the hub may not have got it.
            expect(recordsOnDisk(root)).toHaveLength(1)

            // A notice about another session, or one that is not shaped as one, changes nothing.
            settle(after, ['x'], 'some-other-session')
            settle(after, ['x'], 'default')
            socketHarness.sockets.at(-1)!.listeners.get('delivery-settled')![0]!({ sid: after.sessionId })
            socketHarness.sockets.at(-1)!.listeners.get('delivery-settled')![0]!({ sid: after.sessionId, localIds: 'x' })
            expect(recordsOnDisk(root)).toHaveLength(1)

            settle(after, ['x', 'never-heard-of'])
            expect(recordsOnDisk(root)).toEqual([])

            // Settled is the last word here too: a delivery of that row from now on is a repeat, not a prompt to run.
            const delivered = vi.fn()
            after.onUserMessage(delivered)
            await deliver(message('deploy the release', 'x', 1, OLD()))
            expect(delivered).not.toHaveBeenCalled()
        } finally {
            after.close()
        }
    })

    it('keeps the record of a prompt whose own receipt the hub still owes, until that receipt', async () => {
        const root = home()
        const client = new ApiSessionClient('token', createSession(), { persistConsumption: root, dispatchJournal: true })
        try {
            const written = vi.fn((_taken?: boolean) => true)
            client.onUserMessage(() => { written(client.notePromptWritten(['x'], 'deploy the release')) })
            await deliver(message('deploy the release', 'x', 1))
            expect(written).toHaveBeenCalledWith(true)
            client.emitMessagesConsumed(['x'])
            // The receipt is owed: in the harness nothing answers it.
            settle(client, ['x'])
            expect(recordsOnDisk(root)).toHaveLength(1)
        } finally {
            client.close()
        }
    })
})
