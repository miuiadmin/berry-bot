import { describe, expect, it } from 'bun:test'
import { waitUntil } from '@berry/protocol/wait'
import {
    AUTO_UPGRADE_MAX_ATTEMPTS,
    AUTO_UPGRADE_RETRY_MS,
    AgentAutoUpgradeLoop,
    autoUpgradeDecision,
    isNewerVersion,
} from './agentAutoUpgrade'

/**
 * A device that reports an older build than this hub's is upgraded by the hub itself, through the same signed-OTA
 * path `runner upgrade` takes — no session on that host, no operator click. These are the gates:
 * offline never acts, an Agent too old to take it over the wire is left to a person, a device that refused is not
 * hammered, and the loop stops asking after a few tries.
 */
const machine = (over: Partial<{ id: string; active: boolean; version: string; capabilities: unknown }> = {}) => ({
    id: over.id ?? 'm1',
    namespace: 'default',
    active: over.active ?? true,
    metadata: {
        happyCliVersion: over.version ?? '0.2.3',
        capabilities: over.capabilities ?? ['upgrade-runner'],
    },
})

describe('agent auto upgrade', () => {
    it('orders versions numerically, not lexically', () => {
        expect(isNewerVersion('0.2.10', '0.2.9')).toBe(true)
        expect(isNewerVersion('0.2.9', '0.2.10')).toBe(false)
        expect(isNewerVersion('0.3.0', '0.2.99')).toBe(true)
        expect(isNewerVersion('0.2.4', '0.2.4')).toBe(false)
        expect(isNewerVersion('nonsense', '0.2.4')).toBe(false)
    })

    it('acts on a device that is behind and can take an OTA', () => {
        expect(autoUpgradeDecision(machine({ version: '0.2.3' }), 0, undefined, '0.2.4'))
            .toEqual({ act: true, machineId: 'm1', namespace: 'default', from: '0.2.3', to: '0.2.4' })
    })

    it('never acts on an offline device, a current one, or one too old for OTA', () => {
        expect(autoUpgradeDecision(machine({ active: false }), 0, undefined, '0.2.4').act).toBe(false)
        expect(autoUpgradeDecision(machine({ version: '0.2.4' }), 0, undefined, '0.2.4')).toEqual({ act: false, reason: 'up-to-date' })
        expect(autoUpgradeDecision(machine({ capabilities: [] }), 0, undefined, '0.2.4')).toEqual({ act: false, reason: 'unsupported' })
    })

    it('backs off after a refusal and gives up after a few tries', () => {
        const record = { version: '0.2.4', attempts: 1, wait: waitUntil('auto-upgrade:retry', 1_000, 'retry') }
        expect(autoUpgradeDecision(machine(), 500, record, '0.2.4')).toEqual({ act: false, reason: 'cooling-down' })
        expect(autoUpgradeDecision(machine(), 2_000, record, '0.2.4').act).toBe(true)
        expect(autoUpgradeDecision(machine(), 2_000, { version: '0.2.4', attempts: AUTO_UPGRADE_MAX_ATTEMPTS, wait: waitUntil('auto-upgrade:retry', 0, 'attention') }, '0.2.4'))
            .toEqual({ act: false, reason: 'exhausted' })
    })

    it('runs the upgrade once per device and records the refusal with its pause', async () => {
        let now = 0
        const upgrades: string[] = []
        const loop = new AgentAutoUpgradeLoop({
            enabled: async () => true,
            machines: () => [machine({ id: 'a', version: '0.2.3' }), machine({ id: 'b', version: '0.2.3' }), machine({ id: 'c', version: '0.2.4' })],
            upgrade: async (machineId) => {
                upgrades.push(machineId)
                return machineId === 'a'
                    ? { type: 'success' as const }
                    : { type: 'error' as const, code: 'upgrade_failed', message: 'refused' }
            },
            now: () => now,
            log: () => {},
            target: '0.2.4',
        })

        expect(await loop.pass()).toEqual(['upgraded', 'failed'])
        expect(upgrades).toEqual(['a', 'b'])

        // The next pass inside the pause asks nothing of b. Device `a` did accept the install: at the verify window it has
        // still not registered the new build, so the loop says the install never landed and gives it a fresh budget — the
        // old expectation here was `[]`, i.e. a built that was accepted and never installed stayed silent forever.
        now += AUTO_UPGRADE_RETRY_MS / 2
        expect(await loop.pass()).toEqual(['failed'])
        expect(upgrades).toEqual(['a', 'b'])
        // And the pass after that re-drives `a`, because a device that never landed is not a finished case. `b` is still
        // inside its own retry pause, so it is not asked again yet.
        expect(await loop.pass()).toEqual(['upgraded'])
        expect(upgrades.filter((id) => id === 'a')).toHaveLength(2)
    })

    it('does nothing at all when the switch is off', async () => {
        let asked = 0
        const loop = new AgentAutoUpgradeLoop({
            enabled: async () => false,
            machines: () => [machine()],
            upgrade: async () => { asked += 1; return { type: 'success' as const } },
            log: () => {},
            target: '0.2.4',
        })
        expect(await loop.pass()).toEqual([])
        expect(asked).toBe(0)
    })
})

it('does not keep requesting an accepted handoff or a lost reply while the old PID still reports', async () => {
    let time=0
    const seen:string[]=[]
    const loop = new AgentAutoUpgradeLoop({
        enabled:async()=>true, target:'0.2.6', now:()=>time, log:()=>{},
        machines:()=>[machine(),{...machine(), namespace:'other'}],
        upgrade:async (_id,ns)=>{ seen.push(ns); if(ns==='other') throw Error('timeout');return {type:'success'} },
    })
    await Promise.all([loop.pass(),loop.pass()])
    time+=AUTO_UPGRADE_RETRY_MS*20
    await loop.pass()
    expect(seen).toEqual(['default','other'])
})
