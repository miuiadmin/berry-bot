import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The runner's relay socket (calls between runners) follows the runner's own socket to the hub:
 * `ApiMachineClient` tells it what that socket did, and gives it the way to look at the hub's
 * `/health`. What the relay does with that is `modelRelay/runnerRelay.test.ts`'s to say.
 */

const ioMock = vi.hoisted(() => vi.fn())
const startRunnerRelayMock = vi.hoisted(() => vi.fn((_deps: unknown) => ({ connected: () => false, stop: async () => {}, hubSocket: vi.fn() })))

vi.mock('socket.io-client', () => ({ io: ioMock }))
vi.mock('@/modelRelay/runnerRelay', () => ({ startRunnerRelay: startRunnerRelayMock }))

import { ApiMachineClient } from './apiMachine'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'
import type { Machine } from './types'
import type { RunnerRelayDeps } from '@/modelRelay/runnerRelay'

function makeMachine(id: string): Machine {
    return {
        id,
        namespace: 'default',
        seq: 1,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: null,
        metadataVersion: 0,
        runnerState: null,
        runnerStateVersion: 0
    }
}

type MachineSocket = {
    fire: (event: string, ...args: unknown[]) => void
    close: ReturnType<typeof vi.fn>
}

/** A socket.io double whose connect / disconnect a test fires as the real client would. */
function trackMachineSockets(): MachineSocket[] {
    const created: MachineSocket[] = []
    ioMock.mockImplementation(() => {
        const handlers = new Map<string, (...args: unknown[]) => void>()
        const socket = {
            on: (event: string, handler: (...args: unknown[]) => void) => { handlers.set(event, handler) },
            emit: vi.fn(),
            emitWithAck: vi.fn().mockResolvedValue({ result: 'success', version: 1, runnerState: { status: 'running', capabilities: {} } }),
            removeAllListeners: vi.fn(),
            close: vi.fn(),
        }
        created.push({
            fire: (event, ...args) => handlers.get(event)?.(...args),
            close: socket.close,
        })
        return socket
    })
    return created
}

describe('ApiMachineClient and its relay socket', () => {
    beforeEach(() => {
        ioMock.mockReset()
        startRunnerRelayMock.mockClear()
        vi.spyOn(logger, 'debug').mockImplementation(() => {})
        vi.spyOn(logger, 'info').mockImplementation(() => {})
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('the relay is told of the hub\'s /health, and of what the runner\'s own socket does — connected, disconnected, connected — on the entry that socket is on', async () => {
        const machineSockets = trackMachineSockets()
        const client = new ApiMachineClient('cli-token', makeMachine('relay-follow'))
        try {
            const deps = startRunnerRelayMock.mock.calls[0]![0] as RunnerRelayDeps
            // The way to the hub's /health: a plain fetch, nothing of the hub's own.
            expect(typeof deps.healthFetch).toBe('function')
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
            const signal = new AbortController().signal
            await deps.healthFetch!('https://hub.example.com/health', signal)
            expect(fetchSpy).toHaveBeenCalledWith('https://hub.example.com/health', { signal })
            fetchSpy.mockRestore()

            const relay = startRunnerRelayMock.mock.results[0]!.value as { hubSocket: ReturnType<typeof vi.fn> }
            expect(relay.hubSocket).not.toHaveBeenCalled()
            client.connect()
            const first = machineSockets[0]!
            first.fire('connect')
            expect(relay.hubSocket).toHaveBeenCalledTimes(1)
            expect(relay.hubSocket).toHaveBeenLastCalledWith('connected', configuration.apiUrl)
            first.fire('disconnect', 'transport close')
            expect(relay.hubSocket).toHaveBeenLastCalledWith('disconnected', configuration.apiUrl)
            // A reconnect of the runner's own socket: said again, on the entry it is on by then.
            first.fire('connect')
            expect(relay.hubSocket).toHaveBeenCalledTimes(3)
            expect(relay.hubSocket).toHaveBeenLastCalledWith('connected', configuration.apiUrl)
        } finally {
            client.shutdown()
        }
    })
})
