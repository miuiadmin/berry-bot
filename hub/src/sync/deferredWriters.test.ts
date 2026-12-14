import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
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

async function until(what: () => boolean, ms = 9_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!what()) {
        if (Date.now() > deadline) throw new Error('not in time')
        await Bun.sleep(10)
    }
}

interface Starts { startWhenWritable: (name: string, work: () => Promise<void>, triesLeft?: number) => Promise<void> }

describe('what the hub writes without being an event — started and not waited for, or put off — while another process holds the database', () => {
    let home: string | null = null
    let previousHome: string | undefined

    beforeEach(async () => {
        previousHome = process.env.BERRY_HOME
        home = mkdtempSync(join(tmpdir(), 'berry-deferred-writers-home-'))
        process.env.BERRY_HOME = home
        _resetConfigurationForTests()
        await createConfiguration()
    })
    afterEach(() => {
        _resetConfigurationForTests()
        if (previousHome === undefined) delete process.env.BERRY_HOME
        else process.env.BERRY_HOME = previousHome
    })

    /** The real engine on a database that is a file, and a second connection to hold it. */
    function hub() {
        const dir = mkdtempSync(join(tmpdir(), 'berry-deferred-writers-'))
        const path = join(dir, 'hub.db')
        const store = new Store(path)
        const other = new Database(path, { create: true, readwrite: true, strict: true })
        const engine = new SyncEngine(store, {
            of: () => ({ to: () => ({ emit: () => undefined }), adapter: { rooms: { get: () => undefined } } }),
        } as never, new RpcRegistry(), { broadcast: () => undefined } as never)
        const sockets = createSocketServer({
            store,
            jwtSecret: new Uint8Array(32),
            onMachineAlive: (payload) => { engine.handleMachineAlive(payload) },
        })
        return {
            store, other, engine, sockets,
            startWhenWritable: (engine as unknown as Starts).startWhenWritable,
            /** The hub's own five-second look at what is idle, run now. */
            tick: () => { (engine as unknown as { expireInactive: () => void }).expireInactive() },
            close: () => {
                sockets.io.close()
                engine.stop()
                store.close()
                try { other.exec('ROLLBACK') } catch { /* not in one */ }
                other.close()
                rmSync(dir, { recursive: true, force: true })
            },
        }
    }

    it('the job wakes\' requeue, due while the database is held: the hub is not held with it, and it is not lost — the gate keeps it until the database is the hub\'s again', async () => {
        const h = hub()
        const cli = socketAsTheHubSeesIt('sock-cli')
        const listed = spyOn(h.store.sessionJobs, 'listPendingTerminalWakes')
        try {
            h.engine.getOrCreateMachine('m-1', { host: 'h', platform: 'linux', happyCliVersion: 't' }, null, 'default')
            const onConnection = (h.sockets.io.of('/cli') as unknown as { listeners(event: string): unknown[] }).listeners('connection')[0] as (socket: unknown) => void
            onConnection(cli)
            // The machine comes online: a quarter of a second on, the hub asks for its undelivered wakes again.
            cli.emit('machine-alive', { machineId: 'm-1', time: Date.now() })
            expect(listed).not.toHaveBeenCalled()
            // Another process takes the database before that quarter of a second is up.
            h.other.exec('BEGIN IMMEDIATE')
            let sentinelAt = 0
            const takenAt = Date.now()
            setTimeout(() => { sentinelAt = Date.now() }, 300)
            // The requeue would have waited on the lock for the hub's five seconds; kept by the gate, it costs nothing.
            await until(() => h.store.writeGate.waiting > 0 && sentinelAt !== 0)
            expect(sentinelAt - takenAt).toBeLessThan(2_000)
            expect(listed).not.toHaveBeenCalled()
            expect(h.store.writeGate.stats()).toMatchObject({ escapes: 0, redone: 0, dropped: 0 })

            // The database is the hub's again: the requeue is done then — and once.
            h.other.exec('COMMIT')
            await until(() => listed.mock.calls.length > 0)
            expect(listed).toHaveBeenCalledTimes(1)
            await until(() => h.store.writeGate.waiting === 0)
            expect(h.store.writeGate.stats()).toMatchObject({ escapes: 0, redone: 0, dropped: 0 })
        } finally {
            h.close()
        }
    }, 30_000)

    it('a lock met in the middle of the requeue — the gate had found the database writable — has it all done again', async () => {
        const h = hub()
        const listed = spyOn(h.store.sessionJobs, 'listPendingTerminalWakes')
        const cleared = spyOn(h.store.sessionJobs, 'clearAbandonedProvisionalWakeClaims')
        try {
            // Said by its first write, once; nothing really holds the database.
            cleared.mockImplementationOnce(() => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }) })
            await until(() => listed.mock.calls.length === 1)
            // From the start: the claims cleared, the wakes asked for — once, and not half.
            expect(cleared.mock.calls.length).toBe(2)
            await until(() => h.store.writeGate.waiting === 0 && h.store.writeGate.current === 'open')
            expect(h.store.writeGate.stats()).toMatchObject({ redone: 1, escapes: 0, dropped: 0 })
        } finally {
            h.close()
        }
    }, 30_000)

    it('the OpenCode clears to reconcile, met by a lock in their first write: not an error nobody catches — kept, and reconciled once the database can be written', async () => {
        const h = hub()
        try {
            // A session whose clear was confirmed and not yet finished, as the hub keeps one (see opencodeClear.test.ts).
            const session = h.engine.getOrCreateSession('to-clear', { path: '/tmp/to-clear', host: 'localhost' }, null, 'default')
            const stored = h.store.sessions.getSessionByNamespace(session.id, 'default')!
            h.store.sessions.updateSessionMetadata(session.id, {
                ...(stored.metadata as Record<string, unknown>),
                opencodeClearOperation: { replacementSessionId: 'replacement-1', state: 'cleanup-confirmed', updatedAt: Date.now() },
            }, stored.metadataVersion, 'default')
            ;(h.engine as unknown as { sessionCache: { refreshSession(id: string): unknown } }).sessionCache.refreshSession(session.id)
            const update = spyOn(h.store.sessions, 'updateSessionMetadata')
            update.mockImplementationOnce(() => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }) })
            h.tick()
            // The first write failed on the lock; started again by the gate, the session is archived as a clear.
            await until(() => h.engine.getSession(session.id)?.metadata?.lifecycleState === 'archived')
            expect(h.engine.getSession(session.id)?.metadata?.archiveReason).toBe('Cleared by /clear')
            expect(update.mock.calls.length).toBe(2)
            await until(() => h.store.writeGate.waiting === 0)
            expect(h.store.writeGate.stats()).toMatchObject({ escapes: 0, redone: 0, dropped: 0 })
        } finally {
            h.close()
        }
    }, 30_000)

    it('what is started and not waited for, and fails only on the lock, is started again by the gate once the database can be written', async () => {
        const h = hub()
        try {
            let starts = 0
            const write = async (): Promise<void> => {
                starts += 1
                h.store.machines.getOrCreateMachine(`m-deferred-${starts}`, {}, {}, 'default')
            }
            h.other.exec('BEGIN IMMEDIATE')
            // The gate is asked first, so that it knows: an ungated write that meets a lock the gate has not seen yet waits
            // on it for the hub's five seconds, as any write did before the gate.
            expect(h.store.writeGate.canWrite()).toBe(false)
            await until(() => h.store.writeGate.isPaused())
            h.startWhenWritable('test:deferred', write)
            // Started at once, as before; it fails on the lock — and nobody has to catch that for the hub to go on.
            await Bun.sleep(60)
            expect(starts).toBe(1)
            expect(h.store.writeGate.stats()).toMatchObject({ escapes: 0, redone: 0 })
            // (With it in the gate's keeping: the job wakes' requeue, due a moment after the hub started.)
            expect(h.store.writeGate.waiting).toBeGreaterThanOrEqual(1)

            h.other.exec('COMMIT')
            await until(() => starts === 2 && h.store.writeGate.waiting === 0)
            expect(h.store.machines.getMachinesByNamespace('default').map((machine) => machine.id)).toEqual(['m-deferred-2'])
            expect(h.store.writeGate.stats()).toMatchObject({ escapes: 0, redone: 0, dropped: 0 })
        } finally {
            h.close()
        }
    }, 30_000)

    it('what fails for any other reason is left as it was: not kept, an error nobody catches — which ends the hub as it always did', async () => {
        const h = hub()
        try {
            // The hub does not look at what comes back; here it is looked at, so that the run does not end with it.
            const failure = await h.startWhenWritable('test:bug', async () => { throw new TypeError('a bug') }).catch((error: unknown) => error)
            expect(failure).toBeInstanceOf(TypeError)
            expect(h.store.writeGate.stats()).toMatchObject({ escapes: 0, waiting: 0 })
        } finally {
            h.close()
        }
    }, 30_000)

    it('started again while it goes on failing on the lock, and no more than five times: with nothing left to try, the failure is given back, not gone round with', async () => {
        const h = hub()
        try {
            let starts = 0
            // Nothing really holds the database here; the work only says so — four times — before it goes through.
            const first = await h.startWhenWritable('test:kept', async () => {
                starts += 1
                if (starts <= 4) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
            }).catch((error: unknown) => error)
            for (let turn = 0; turn < 100; turn += 1) await Promise.resolve()
            expect(starts).toBe(5)
            expect(first).toBeUndefined()
            expect(h.store.writeGate.stats()).toMatchObject({ waiting: 0, escapes: 0 })
            // With nothing left to try, it is not kept: the failure is given back, as any is that is not about a lock.
            let again = 0
            const failure = await h.startWhenWritable('test:spent', async () => {
                again += 1
                throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
            }, 0).catch((error: unknown) => error)
            expect(again).toBe(1)
            expect(String((failure as { code?: unknown }).code)).toBe('SQLITE_BUSY')
            expect(h.store.writeGate.stats()).toMatchObject({ waiting: 0, escapes: 0 })
        } finally {
            h.close()
        }
    }, 30_000)
})
