import { describe, expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { StoredMachine } from '../../../store'
import type { CliSocketWithData } from '../../socketTypes'
import { registerMachineHandlers, type MachineAlivePayload } from './machineHandlers'
import { registerRpcHandlers } from './rpcHandlers'
import { RpcRegistry } from '../../rpcRegistry'

describe('machine-alive agentModelConfig sanitization', () => {
    function setup() {
        const socket = new EventEmitter() as unknown as CliSocketWithData
        const received: MachineAlivePayload[] = []
        registerMachineHandlers(socket, {
            store: {} as never,
            resolveMachineAccess: () => ({ ok: true, value: { namespace: 'default' } as StoredMachine }),
            emitAccessError: () => {},
            onMachineAlive: (payload) => { received.push(payload) },
        })
        return { socket: socket as unknown as EventEmitter, received }
    }

    it('passes valid agentModelConfig heartbeat reports through', () => {
        const { socket, received } = setup()
        socket.emit('machine-alive', {
            machineId: 'm1',
            time: 123,
            agentModelConfig: {
                revision: 2,
                appliedAt: 100,
                flavors: {
                    claude: { state: 'drifted', driftedKeys: ['ANTHROPIC_BASE_URL'] },
                },
            },
        })

        expect(received).toHaveLength(1)
        expect(received[0]?.agentModelConfig).toEqual({
            revision: 2,
            appliedAt: 100,
            flavors: {
                claude: { state: 'drifted', driftedKeys: ['ANTHROPIC_BASE_URL'] },
            },
        })
    })

    it('strips malformed agentModelConfig without dropping the heartbeat', () => {
        const { socket, received } = setup()
        socket.emit('machine-alive', {
            machineId: 'm1',
            time: 123,
            agentModelConfig: { revision: -5, flavors: 'bad' },
        })

        expect(received).toHaveLength(1)
        expect(received[0]).toEqual({ machineId: 'm1', time: 123 })
        expect('agentModelConfig' in received[0]!).toBe(false)
    })
})

describe('rpcHandlers onRpcRegister hook', () => {
    it('invokes onRpcRegister after registering valid method names', () => {
        const socket = Object.assign(new EventEmitter(), { id: 'sock-1' }) as unknown as CliSocketWithData
        const registry = new RpcRegistry()
        const registered: string[] = []

        registerRpcHandlers(socket, registry, {
            onRpcRegister: (method) => { registered.push(method) },
        })

        ;(socket as unknown as EventEmitter).emit('rpc-register', { method: 'm1:apply-agent-model-config' })
        ;(socket as unknown as EventEmitter).emit('rpc-register', { method: '' })

        expect(registered).toEqual(['m1:apply-agent-model-config'])
        expect(registry.getSocketIdForMethod('m1:apply-agent-model-config')).toBe('sock-1')
    })
})
