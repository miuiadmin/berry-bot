import { describe, expect, it, mock } from 'bun:test'
import { MACHINE_CAPABILITIES } from '@berry/protocol'
import { SyncEngine } from './syncEngine'

function setup() {
    const device = { active: true, namespace: 'n', runnerState: { pid: 1, startedAt: 100 },
        metadata: { capabilities: [MACHINE_CAPABILITIES.UpgradeRunner] } }
    const current = mock(() => device)
    const discover = { status: 'check', currentVersion: '0.2.1', targetVersion: '0.2.2', message: 'ok' }
    const rpc = mock(async (_id: string, request: { check?: boolean; version?: string }) => request.check ? discover : {
        ...discover, status: 'upgraded', phase: 'verified', message: 'verified',
    })
    const plan = mock(() => ['plan'])
    const engine = Object.assign(Object.create(SyncEngine.prototype), {
        machineCache: { getMachineByNamespace: current }, rpcGateway: { upgradeRunner: rpc },
        recordMachineRecovery: plan, recovery: { noteUpgradeReply: mock(() => {}) },
    }) as SyncEngine
    return { engine, rpc, current, device, discover, plan }
}

describe('upgrade discovery precedes recovery mutations', () => {
    it('TLS errors never start handoff or alter session recovery', async () => {
        const { engine, rpc, plan } = setup()
        rpc.mockRejectedValueOnce(new Error('TLS failure'))
        expect((await engine.upgradeMachineRunner('m', 'n')).type).toBe('error')
        expect(rpc).toHaveBeenCalledTimes(1)
        expect(plan).not.toHaveBeenCalled()
    })
    it('pins latest once and treats a self-reported verification as pending', async () => {
        const { engine, rpc, plan } = setup()
        expect(await engine.upgradeMachineRunner('m', 'n')).toMatchObject({type: 'success', result: {phase: 'pending'}})
        expect(rpc.mock.calls[1]).toEqual(['m', {version: '0.2.2'}])
        expect(plan).toHaveBeenCalledWith('m', 'n', 'upgrade', '0.2.2')
    })
    it('does not install onto a different generation', async () => {
        const { engine, current, device, plan } = setup()
        current.mockReturnValueOnce(device).mockReturnValueOnce({ ...device, runnerState: { pid: 1, startedAt: 200 } })
        expect((await engine.upgradeMachineRunner('m', 'n')).type).toBe('error')
        expect(plan).not.toHaveBeenCalled()
    })
    it('same version and version mismatches leave live recovery alone', async () => {
        const { engine, discover, plan, rpc } = setup()
        discover.targetVersion = discover.currentVersion
        expect(await engine.upgradeMachineRunner('m', 'n')).toMatchObject({result:{status:'up-to-date'}})
        expect((await engine.upgradeMachineRunner('m','n',{version:'0.2.3'})).type).toBe('error')
        expect(plan).not.toHaveBeenCalled()
        expect(rpc).toHaveBeenCalledTimes(2)
    })
})

describe('manual and automatic update coordination', () => {
    it('shares a 3-click burst with automation, including the gap between installation and registration', async () => {
        const {engine,rpc,plan,device}=setup()
        const results = await Promise.all([
            engine.upgradeMachineRunner('m','n',{version:'0.2.2'}),
            ...Array.from({length:3},()=>engine.upgradeMachineRunner('m','n')),
        ])
        expect(results.every(x=>x.type==='success' && x.result.phase==='pending')).toBe(true)
        expect(plan).toHaveBeenCalledTimes(1)
        expect(rpc).toHaveBeenCalledTimes(2)
        expect(await engine.upgradeMachineRunner('m','n')).toMatchObject({type:'success',result:{phase:'pending'}})
        expect((await engine.upgradeMachineRunner('m','n',{version:'0.2.3'})).type).toBe('error')
        expect((await engine.upgradeMachineRunner('m','other')).type).toBe('error')
        expect(rpc).toHaveBeenCalledTimes(2)
        device.runnerState={pid:2,startedAt:200}
        await engine.upgradeMachineRunner('m','n')
        expect(plan).toHaveBeenCalledTimes(2)
    })
    it('keeps an ambiguous post-dispatch outcome instead of retrying on a second click',async()=>{
        const {engine,rpc,discover,plan}=setup()
        rpc.mockResolvedValueOnce(discover).mockRejectedValueOnce(new Error('timeout'))
        expect(await engine.upgradeMachineRunner('m','n')).toMatchObject({type:'error',code:'unknown_outcome'})
        expect((await engine.upgradeMachineRunner('m','n')).type).toBe('error')
        expect(rpc).toHaveBeenCalledTimes(2)
        expect((await engine.upgradeMachineRunner('m','n',{check:true})).type).toBe('success')
        expect(rpc).toHaveBeenCalledTimes(3)
        expect(plan).toHaveBeenCalledTimes(1)
    })
    it('recognizes an installed-but-busy device after Core replacement without another install',async()=>{
        const {engine,device,rpc,plan}=setup()
        Object.assign(device.metadata,{happyCliVersion:'0.2.1'})
        Object.assign(device.runnerState,{status:'running',upgrade:{pid:1,phase:'waiting_idle',targetVersion:'0.2.2',startedAt:200,updatedAt:201}})
        expect(await engine.upgradeMachineRunner('m','n')).toMatchObject({type:'success',result:{phase:'pending',handoffTriggered:false}})
        expect(rpc).not.toHaveBeenCalled()
        expect(plan).not.toHaveBeenCalled()
    })
})
