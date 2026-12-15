import { ObservationBatchSchema } from '@berry/protocol/observation'
import type { CliSocketWithData } from '../../socketTypes'
import type { Store } from '../../../store'

/** Auth scope is fixed by the handshake. Diagnostics never authorize a session operation. */
export function registerObservations(socket: CliSocketWithData, store: Store): void {
    const namespace = socket.data.namespace
    const { sessionId, machineId, clientType } = socket.handshake.auth ?? {}
    const machine = clientType === 'machine-scoped' && typeof machineId === 'string' && machineId && !sessionId
    const session = clientType === 'session-scoped' && typeof sessionId === 'string' && sessionId && !machineId
    if (!namespace || (!session && !machine)) return
    let budget = 12
    let reset = Date.now() + 10000
    socket.on('observation-batch', (raw, ack) => {
        if (typeof ack !== 'function') return
        const now = Date.now()
        if (now >= reset) { reset = now + 10000; budget = 12 }
        if (--budget < 0) return ack({ok:false, enabled:false})
        try {
            if (!store.telemetry.observationsEnabled()) return ack({ok:true, enabled:false})
            if (!Array.isArray(raw) || raw.length > 32) return ack({ok:false, enabled:false})
            const batch = ObservationBatchSchema.safeParse(raw)
            if (!batch.success) return ack({ok:false, enabled:false})
            const row = session ? store.sessions.getSessionByNamespace(sessionId, namespace) : null
            const device = session ? (row?.metadata as { machineId?: unknown } | null)?.machineId : machineId
            if (typeof device !== 'string' || !device || !store.machines.getMachineByNamespace(device, namespace)) {
                return ack({ok:true, enabled:false})
            }
            if (batch.data.length) store.telemetry.saveObservations({ namespace, machineId: device,
                source: session ? 'session' : 'agent', ...(session ? { sessionId } : {}) }, batch.data)
            ack({ok:true, enabled:true})
        } catch {
            // A write failure is not revocation: the device must retain this batch.
            ack({ok:false, enabled:false})
        }
    })
    socket.emit('observation-ready')
}
