import { describe, expect, it, mock } from 'bun:test'
import type { CliSocketWithData } from '../../socketTypes'
import { registerMachineHandlers, type MachineHandlersDeps, type SessionChildExitedHandler } from './machineHandlers'

const notice = { machineId: 'device', sid: 's', pid: 3, processStartMarker: 'generation', time: 42, exitKind: 'unexpected_exit' }
function fixture(handler?: SessionChildExitedHandler) {
    let receive!: (payload: unknown, ack?: (value: unknown) => void) => Promise<void>
    const socket = {
        handshake: { auth: { clientType: 'machine-scoped', machineId: 'device' } },
        on(event: string, fn: typeof receive) { if (event === 'session-child-exited') receive = fn }
    }
    registerMachineHandlers(socket as unknown as CliSocketWithData, {
        store: {} as MachineHandlersDeps['store'],
        resolveMachineAccess: id => id === 'device'
            ? { ok: true, value: { namespace: 'authorized' } as never }
            : { ok: false, reason: 'not-found' as never },
        emitAccessError: () => {},
        onSessionChildExited: handler
    })
    return receive
}

describe('session-child-exited', () => {
    it('binds namespace and waits for persistence before ACK; legacy events need no callback', async () => {
        let commit!: (value: boolean) => void
        const pending = new Promise<boolean>(resolve => { commit = resolve })
        const core = mock(() => pending)
        const ack = mock(() => {})
        const receive = fixture(core)
        const result = receive({ ...notice, namespace: 'other' }, ack)
        expect(core).toHaveBeenCalledWith({ ...notice, namespace: 'authorized' })
        expect(ack).not.toHaveBeenCalled()
        commit(true)
        await result
        expect(ack).toHaveBeenCalledWith({ ok: true })
        await receive({ machineId: 'device', sid: 's', pid: 3, time: 42 })
        expect(core).toHaveBeenCalledTimes(2)
    })

    it('never confirms missing, unready or failed handlers', async () => {
        const ack = mock(() => {})
        await fixture()(notice, ack)
        await fixture(() => undefined)(notice, ack)
        await fixture(() => false)(notice, ack)
        await fixture(async () => { throw new Error('write failed') })(notice, ack)
        expect(ack).not.toHaveBeenCalled()
    })

    it('rejects missing generation, invalid classification and inaccessible machine', async () => {
        const core = mock(() => true)
        const ack = mock(() => {})
        const receive = fixture(core)
        for (const patch of [{ processStartMarker: ' ' }, { exitKind: 'maybe' }, { machineId: 'other' }]) {
            await receive({ ...notice, ...patch }, ack)
        }
        expect(core).not.toHaveBeenCalled()
        expect(ack).not.toHaveBeenCalled()
    })
})
