import { expect, test } from 'bun:test'
import { RunnerStateSchema } from './schemas'

test('upgrade progress is optional, strictly bounded and tolerant of future phases',()=>{
    const base={status:'running',pid:1,startedAt:10}
    const upgrade={pid:1,phase:'waiting_idle',targetVersion:'0.2.10',startedAt:20,updatedAt:21}
    expect(RunnerStateSchema.parse(base)).toEqual(base)
    expect(RunnerStateSchema.parse({...base,upgrade:{...upgrade,extra:'private'}}).upgrade).toEqual(upgrade)
    for(const invalid of [{phase:'future'},{pid:0},{updatedAt:12},{targetVersion:'invalid'}]) {
        const parsed=RunnerStateSchema.parse({...base,upgrade:{...upgrade,...invalid}})
        expect(parsed.upgrade).toBeUndefined()
        expect(parsed.status).toBe('running')
    }
})
