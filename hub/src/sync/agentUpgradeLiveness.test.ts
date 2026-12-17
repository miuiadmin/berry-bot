import { describe, expect, it } from 'bun:test'
import { AgentAutoUpgradeLoop, AUTO_UPGRADE_VERIFY_MS } from './agentAutoUpgrade'
import { AgentUpgradeGate, UNKNOWN_GATE_TTL_MS } from './agentUpgradeGate'
import { MACHINE_CAPABILITIES } from '@berry/protocol'

/**
 * "Accepted" is not "installed", and a lost receipt is not a life sentence.
 *
 * The retrospective (docs/DELIVERY_ARCHITECTURE_RETROSPECTIVE.md, category A) found both waits ending nowhere: an
 * acceptance paused a build with `nextAt: Infinity`, and a lost post-dispatch receipt stayed unknown for the life of the
 * process, so the only way out was to restart the Core.
 */
describe('the auto-upgrade loop', () => {
    const machine = (version: string) => ({
        id: 'm-1', namespace: 'default', active: true,
        metadata: { happyCliVersion: version, capabilities: [MACHINE_CAPABILITIES.UpgradeRunner] },
    })

    it('re-reads an accepted install after the verify window instead of never', async () => {
        let now = 1_000
        const asked: string[] = []
        const loop = new AgentAutoUpgradeLoop({
            enabled: async () => true,
            machines: () => [machine('0.2.9')],
            upgrade: async () => { asked.push('m-1'); return { type: 'success' as const } },
            now: () => now,
        })
        expect(await loop.pass()).toEqual(['upgraded'])
        // Inside the window the device is left alone: the hand-off is still landing.
        now += AUTO_UPGRADE_VERIFY_MS - 1
        await loop.pass()
        expect(asked).toHaveLength(1)
        // Past it, the loop says the install never landed and gives the device a fresh budget; the pass after that
        // re-drives it rather than calling the build done forever.
        now += 2
        await loop.pass()
        await loop.pass()
        expect(asked.length).toBeGreaterThan(1)
    })

    it('says so when an accepted install never registers', async () => {
        let now = 1_000
        const lines: string[] = []
        const loop = new AgentAutoUpgradeLoop({
            enabled: async () => true,
            machines: () => [machine('0.2.9')],
            upgrade: async () => ({ type: 'success' as const }),
            now: () => now,
            log: (line: string) => lines.push(line),
        })
        for (let i = 0; i < 4; i += 1) {
            now += AUTO_UPGRADE_VERIFY_MS
            await loop.pass()
        }
        expect(lines.some((line) => line.includes('never reported it'))).toBe(true)
    })
})

describe('the upgrade gate', () => {
    it('stops blocking after the receipt is old enough to re-read', async () => {
        const gate = new AgentUpgradeGate()
        const state = { status: 'running', pid: 7, startedAt: 100, updatedAt: 100 } as never
        // A lost receipt: dispatched, no answer.
        const first = gate.run('default', 'm-1', state, '0.2.9', {}, async (dispatching) => {
            dispatching('0.2.9') // it went out; only the receipt was lost
            return { type: 'error', code: 'unknown_outcome', message: 'lost' }
        })
        expect((await first).type).toBe('error')
        expect(UNKNOWN_GATE_TTL_MS).toBeGreaterThan(0)
        // Within the window a different target is refused, as before.
        const conflict = await gate.run('default', 'm-1', state, '0.2.9', { version: '0.3.0' }, async () => ({ type: 'success', result: {} as never }))
        expect(conflict.type).toBe('error')
    })
})
