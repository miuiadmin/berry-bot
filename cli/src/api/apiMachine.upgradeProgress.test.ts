import { describe, expect, it, vi } from 'vitest'
import { ApiMachineClient } from './apiMachine'
import { RunnerStateSchema, type RunnerState } from '@berry/protocol/schemas'

function create() {
    let state: RunnerState = {pid:process.pid,startedAt:100,status:'running',httpPort:12345}
    const snapshots: RunnerState[] = []
    const record = vi.fn()
    const api = Object.assign(Object.create(ApiMachineClient.prototype), {
        processStartedAt:100,progressWrite:Promise.resolve(),socket:{connected:true},observer:{record},
        updateRunnerState:async (update:(s:RunnerState)=>RunnerState) => {
            state = RunnerStateSchema.parse(update(state))
            snapshots.push(state)
        },
    })
    return {api,record,snapshots,replace:() => {state={...state,pid:process.pid+1,startedAt:200}}}
}

describe('generation-bound upgrade progress',()=>{
    it('coalesces busy ticks without blocking an install and keeps the timing and target across phases',async()=>{
        const {api,record,snapshots}=create()
        api.publishUpgrade('installing','v0.2.8')
        await api.progressWrite
        api.reportHandoff('switching')
        api.reportHandoff('waiting_idle','busy')
        for(let i=0;i<100;i++) api.reportHandoff('waiting_idle','busy')
        await api.progressWrite
        expect(snapshots.map(s=>s.upgrade?.phase)).toEqual(['installing','waiting_idle'])
        expect(snapshots[1]?.upgrade).toMatchObject({pid:process.pid,targetVersion:'0.2.8',startedAt:snapshots[0]?.upgrade?.startedAt})
        expect(snapshots[1]?.httpPort).toBe(12345)
        expect(record).toHaveBeenCalledTimes(2)
        expect(record).toHaveBeenLastCalledWith(expect.objectContaining({kind:'agent_handoff',outcome:'waiting',reason:'busy'}))
    })
    it('drops a queued phase after the process changes instead of writing to the new owner',async()=>{
        const {api,replace,snapshots}=create()
        api.publishUpgrade('installing','0.2.8')
        replace()
        await api.progressWrite
        expect(snapshots).toHaveLength(0)
    })
    it('does not invent an OTA when the periodic version probe reports busy',async()=>{
        const {api,record,snapshots}=create()
        api.reportHandoff('waiting_idle','busy')
        await api.progressWrite
        expect(record).not.toHaveBeenCalled()
        expect(snapshots).toHaveLength(0)
    })
})
