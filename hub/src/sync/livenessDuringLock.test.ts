import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _resetConfigurationForTests, createConfiguration } from '../configuration'
import { RpcRegistry } from '../socket/rpcRegistry'
import { createSocketServer } from '../socket/server'
import { Store } from '../store'
import { SyncEngine } from './syncEngine'

/** A socket as the hub's connection handlers meet it (see socket/writeGate.test.ts). */
function socketAsTheHubSeesIt(id: string) {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const socket = {
        id,
        data: { namespace: 'default' },
        handshake: { auth: {} },
        on(event: string, ...handlers: Array<(...args: unknown[]) => void>) {
            for (const handler of handlers) (listeners.get(event) ?? listeners.set(event, []).get(event)!).push(handler)
            return socket
        },
        emit(event: string, ...args: unknown[]) {
            for (const handler of listeners.get(event) ?? []) handler.apply(socket, args)
        },
    }
    return socket
}

type Told = { type: string; sessionId?: string; machineId?: string; data?: Record<string, unknown> }

/**
 * A hub as it runs — the real engine on a database that is a file, the real socket server's connection handlers —
 * with the clock in the test's hand, and what it tells its web clients kept. The caller says when the one CLI
 * heartbeats and when another process takes the database.
 */
function hub() {
    const dir = mkdtempSync(join(tmpdir(), 'berry-liveness-lock-'))
    const path = join(dir, 'hub.db')
    const store = new Store(path)
    const other = new Database(path, { create: true, readwrite: true, strict: true })
    const told: Told[] = []
    let recording = false
    const engine = new SyncEngine(store, {
        of: () => ({ to: () => ({ emit: () => undefined }), adapter: { rooms: { get: () => undefined } } }),
    } as never, new RpcRegistry(), // Kept as it was told — a copy, not the hub's own live machine or session, which goes on changing.
    { broadcast: (event: Told) => { if (recording) told.push({ ...event, ...(event.data ? { data: { ...event.data } } : {}) }) } } as never)
    engine.getOrCreateMachine('m-1', { host: 'h', platform: 'linux', happyCliVersion: 't' }, null, 'default')
    const session = engine.getOrCreateSession('alive-lock', { path: '/tmp/alive-lock', host: 'localhost' }, null, 'default')
    recording = true
    const { io } = createSocketServer({
        store,
        jwtSecret: new Uint8Array(32),
        onSessionAlive: (payload) => { engine.handleSessionAlive(payload) },
        onMachineAlive: (payload) => { engine.handleMachineAlive(payload) },
    })
    const cli = socketAsTheHubSeesIt('sock-cli')
    const onConnection = (io.of('/cli') as unknown as { listeners(event: string): unknown[] }).listeners('connection')[0] as (socket: unknown) => void
    onConnection(cli)
    const heartbeat = (): void => {
        cli.emit('session-alive', { sid: session.id, time: Date.now() })
        cli.emit('machine-alive', { machineId: 'm-1', time: Date.now() })
    }
    const state = () => ({
        session: engine.getSession(session.id)?.active === true,
        machine: engine.getMachine('m-1')?.active === true,
        waiting: store.writeGate.waiting,
        gate: store.writeGate.current,
    })
    /** Whether the web clients were told one of the two is gone, since the last asking — and how many times. */
    const toldGoneSince = (): { session: number; machine: number } => {
        const gone = { session: 0, machine: 0 }
        for (const event of told.splice(0)) {
            if (event.data?.active !== false) continue
            if (event.sessionId === session.id) gone.session += 1
            if (event.machineId === 'm-1') gone.machine += 1
        }
        return gone
    }
    return {
        store, other, session, heartbeat, state, toldGoneSince,
        /** The hub's own five-second look at what is idle, run now. */
        tick: () => { (engine as unknown as { expireInactive: () => void }).expireInactive() },
        take: () => { other.exec('BEGIN IMMEDIATE') },
        letGo: () => { other.exec('COMMIT') },
        close: () => {
            io.close()
            engine.stop()
            store.close()
            try { other.exec('ROLLBACK') } catch { /* not in one */ }
            other.close()
            rmSync(dir, { recursive: true, force: true })
        },
    }
}

describe('a session and a machine that go on saying they are alive while another process holds the database', () => {
    beforeEach(async () => {
        jest.useFakeTimers()
        _resetConfigurationForTests()
        await createConfiguration()
    })
    afterEach(() => {
        jest.useRealTimers()
        _resetConfigurationForTests()
    })

    it('through a minute of it: never let go of as gone, and the heartbeats that waited are handled once it ends', () => {
        const h = hub()
        try {
            h.heartbeat()
            jest.advanceTimersByTime(0)
            expect(h.state()).toMatchObject({ session: true, machine: true, waiting: 0, gate: 'open' })
            expect(JSON.stringify(h.toldGoneSince())).toBe('{"session":0,"machine":0}')
            // The gate's last answer is good for a few milliseconds; let it expire, so that the lock is seen at the next asking.
            jest.advanceTimersByTime(10)

            // Another process holds the database for a minute; the CLI keeps its heartbeats up the whole time, and the hub's
            // five-second look at what is idle keeps running.
            h.take()
            const throughTheLock: Array<ReturnType<typeof h.state>> = []
            for (let beat = 0; beat < 12; beat += 1) {
                jest.advanceTimersByTime(5_000)
                h.heartbeat()
                throughTheLock.push(h.state())
            }
            // A heartbeat writes, so it waits for the database — twenty-four of them by the end — and nothing that goes on
            // saying it is there is let go of as gone while they wait.
            expect(throughTheLock.map((state) => `${state.session} ${state.machine}`)).toEqual(Array.from({ length: 12 }, () => 'true true'))
            // (A writer of the hub's own that is started and not waited for — the job wakes' requeue, a moment after the
            // machine comes online — is kept by the gate as well: so at least the heartbeats.)
            for (const [beat, state] of throughTheLock.entries()) expect(state.waiting).toBeGreaterThanOrEqual(2 * (beat + 1))
            expect(JSON.stringify(h.toldGoneSince())).toBe('{"session":0,"machine":0}')

            // The database is the hub's again (the gate asks no oftener than every five seconds): what waited is handled,
            // and nothing was dropped or done again.
            h.letGo()
            jest.advanceTimersByTime(6_000)
            expect(h.state()).toMatchObject({ session: true, machine: true, waiting: 0, gate: 'open' })
            expect(JSON.stringify(h.toldGoneSince())).toBe('{"session":0,"machine":0}')
            expect(h.store.writeGate.stats()).toMatchObject({ redone: 0, dropped: 0 })

            // And the look at what is idle is not asleep: a session that says nothing from here is let go of as gone, once.
            jest.advanceTimersByTime(70_000)
            expect(h.state()).toMatchObject({ session: false, machine: false, waiting: 0 })
            expect(JSON.stringify(h.toldGoneSince())).toBe('{"session":1,"machine":1}')
        } finally {
            h.close()
        }
    }, 30_000)

    it('the database lets go while the heartbeats are still waiting: the look at what is idle waits for them', () => {
        const h = hub()
        try {
            h.heartbeat()
            jest.advanceTimersByTime(0)
            jest.advanceTimersByTime(10)
            h.take()
            for (let beat = 0; beat < 12; beat += 1) {
                jest.advanceTimersByTime(5_000)
                h.heartbeat()
            }
            expect(h.state()).toMatchObject({ session: true, machine: true })
            expect(h.state().waiting).toBeGreaterThanOrEqual(24)
            // The lock ends, and the look runs before the gate has let the heartbeats through: by what was handled
            // last, the two have been silent for a minute. They are not let go of.
            h.letGo()
            h.tick()
            expect(h.state()).toMatchObject({ session: true, machine: true })
            expect(h.state().waiting).toBeGreaterThanOrEqual(24)
            expect(JSON.stringify(h.toldGoneSince())).toBe('{"session":0,"machine":0}')
            // Then what waited is handled — and only now may anything be let go of for being silent.
            jest.advanceTimersByTime(6_000)
            expect(h.state()).toMatchObject({ session: true, machine: true, waiting: 0 })
            jest.advanceTimersByTime(70_000)
            expect(h.state()).toMatchObject({ session: false, machine: false })
            expect(JSON.stringify(h.toldGoneSince())).toBe('{"session":1,"machine":1}')
        } finally {
            h.close()
        }
    }, 30_000)

    it('with no lock at all, the heartbeats are handled as they come and nothing waits', () => {
        const h = hub()
        try {
            for (let beat = 0; beat < 12; beat += 1) {
                jest.advanceTimersByTime(5_000)
                h.heartbeat()
                jest.advanceTimersByTime(0)
            }
            expect(h.state()).toMatchObject({ session: true, machine: true, waiting: 0, gate: 'open' })
            expect(JSON.stringify(h.toldGoneSince())).toBe('{"session":0,"machine":0}')
        } finally {
            h.close()
        }
    }, 30_000)

    it('a session and a machine that say nothing while the database is held are not let go of during it, and are once it ends', () => {
        const h = hub()
        try {
            h.heartbeat()
            jest.advanceTimersByTime(0)
            // The hub has nothing of its own waiting on the database now: the look at what is idle will be the first to
            // find the lock, and must ask before it writes.
            jest.advanceTimersByTime(300)
            expect(h.store.writeGate.current).toBe('open')
            expect(h.store.writeGate.waiting).toBe(0)
            h.take()
            // Past the idle times of both (forty-five seconds and sixty), with not one heartbeat: the look at what is idle
            // stands back — it asked first, and did not write on a lock it had not seen — because a heartbeat that came
            // would be waiting too, indistinguishable from none.
            jest.advanceTimersByTime(80_000)
            expect(h.state()).toMatchObject({ session: true, machine: true })
            h.letGo()
            jest.advanceTimersByTime(10_000)
            expect(h.state()).toMatchObject({ session: false, machine: false, waiting: 0, gate: 'open' })
        } finally {
            h.close()
        }
    }, 30_000)
})
