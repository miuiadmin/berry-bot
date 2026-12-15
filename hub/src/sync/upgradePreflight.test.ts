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
