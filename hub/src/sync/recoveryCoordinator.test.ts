import { describe, expect, it, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Machine, Session } from '@berry/protocol/types'
import { RecoveryStore } from '../store/recoveryStore'
import { RecoveryCoordinator } from './recoveryCoordinator'

function fixture(probe: () => Promise<boolean | 'native_ready'> = async () => true, resumeIdle?: () => Promise<boolean>, resumeBlocked?: () => boolean, store = new RecoveryStore(':memory:')) {
    let now = 1_000
    let authorized = true
    let probes = 0
    const session = {
        namespace: 'ns', id: 's', active: true, activeAt: now, createdAt: 1,
        metadata: { machineId: 'm', path: '/fixture', flavor: 'dsh', startedBy: 'runner', hostStartMarker: 'start-1', dshSessionId: 'native' }
    } as Session
    const machine = { namespace: 'ns', id: 'm', active: true, runnerState: { status: 'running', startedAt: 10 } } as Machine
    const coordinator = new RecoveryCoordinator(store, {
        resumeIdle, resumeBlocked, now: () => now, session: () => session, machine: () => machine,
        authorized: () => authorized, nativeId: s => s.metadata?.dshSessionId,
        busy: () => false, probe: async () => { probes++; return probe() }
    })
    return {
        machine, session, coordinator, store, item: () => store.list('ns')[0]!, probes: () => probes,
        advance: (ms: number) => { now += ms; session.activeAt = now }, revoke: () => { authorized = false }
    }
}

describe('recovery coordinator', () => {
    it('reopens an interrupted lease in the same SQLite plan and fences stale or competing reports', () => {
        const dir = mkdtempSync(join(import.meta.dir, '.recovery-test-'))
        const path = join(dir, 'fixture.db')
        const first = new RecoveryStore(path)
        try {
            const target = { namespace: 'n', machineId: 'm', sessionId: 's', identity: 'hash', originalRun: null, blocker: null, runnerStartedAt: null }
            first.record([target, target], 'disconnect', 0)
            const [old] = first.due(0)
            expect(first.claim(old!, 0)).toBe(true)
            first.close()
            const second = new RecoveryStore(path)
            try {
                second.record([target], 'startup', 1)
                expect(second.due(9999)).toHaveLength(0)
                const [next] = second.due(10000)
                expect(next!.actionId).toBe(old!.actionId)
                expect(second.claim(next!, 10000)).toBe(true)
                expect(second.claim(old!, 10000)).toBe(false)
                expect(second.report(old!, 'recovered', 'late', 10001, null)).toBe(false)
                second.cancel('n', 's', 'archived', 10002)
                expect(second.report(next!, 'recovered', 'late', 10003, null)).toBe(false)
                expect(second.list('n')).toMatchObject([{ status: 'cancelled', intentVersion: 2 }])
                expect(second.list('other')).toEqual([])
                expect(second.list('n', 'other')).toEqual([])
            } finally { second.close() }
        } finally { first.close(); rmSync(dir, { recursive: true, force: true }) }
    })

    it('wakes an offline plan on an inventory report, requiring a session probe', async () => {
        const f = fixture()
        f.machine.active = false
        f.coordinator.record([f.session], 'startup')
        await f.coordinator.tick()
        expect(f.item()).toMatchObject({ status: 'waiting', reason: 'device_offline' })
        expect(f.item().nextCheckAt).toBeGreaterThan(1000)
        for (let i = 0; i < 10; i++) f.coordinator.heartbeat(f.machine, ['s'], true)
        expect(f.item().attempts).toBe(1)
        f.machine.active = true
        f.coordinator.heartbeat(f.machine, ['s'], true)
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(f.probes()).toBe(1)
        expect(f.item().status).toBe('recovered')
    })

    for (const change of ['stop', 'revoke', 'archive', 'workspace'] as const) {
        it(`ignores a late ping after ${change}`, async () => {
            let finish!: (answer: boolean) => void
            const f = fixture(() => new Promise<boolean>(resolve => { finish = resolve }))
            f.coordinator.heartbeat(f.machine, ['s'], true)
            f.coordinator.record([f.session], 'disconnect')
            const tick = f.coordinator.tick()
            expect(f.item().status).toBe('verifying')
            if (change === 'stop') f.coordinator.cancel('s', 'stopped')
            if (change === 'revoke') f.revoke()
            if (change === 'archive') f.session.metadata!.lifecycleState = 'archived'
            if (change === 'workspace') f.session.metadata!.path = '/another'
            finish(true)
            await tick
            expect(f.item().status).toBe(change === 'workspace' ? 'uncertain' : 'cancelled')
            expect(f.probes()).toBe(1)
        })
    }

    it('does not infer task completion or restart on missing capabilities or empty inventory', async () => {
        const f = fixture()
        f.session.thinking = true
        f.coordinator.record([f.session], 'disconnect')
        f.session.thinking = false
        await f.coordinator.tick()
        expect(f.item().reason).toBe('inventory_required')
        f.coordinator.heartbeat(f.machine, [], true)
        expect(f.item().reason).toBe('run_unconfirmed')
        expect(f.probes()).toBe(0)
    })

    it('does not report installation as handoff; retries probes with a cap and opens the circuit', async () => {
        const f = fixture(async () => false)
        f.coordinator.heartbeat(f.machine, ['s'], true)
        f.coordinator.record([f.session], 'upgrade')
        await f.coordinator.tick()
        expect(f.item().reason).toBe('handoff_unverified')
        f.machine.runnerState!.startedAt = 11
        for (let i = 0; i < 12; i++) {
            f.advance(30_000)
            f.coordinator.heartbeat(f.machine, ['s'], false)
            await f.coordinator.tick()
        }
        expect(f.item()).toMatchObject({ status: 'attention', nextCheckAt: null })
        expect(f.probes()).toBeLessThanOrEqual(8)
        expect(f.probes()).toBeGreaterThan(1)
    })

    it('keeps a stop a person asked for fenced until the resume that answers for it', () => {
        const f = fixture()
        f.coordinator.cancel('s', 'stopped')
        const version = f.coordinator.stopFenceVersion('ns', 's')
        expect(version).toBeGreaterThan(0)
        expect(f.coordinator.stopFenced('ns', 's')).toBe(true)
        // The end report of the process the stop ended is not a hand opening the session again.
        f.coordinator.cancel('s', 'terminated')
        expect(f.coordinator.stopFenced('ns', 's')).toBe(true)
        // A resume that began before a newer stop may not retire that stop.
        f.coordinator.cancel('s', 'stopped')
        f.coordinator.reopen('ns', 's', version!)
        expect(f.coordinator.stopFenced('ns', 's')).toBe(true)
        // The resume of the current stop answers for exactly that stop.
        f.coordinator.reopen('ns', 's', f.coordinator.stopFenceVersion('ns', 's')!)
        expect(f.coordinator.stopFenced('ns', 's')).toBe(false)
        // A stop of another session, or of another namespace's session, is not this one's fence.
        f.coordinator.cancel('s', 'stopped')
        expect(f.coordinator.stopFenced('ns', 'other')).toBe(false)
        expect(f.coordinator.stopFenced('other', 's')).toBe(false)
    })

    it('never takes a hub path down with it when its store will not answer', async () => {
        const f = fixture()
        f.store.close()
        const warns: string[] = []
        const warn = spyOn(console, 'warn').mockImplementation((line: unknown) => warns.push(String(line)))
        try {
            f.coordinator.record([f.session], 'disconnect')
            f.coordinator.cancel('s', 'stopped')
            f.coordinator.heartbeat(f.machine, ['s'], true)
            f.coordinator.registered('ns', 'm')
            expect(f.coordinator.list('ns')).toBeNull()
            // A fence that cannot be read counts as fenced: a stop outranks an automatic recycle.
            expect(f.coordinator.stopFenced('ns', 's')).toBe(true)
            // The rounds the signals scheduled settle into the backoff circuit.
            await new Promise<void>(resolve => setImmediate(resolve))
            const deferred = (): number => warns.filter((line) => line.includes('reconciliation deferred')).length
            expect(deferred()).toBeGreaterThanOrEqual(1)
            // A paused coordinator does not hammer the broken store: the count holds while the pause holds.
            const settled = deferred()
            await f.coordinator.tick()
            await f.coordinator.tick()
            expect(deferred()).toBe(settled)
            // Past the pause it tries one more round, not a tight loop.
            f.advance(120_000)
            await f.coordinator.tick()
            expect(deferred()).toBe(settled + 1)
        } finally {
            warn.mockRestore()
        }
    })

    it('ages superseded history out and leaves the row a device still owes', () => {
        const f = fixture()
        f.coordinator.record([f.session], 'disconnect')
        f.advance(1)
        // A maintenance outage supersedes the first item outright.
        f.coordinator.record([f.session], 'upgrade')
        expect(f.item().reason).toBe('upgrade')
        const removed = f.store.pruneExpired(1_000 + 8 * 24 * 60 * 60_000)
        expect(removed).toBeGreaterThanOrEqual(1)
        expect(f.item()).toMatchObject({ sessionId: 's', reason: 'upgrade' })
    })

    it('names the process by its pid: another one answering the ping is not the one recorded', async () => {
        const f = fixture()
        f.session.metadata!.hostPid = 4242
        f.coordinator.heartbeat(f.machine, ['s'], true)
        f.coordinator.record([f.session], 'disconnect')
        // The process that answers now is a different number: a wrapper that was replaced, not resumed.
        f.session.metadata!.hostPid = 5151
        await f.coordinator.tick()
        expect(f.item()).toMatchObject({ status: 'uncertain', reason: 'identity_unverified' })
        expect(f.probes()).toBe(0)
    })

    it('does not claim the run the item was recorded of is recovered when another one runs now', async () => {
        const f = fixture()
        f.session.activeTurnStartedAt = 2_000
        f.coordinator.heartbeat(f.machine, ['s'], true)
        f.coordinator.record([f.session], 'disconnect')
        // The session is back, idle, same process — but the turn it was recording is gone.
        f.session.activeTurnStartedAt = 3_500
        await f.coordinator.tick()
        expect(f.item()).toMatchObject({ status: 'uncertain', reason: 'run_superseded' })
        expect(f.probes()).toBe(0)
        // The run the item was of still running: the ping verifies it, nothing more.
        f.session.activeTurnStartedAt = 2_000
        f.advance(31_000)
        f.coordinator.heartbeat(f.machine, ['s'], false)
        await f.coordinator.tick()
        expect(f.item().status).toBe('recovered')
    })
})


describe('read-only verification backoff', () => {
    it('ramps repeated superseded runs, caps at 15 minutes and keeps uncertainty across missing evidence', async () => {
        const f = fixture()
        try {
            f.session.activeTurnStartedAt = 100
            f.coordinator.heartbeat(f.machine, ['s'], false)
            f.coordinator.record([f.session], 'disconnect')
            f.session.activeTurnStartedAt = 200
            for (let attempt = 1; attempt <= 26; attempt++) {
                f.coordinator.heartbeat(f.machine, ['s'], false)
                await f.coordinator.tick()
                const row = f.item()
                expect(row).toMatchObject({ attempts: attempt, reason: 'run_superseded', status: 'uncertain' })
                const delay = row.nextCheckAt! - row.updatedAt
                if (attempt === 9) expect(delay).toBe(30_000)
                if (attempt === 10 || attempt === 14) {
                    const base = attempt === 10 ? 60_000 : 120_000
                    expect(delay).toBeGreaterThanOrEqual(base)
                    expect(delay).toBeLessThanOrEqual(base * 1.2)
                }
                if (attempt === 26) expect(delay).toBe(900_000)
                f.advance(delay - 1)
                await f.coordinator.tick()
                expect(f.item()).toEqual(row)
                f.advance(1)
            }
            await f.coordinator.tick()
            expect(f.item()).toMatchObject({ reason: 'inventory_required', status: 'uncertain' })
            expect(f.item().nextCheckAt! - f.item().updatedAt).toBe(30_000)
            expect(f.probes()).toBe(0)
        } finally { f.coordinator.stop(); f.store.close() }
    })

    it('adopts a persisted 0.2.2 schedule and coalesces repeated registrations until fresh evidence', async () => {
        const dir = mkdtempSync(join(import.meta.dir, '.recovery-test-'))
        const path = join(dir, 'legacy.db')
        const first = fixture(undefined, undefined, undefined, new RecoveryStore(path))
        first.coordinator.record([first.session], 'disconnect')
        const original = first.item()
        first.coordinator.stop()
        first.store.close()
        const db = new Database(path)
        db.run(`UPDATE recovery_item SET attempts=301, reason='identity_unverified', status='uncertain', nextCheckAt=31000`)
        db.close()
        const f = fixture(undefined, undefined, undefined, new RecoveryStore(path))
        try {
            f.advance(30_000)
            f.session.metadata!.hostPid = 99
            f.coordinator.heartbeat(f.machine, ['s'], true)
            await Bun.sleep(0)
            expect(f.item()).toMatchObject({ actionId: original.actionId, attempts: 302, status: 'uncertain', nextCheckAt: 931_000 })
            f.coordinator.checkpoint(f.session)
            expect(f.item().nextCheckAt).toBe(931_000)
            for (let i = 0; i < 10; i++) {
                f.coordinator.registered('ns', 'm')
                f.coordinator.heartbeat(f.machine, ['s'], true)
                await Bun.sleep(0)
            }
            expect(f.item()).toMatchObject({ attempts: 302, reason: 'identity_unverified', nextCheckAt: 61_000 })
            expect(f.probes()).toBe(0)
            delete f.session.metadata!.hostPid
            f.advance(30_000)
            f.coordinator.heartbeat(f.machine, ['s'], true)
            await Bun.sleep(0)
            expect(f.item()).toMatchObject({ status: 'recovered', nextCheckAt: null })
            expect(f.probes()).toBe(1)
        } finally { f.coordinator.stop(); f.store.close(); rmSync(dir, { recursive: true, force: true }) }
    })

    it('wakes a live-only busy check on matching idle but never revives a stopped row', async () => {
        const f = fixture()
        try {
            f.coordinator.heartbeat(f.machine, ['s'], false)
            f.coordinator.record([f.session], 'disconnect')
            f.session.thinking = true
            await f.coordinator.tick()
            f.session.thinking = false
            f.coordinator.checkpoint(f.session)
            expect(f.item()).toMatchObject({ status: 'uncertain', nextCheckAt: 1000 })
            f.coordinator.cancel('s', 'stopped')
            f.coordinator.heartbeat(f.machine, ['s'], true)
            await f.coordinator.tick()
            expect(f.item()).toMatchObject({ status: 'cancelled', reason: 'stopped', nextCheckAt: null })
            expect(f.probes()).toBe(0)
        } finally { f.coordinator.stop(); f.store.close() }
    })

    it('clips the final interval and never wakes terminal review', async () => {
        const f = fixture()
        try {
            f.coordinator.record([f.session], 'disconnect')
            f.advance(86_399_999)
            await f.coordinator.tick()
            expect(f.item().nextCheckAt).toBe(f.item().deadlineAt)
            f.advance(1)
            await f.coordinator.tick()
            f.coordinator.heartbeat(f.machine, ['s'], true)
            await f.coordinator.tick()
            expect(f.item()).toMatchObject({ status: 'attention', nextCheckAt: null, attempts: 2 })
            expect(f.probes()).toBe(0)
        } finally { f.coordinator.stop(); f.store.close() }
    })
})

describe('automatic recovery requires positive exit proof', () => {
    it('leaves the lease untouched while blocked, then keeps wrapper-only replies uncertain', async () => {
        let blocked = true
        let launches = 0
        const f = fixture(async () => true, async () => { launches++; return true }, () => blocked)
        const reserve = spyOn(f.store, 'reserveResume')
        try {
            f.session.metadata!.hostPid = 21
            f.coordinator.recordExit(f.session)
            f.session.active = false
            f.coordinator.heartbeat(f.machine, [], false)
            await Bun.sleep(5)
            expect(reserve).not.toHaveBeenCalled()
            expect(f.item().status).toBe('uncertain')
            blocked = false
            f.advance(5000)
            await f.coordinator.tick()
            expect(f.item().status).toBe('uncertain')
            f.session.active = true
            Object.assign(f.session.metadata!, { hostPid: 42, hostStartMarker: 'new' })
            for (let i = 0; i < 9; i++) {
                f.advance(31_000)
                f.coordinator.heartbeat(f.machine, ['s'], false)
                await f.coordinator.tick()
                expect(f.item().status).toBe('uncertain')
            }
            expect(f.probes()).toBeGreaterThan(0)
            expect(reserve).toHaveBeenCalledTimes(1)
            expect(launches).toBe(1)
        } finally { f.coordinator.stop(); f.store.close() }
    })

    it('discards native-ready evidence if ownership changes during the probe', async () => {
        const f = fixture(async () => {
            f.session.metadata!.hostStartMarker = 'third'
            return 'native_ready' as const
        }, async () => true)
        try {
            f.session.metadata!.hostPid = 21
            f.coordinator.recordExit(f.session)
            f.session.active = false
            f.coordinator.heartbeat(f.machine, [], false)
            await Bun.sleep(5)
            f.session.active = true
            Object.assign(f.session.metadata!, { hostPid: 42, hostStartMarker: 'second' })
            f.advance(5000)
            f.coordinator.heartbeat(f.machine, ['s'], false)
            await f.coordinator.tick()
            expect(f.probes()).toBe(1)
            expect(f.item().status).toBe('uncertain')
        } finally { f.coordinator.stop(); f.store.close() }
    })

    it('reserves one resume per generation and verifies the same native context before declaring recovery', async () => {
        let launches = 0
        const f = fixture(async () => 'native_ready' as const, async () => { launches++; return true })
        try {
            f.session.metadata!.hostPid = 21
            f.coordinator.recordExit(f.session)
            f.coordinator.recordExit(f.session)
            f.session.active = false
            f.coordinator.heartbeat(f.machine, [], false)
            await Bun.sleep(5)
            await f.coordinator.tick()
            expect(launches).toBe(1)
            expect(f.item().status).not.toBe('recovered')
            f.advance(5000)
            await f.coordinator.tick()
            expect(launches).toBe(1)
            f.session.active = true
            f.session.metadata!.hostPid = 42
            f.session.metadata!.hostStartMarker = 'new-generation'
            f.advance(20_000)
            f.coordinator.heartbeat(f.machine, ['s'], false)
            await f.coordinator.tick()
            expect(f.item().status).toBe('recovered')
            expect(launches).toBe(1)
        } finally { f.coordinator.stop(); f.store.close() }
    })
    for (const risk of ['manual stop', 'lost contact', 'in flight', 'access removed', 'native context changed']) {
        it(`does not respawn after ${risk}`, async () => {
            let launches = 0
            const f = fixture(async () => true, async () => { launches++; return true })
            try {
                f.session.metadata!.hostPid = 21
                if (risk === 'in flight') f.session.thinking = true
                if (risk === 'lost contact') f.coordinator.record([f.session], 'disconnect')
                else f.coordinator.recordExit(f.session)
                if (risk === 'manual stop') f.coordinator.cancel(f.session.id, 'stopped')
                if (risk === 'access removed') f.revoke()
                if (risk === 'native context changed') f.session.metadata!.dshSessionId = 'new'
                f.session.active = false
                f.coordinator.heartbeat(f.machine, [], false)
                await Bun.sleep(5)
                f.advance(5000)
                await f.coordinator.tick()
                expect(launches).toBe(0)
                expect(f.item().status).not.toBe('recovered')
            } finally { f.coordinator.stop(); f.store.close() }
        })
    }
})

it('promotes the last active heartbeat into a durable recovery plan without asserting online state', () => {
    const dir = mkdtempSync(join(import.meta.dir, '.recovery-test-'))
    const path = join(dir, 'fixture.db')
    const target = { namespace: 'n', machineId: 'm', sessionId: 's', identity: 'hash', originalRun: null, blocker: null, runnerStartedAt: 1 }
    try {
        const initial = new RecoveryStore(path)
        initial.checkpoint(target)
        initial.checkpoint({ ...target, sessionId: 'closed' })
        initial.forgetCheckpoint('n', 'closed')
        initial.close()
        const restarted = new RecoveryStore(path)
        try {
            restarted.restoreCheckpoints(100)
            const items = restarted.list('n')
            expect(items).toHaveLength(1)
            expect(items[0]).toMatchObject({ sessionId: 's', status: 'pending' })
            restarted.restoreCheckpoints(200)
            expect(restarted.list('n')).toEqual(items)
            expect(restarted.list('other')).toEqual([])
        } finally { restarted.close() }
    } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('retains manual intent during a transient SQLite write failure and persists it before checking recovery', async () => {
    const f = fixture()
    const stop = spyOn(f.store, 'stop').mockImplementation(() => { throw new Error('busy') })
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
        f.coordinator.record([f.session], 'disconnect')
        f.coordinator.cancel('s', 'stopped')
        expect(f.coordinator.stopFenced('ns', 's')).toBe(true)
        expect(f.coordinator.list('ns', 'm')).toBeNull()
        expect(f.coordinator.list('elsewhere', 'm')).toEqual([])
        stop.mockRestore()
        await f.coordinator.tick()
        expect(f.probes()).toBe(0)
        expect(f.store.stopVersion('ns', 's')).toBeGreaterThan(0)
        expect(f.item()).toMatchObject({ status: 'cancelled', reason: 'stopped' })
    } finally { stop.mockRestore(); warn.mockRestore(); f.coordinator.stop(); f.store.close() }
})

it('restores a manual stop after Core exits under a real competing SQLite writer', () => {
    const dir = mkdtempSync(join(import.meta.dir, '.recovery-test-'))
    const path = join(dir, 'fixture.db')
    const target = { namespace: 'n', machineId: 'm', sessionId: 's', identity: 'hash', originalRun: null, blocker: null, runnerStartedAt: 1 }
    try {
        const initial = new RecoveryStore(path)
        initial.checkpoint(target)
        initial.record([target], 'disconnect', 1)
        const lock = new Database(path)
        lock.exec('BEGIN IMMEDIATE')
        try {
            expect(() => initial.stop(target, 'stopped', 2)).toThrow()
            initial.close()
        } finally { lock.exec('ROLLBACK'); lock.close() }
        const after = new RecoveryStore(path)
        try {
            after.restoreCheckpoints(3)
            expect(after.list('n')[0]).toMatchObject({ status: 'cancelled', reason: 'stopped' })
            expect(after.due(10_000)).toHaveLength(0)
            after.reopen('n', 's', after.stopVersion('n','s')!)
            after.restoreCheckpoints(4)
            expect(after.stopVersion('n', 's')).toBeUndefined()
        } finally { after.close() }
    } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('fails closed before a planned restart or upgrade if the recovery list cannot be saved', () => {
    const f = fixture()
    f.store.close()
    expect(() => f.coordinator.record([f.session], 'runner_restart')).toThrow()
    expect(() => f.coordinator.record([f.session], 'upgrade', 'v0.2.0')).toThrow()
    f.coordinator.stop()
})

it('accepts the installed version for a v-prefixed release but requires a new runner generation', async () => {
    const f = fixture()
    try {
        f.machine.metadata = { host: 'fixture', platform: 'darwin', happyCliVersion: '0.2.0' }
        f.coordinator.record([f.session], 'upgrade', 'v0.2.0')
        f.coordinator.heartbeat(f.machine, ['s'], true)
        await f.coordinator.tick()
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(f.item().status).not.toBe('recovered')
        f.machine.runnerState!.startedAt = 20
        f.advance(5000)
        f.coordinator.heartbeat(f.machine, ['s'], true)
        await f.coordinator.tick()
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(f.item().status).toBe('recovered')
    } finally { f.coordinator.stop(); f.store.close() }
})

it('an up-to-date reply still requires a live probe but never waits for a fictitious handoff', async () => {
    const f = fixture()
    try {
        const plans = f.coordinator.record([f.session], 'upgrade')
        expect(plans).toHaveLength(1)
        f.coordinator.noteUpgradeReply(plans, true)
        expect(f.item().status).toBe('pending')
        f.coordinator.heartbeat(f.machine, ['s'], true)
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(f.probes()).toBe(1)
        expect(f.item().status).toBe('recovered')
    } finally { f.coordinator.stop(); f.store.close() }
})

it('a late upgrade reply cannot release the next restart or a newer stop', () => {
    const f = fixture()
    try {
        const first = f.coordinator.record([f.session], 'upgrade')
        const current = f.coordinator.record([f.session], 'upgrade')
        f.coordinator.noteUpgradeReply(first, true)
        expect(f.item().reason).toBe('upgrade')
        f.coordinator.noteUpgradeReply(current, false, 'v0.2.1')
        expect(f.store.due(1000)[0]?.targetBuild).toBe('0.2.1')
        f.coordinator.cancel('s', 'stopped')
        f.coordinator.noteUpgradeReply(current, true)
        expect(f.item()).toMatchObject({status: 'cancelled', reason: 'stopped'})
    } finally { f.coordinator.stop(); f.store.close() }
})

it('a later idle heartbeat in the same generation can re-enable only a read probe for a transient busy flag', async () => {
    const f = fixture()
    try {
        f.coordinator.checkpoint(f.session)
        f.session.thinking = true
        f.coordinator.record([f.session], 'reconnect')
        f.session.thinking = false
        f.advance(1000)
        f.coordinator.heartbeat(f.machine, ['s'], true)
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(f.probes()).toBe(0)
        f.coordinator.checkpoint(f.session)
        expect(f.item().status).toBe('pending')
        await f.coordinator.tick()
        expect(f.probes()).toBe(1)
        expect(f.item().status).toBe('recovered')
    } finally { f.coordinator.stop(); f.store.close() }
})

it('an idle checkpoint never clears an interrupted turn with a recorded start', async () => {
    const f = fixture()
    try {
        f.session.thinking = true
        f.session.activeTurnStartedAt = 1000
        f.coordinator.record([f.session], 'disconnect')
        f.session.thinking = false
        f.session.activeTurnStartedAt = null
        f.advance(2000)
        f.coordinator.checkpoint(f.session)
        f.coordinator.heartbeat(f.machine, ['s'], true)
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(f.probes()).toBe(0)
        expect(f.item().status).toBe('uncertain')
    } finally { f.coordinator.stop(); f.store.close() }
})
