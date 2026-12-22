import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from './types'

/**
 * The runner moves a session to another hub entry by writing `active-hub-entry.json` (and with SIGUSR2); the session's
 * client adopts that (`syncFromStateFile` → `selectEntry(…, 'external-sync')` → `rebuildSocket`). This file is about
 * what a REST call that was already in flight when that happened does to the entry afterwards.
 *
 * The session's socket mock answers `connect` at once, as the real one does after its handshake; the difference is
 * only in timing, and the loop these tests cut short (`dispose` after a few moves) is the one that spins a real
 * worker's event loop for ever when the hub's answers are at once too.
 */

const socketHarness = vi.hoisted(() => ({
    sockets: [] as Array<{
        url: string
        connected: boolean
        listeners: Map<string, Array<(...args: any[]) => void>>
        trigger: (event: string, ...args: any[]) => void
        triggerConnect: () => void
        emitted: Array<{ event: string; args: unknown[] }>
    }>
}))

vi.mock('socket.io-client', () => ({
    io: (url: string) => {
        const state: (typeof socketHarness.sockets)[number] = {
            url,
            connected: false,
            listeners: new Map<string, Array<(...args: any[]) => void>>(),
            trigger: (_event: string, ..._args: any[]) => {},
            triggerConnect: () => {},
            emitted: [] as Array<{ event: string; args: unknown[] }>
        }
        state.trigger = (event: string, ...args: any[]) => {
            for (const listener of state.listeners.get(event) ?? []) listener(...args)
        }
        state.triggerConnect = () => {
            state.connected = true
            state.trigger('connect')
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
                state.listeners.set(event, (state.listeners.get(event) ?? []).filter((candidate) => candidate !== listener))
                return socket
            },
            emit: (event: string, ...args: unknown[]) => {
                state.emitted.push({ event, args })
                return socket
            },
            emitWithAck: async () => ({}),
            timeout: () => ({ emitWithAck: async () => ({}) }),
            connect: () => {
                state.triggerConnect()
                return socket
            },
            disconnect: () => {
                state.connected = false
                return socket
            },
            close: () => {
                state.connected = false
                return socket
            },
            removeAllListeners: () => {
                state.listeners.clear()
                return socket
            }
        }
        Object.assign(socket, { volatile: socket, io: { opts: { reconnection: true } } })
        socketHarness.sockets.push(state)
        return socket
    }
}))

vi.mock('axios', () => ({
    default: {
        get: vi.fn(async () => ({ data: { messages: [] } })),
        post: vi.fn(async () => ({ data: {} })),
        isAxiosError: () => false
    }
}))

import { ApiSessionClient } from './apiSession'
import { HubEntryManager } from './hubEntryManager'

const PRIMARY = 'https://primary.example'
const FALLBACK = 'https://fallback.example'

function createSession(): Session {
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
        collaborationMode: undefined
    }
}

afterEach(() => {
    socketHarness.sockets.length = 0
})

describe('a REST call of a session that is in flight when the runner moves the session to another hub entry', () => {
    it('does not put the entry it was sent on back over the entry the runner moved the session to', async () => {
        const manager = new HubEntryManager({ primaryUrl: PRIMARY, fallbackUrlsEnv: FALLBACK, enablePrimaryProbe: false, stateFilePath: null })
        const moves: string[] = []
        manager.onChange((entry, reason) => { moves.push(`${reason}:${entry}`) })

        // The session's backfill is sent on the primary, and the answer takes a moment.
        let sayWhereItWasSent: (baseUrl: string) => void = () => {}
        const sent = new Promise<string>((resolve) => { sayWhereItWasSent = resolve })
        let answerIt: () => void = () => {}
        const call = manager.executeRestWithFailover((baseUrl) => {
            sayWhereItWasSent(baseUrl)
            return new Promise<{ baseUrl: string }>((resolve) => { answerIt = () => resolve({ baseUrl }) })
        })
        expect(await sent).toBe(PRIMARY)

        // Meanwhile the runner moves the session to the fallback (what the state file and SIGUSR2 do).
        expect(manager.selectEntry(FALLBACK, 'external-sync')).toBe(true)

        answerIt()
        const answer = await call
        expect(answer.baseUrl).toBe(PRIMARY)
        // The answer came from the primary, but the session has since been moved off it by a decision that is not this
        // request's to undo: the next socket is built for the fallback, and one that was sent earlier does not move it back.
        expect(moves).toEqual([`external-sync:${FALLBACK}`])
        expect(manager.getActiveBaseUrl()).toBe(FALLBACK)
        manager.dispose()
    })

    it('moves the session client once, to the entry the runner chose — not back, and not on and on', async () => {
        // `minSwitchDwellMs: 0`: this test is about the client moving once (never bouncing back), not about the dwell
        // that keeps a flapping state file from tearing a connected socket down (see hubEntryManager.test.ts).
        const manager = new HubEntryManager({ primaryUrl: PRIMARY, fallbackUrlsEnv: FALLBACK, enablePrimaryProbe: false, stateFilePath: null, minSwitchDwellMs: 0 })
        const moves: string[] = []
        // The loop these lines are about has no end of its own when the hub answers at once (as the mock here does);
        // it is cut after a few turns so that the test can say what it saw instead of spinning for ever.
        manager.onChange((entry, reason) => {
            moves.push(`${reason}:${entry}`)
            if (moves.length >= 8) manager.dispose()
        })
        const client = new ApiSessionClient('token', createSession(), { hubEntryManager: manager, activeHubEntryFilePath: null })
        // The first connect is in flight: the session's metadata fetch has been sent on the primary and not yet answered.
        expect(socketHarness.sockets.length).toBe(1)

        // The hub's state is asked for again after a reconnect: this is one (socket.io's own, after a drop), and the
        // metadata fetch it starts has been sent on the primary and not yet answered.
        socketHarness.sockets[0]!.triggerConnect()

        // The runner moves the session to the fallback.
        expect(manager.selectEntry(FALLBACK, 'external-sync')).toBe(true)
        await new Promise((resolve) => setTimeout(resolve, 30))

        expect(moves).toEqual([`external-sync:${FALLBACK}`])
        // One socket was built for the entry the runner moved to, and none after it.
        expect(socketHarness.sockets.map((socket) => socket.url)).toEqual([`${PRIMARY}/cli`, `${FALLBACK}/cli`])
        client.close()
        manager.dispose()
    })
})
