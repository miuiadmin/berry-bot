import { expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../../store'
import { coreObservation } from '../../../store/observations'
import { writeTelemetryLevel } from '../../../config/telemetryLevel'
import { registerObservations } from './observations'
import type { CliSocketWithData } from '../../socketTypes'
import type { ObservationAck } from '@berry/protocol/observation'

it('diagnostic batches: opt-in, per-handshake isolation, late ACK replay and revocation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-observe-'))
    const store = new Store(join(dir,'db'))
    try {
        const machineId = 'machine-private'
        store.machines.getOrCreateMachine(machineId, {}, null, 'default')
        const s = store.sessions.getOrCreateSession('demo', {machineId, host:'private-host', path:'/redacted'}, null,'default')
        const attach = (namespace: string, auth: object) => {
            const socket = Object.assign(new EventEmitter(), {data:{namespace},handshake:{auth}})
            registerObservations(socket as unknown as CliSocketWithData, store)
            return (events: unknown) => {
                let receipt: ObservationAck | undefined
                socket.emit('observation-batch',events,(answer:ObservationAck) => {receipt=answer})
                return receipt
            }
        }
        const auth = {sessionId:s.id,clientType:'session-scoped'}
        const send = attach('default',auth)
        const message = coreObservation(s.id, 'private-local', {kind:'prompt_sent',outcome:'committed'})
        expect(send([])).toEqual({ok:true,enabled:false})
        await writeTelemetryLevel(dir,1)
        await store.telemetry.refreshLevel(dir)
        expect(send([])).toEqual({ok:true,enabled:true})
        expect(attach('other',auth)([message])).toEqual({ok:true,enabled:false})
        expect(attach('default',{...auth,machineId})([message])).toBeUndefined()
        expect(send([{...message,text:'private'}])?.ok).toBe(false)
        expect(send(Array(33).fill(message))?.ok).toBe(false)
        expect(send([message])?.ok).toBe(true)
        expect(send([message])?.ok).toBe(true)
        const agent = attach('default',{machineId,clientType:'machine-scoped'})
        expect(agent([{id:randomUUID(),at:Date.now(),kind:'agent_upgrade'}])).toEqual({ok:true,enabled:true})
        store.telemetry.saveObservations({namespace:'default',machineId,sessionId:s.id,source:'core'},[coreObservation(s.id,'private-local',{kind:'task_queued'})])
        const q = {limit:20,since:0}
        const stored = store.telemetry.observations('default',q)
        expect(stored).toHaveLength(3)
        expect(JSON.stringify(stored)).not.toContain('private')
        expect(store.telemetry.observations('default',{...q,sessionId:s.id,trace:message.trace})).toHaveLength(2)
        expect(store.telemetry.observations('other',q)).toEqual([])
        await writeTelemetryLevel(dir,0)
        await store.telemetry.refreshLevel(dir)
        expect(send([{...message,id:randomUUID()}])).toEqual({ok:true,enabled:false})
        expect(store.telemetry.observations('default',q)).toHaveLength(3)
    } finally {store.close();rmSync(dir, {recursive:true,force:true})}
})
