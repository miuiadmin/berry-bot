import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from './types'

/**
 * The runner moves a session to another hub entry (connect failures, a flap, the primary coming back): the session's
 * socket is built again for that entry. What the hub can call afterwards depends on the CLI saying its RPC methods again
 * on the new socket — and on a call that arrives on the old one being left alone.
 *
 * (This is the test that could not be written while a REST answer of the entry just left put that entry back: the two
 * sockets, each with a fetch in flight, moved the entry to and fro for ever when the hub answered at once.)
 */
const socketHarness = vi.hoisted(() => ({
    sockets: [] as Array<{
        url: string
        options: Record<string, unknown>
        connected: boolean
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

import { ApiSessionClient } from './apiSession'
import { RPC_METHODS } from '@berry/protocol/rpcMethods'
import { registerSessionConfigRpc } from '@/agent/sessionConfigRpc'
import { HubEntryManager } from './hubEntryManager'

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

describe('ApiSessionClient RPC handlers on the socket built for another hub entry', () => {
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

    it('and on the socket built for another hub entry: the methods are said on the new one, and the old one answers nothing', async () => {
        socketHarness.sockets.length = 0
        const manager = new HubEntryManager({ primaryUrl: 'https://primary.example', fallbackUrlsEnv: 'https://fallback-a.example', enablePrimaryProbe: false, stateFilePath: null })
        const applied: unknown[] = []
        const client = new ApiSessionClient('token', createSession(), { hubEntryManager: manager, activeHubEntryFilePath: null })
        registerSessionConfigRpc({
            rpcHandlerManager: client.rpcHandlerManager,
            flavor: 'claude',
            modelMode: 'nullable',
            onApply: (config) => { applied.push(config) },
        })
        const first = socketHarness.sockets[0]!
        first.triggerConnect()
        expect(registrations(first)).toContain(`${SESSION}:${RPC_METHODS.SetSessionConfig}`)

        // The runner moved to the fallback: the session's socket is built again for it.
        expect(manager.selectEntry('https://fallback-a.example', 'connect-failure')).toBe(true)
        const second = socketHarness.sockets[1]!
        second.triggerConnect()
        expect(registrations(second)).toContain(`${SESSION}:${RPC_METHODS.SetSessionConfig}`)
        expect(registrations(second)).toContain(`${SESSION}:${RPC_METHODS.Ping}`)
        const answer = await call(second, `${SESSION}:${RPC_METHODS.SetSessionConfig}`, { model: 'on-the-fallback' })
        expect(JSON.parse(answer)).toEqual({ applied: { model: 'on-the-fallback' } })

        // The old socket is no longer the session's: a call that arrives on it is not answered.
        let answered = false
        void call(first, `${SESSION}:${RPC_METHODS.SetSessionConfig}`, { model: 'stale' }).then(() => { answered = true })
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(answered).toBe(false)
        expect(applied).toEqual([{ model: 'on-the-fallback' }])
        client.close()
        manager.dispose()
    })
})
