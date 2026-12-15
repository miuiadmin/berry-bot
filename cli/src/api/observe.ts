import { createHash, randomUUID } from 'node:crypto'
import type { ObservationEvent, ObservationAck } from '@berry/protocol/observation'
import { APP_VERSION } from '@berry/protocol/buildInfo'
import { configuration } from '@/configuration'
import { ObservationOutbox } from './observationOutbox'

export type ObservationInput = Omit<ObservationEvent, 'id' | 'at' | 'version' | 'trace'>
type Connection = {
    connected: boolean
    id?: string
    timeout(ms: number): { emitWithAck(event: 'observation-batch', events: ObservationEvent[]): Promise<ObservationAck> }
}

/** Standalone diagnostics. The caller never waits for a disk operation or an ACK. */
export class OperationObserver {
    private queue?: ObservationOutbox
    private scopeId = ''
    private socket?: () => Connection | undefined
    private ready = false
    start(scope: 'agent' | 'session', id: string, token: string, socket: () => Connection | undefined): void {
        this.socket = socket
        this.scopeId = id
        try {
            if (!this.queue) {
                this.queue = new ObservationOutbox({
                    scope, id, home: configuration.happyHomeDir, server: configuration.apiUrl, token,
                    send: async events => {
                        const link = this.socket?.()
                        if (!link?.connected || !link.id || !this.ready) throw new Error('Observer disconnected')
                        const connection = link.id
                        const reply = await link.timeout(7000).emitWithAck('observation-batch', events)
                        if (!link.connected || this.socket?.() !== link || link.id !== connection) throw new Error('Connection changed')
                        return reply
                    },
                })
            }
            this.ready = true
            this.queue.start()
            const queue = this.queue
            void queue.flush().then(() => {
                if (this.ready && this.queue === queue) this.record({ kind: 'connected', outcome: 'ok' })
            }).catch(() => {})
        } catch { /* Diagnostics must never interfere with startup. */ }
    }
    record(info: ObservationInput, localId?: string | null): void {
        if (!this.queue) return
        try {
            const trace = localId ? createHash('sha256').update(JSON.stringify([this.scopeId, localId])).digest('hex').slice(0, 32) : undefined
            this.queue.record({ ...info, id: randomUUID(), at: Date.now(), version: APP_VERSION, trace })
        } catch { /* Caller keeps going, even if the local diagnostics directory failed. */ }
    }
    disconnect(): void {
        this.ready = false
        this.record({ kind: 'disconnected', outcome: 'unknown', reason: 'network' })
    }
    close(): void { this.ready = false; this.queue?.stop(); this.queue = undefined; this.socket = undefined }
}
