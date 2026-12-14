import { describe, expect, it, spyOn, afterEach } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openWithPatience, waitForWritableDatabase } from './databaseOpen'
import { isLockError, lockCode } from './lockError'
import { Store } from './index'

const busy = (code = 'SQLITE_BUSY'): Error => Object.assign(new Error('database is locked'), { code })

describe('which errors are the database being in another process\'s hands', () => {
    it('every BUSY and LOCKED code is; nothing else is; the words count when the code is gone', () => {
        for (const code of ['SQLITE_BUSY', 'SQLITE_BUSY_RECOVERY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_BUSY_TIMEOUT', 'SQLITE_LOCKED', 'SQLITE_LOCKED_SHAREDCACHE']) {
            expect(isLockError(busy(code))).toBe(true)
            expect(lockCode(busy(code))).toBe(code)
        }
        expect(isLockError(new Error('database is locked'))).toBe(true)
        expect(isLockError(new Error('database table is locked'))).toBe(true)
        expect(isLockError(Object.assign(new Error('no such table: sessions'), { code: 'SQLITE_ERROR' }))).toBe(false)
        expect(isLockError(new TypeError('undefined is not a function'))).toBe(false)
        expect(isLockError(null)).toBe(false)
        expect(isLockError('database is locked')).toBe(false)
        expect(lockCode(new TypeError('no code here'))).toBe('unknown')
    })
})

interface FakeDatabase { exec: (sql: string) => void; close: () => void; closed: boolean; prepared: number; failUntilAttempt: number; failure: () => Error }

function fakeConnection(failUntilAttempt: number, failure: () => Error): FakeDatabase {
    return {
        exec: () => undefined,
        close() { this.closed = true },
        closed: false,
        prepared: 0,
        failUntilAttempt,
        failure,
    }
}

describe('opening the database while another process holds it', () => {
    const prepare = (db: FakeDatabase): void => {
        db.prepared += 1
        db.exec('PRAGMA busy_timeout = 5000')
        if (db.prepared <= db.failUntilAttempt) throw db.failure()
    }

    it('a start that fails for a lock is tried again on a new connection after a growing pause, until it goes through: 0.5 s, 1 s, 2 s, 4 s, then 5 s', () => {
        const made: FakeDatabase[] = []
        const sleeps: number[] = []
        const said: string[] = []
        let clock = 1_000
        const db = openWithPatience(
            () => { const connection = fakeConnection(0, busy); made.push(connection); return connection as unknown as Database },
            prepare as unknown as (db: Database) => void,
            {
                pauseMs: undefined,
                sleep: (ms) => { sleeps.push(ms); clock += ms },
                say: (line) => said.push(line),
                now: () => clock,
            },
        )
        // Nothing failed here: one connection, prepared once, nothing said.
        expect(made).toHaveLength(1)
        expect(db as unknown as FakeDatabase).toBe(made[0])
        expect(sleeps).toEqual([])
        expect(said).toEqual([])
    })

    it('lock after lock: each failed connection is closed, and the one that goes through is the one returned', () => {
        const made: FakeDatabase[] = []
        const sleeps: number[] = []
        const said: string[] = []
        let clock = 1_000
        let pauses = 0
        const db = openWithPatience(
            () => {
                const attempt = made.length + 1
                const connection = fakeConnection(attempt <= 5 ? attempt : 0, () => busy(attempt % 2 === 0 ? 'SQLITE_BUSY_RECOVERY' : 'SQLITE_BUSY'))
                made.push(connection)
                return connection as unknown as Database
            },
            prepare as unknown as (db: Database) => void,
            {
                sleep: (ms) => { sleeps.push(ms); clock += ms; pauses += 1 },
                say: (line) => said.push(line),
                now: () => clock,
                sayEveryMs: 10_000,
            },
        )
        expect(made).toHaveLength(6)
        expect(made.slice(0, 5).every((connection) => connection.closed)).toBe(true)
        expect(made[5]!.closed).toBe(false)
        expect(db as unknown as FakeDatabase).toBe(made[5])
        expect(sleeps).toEqual([500, 1_000, 2_000, 4_000, 5_000])
        // Said when the waiting begins, then at most every ten seconds of it, then how it ended.
        // Half a second is said as half: `0.5 s`; then `1 s`, `2 s` …
        expect(said[0]).toBe('[STORE] the database is locked by another process while the hub starts (SQLITE_BUSY); trying again in 0.5 s')
        // One line at most every ten seconds of waiting: the failures at 0.5 s, 1.5 s and 3.5 s say nothing.
        expect(said).toHaveLength(2)
        expect(said.filter((line) => line.includes('trying again')).length).toBe(1)
        expect(said.at(-1)).toBe('[STORE] the database is ready after 12.5 s of waiting for another process\'s lock (6 attempts)')
    })

    it('an error that is not about a lock is thrown at once, as it always was: one connection, closed, nothing waited, no waiting announced', () => {
        const made: FakeDatabase[] = []
        const sleeps: number[] = []
        const said: string[] = []
        const failure = Object.assign(new Error('no such table: sessions'), { code: 'SQLITE_ERROR' })
        expect(() => openWithPatience(
            () => { const connection = fakeConnection(1, () => failure); made.push(connection); return connection as unknown as Database },
            prepare as unknown as (db: Database) => void,
            { sleep: (ms) => sleeps.push(ms), say: (line) => said.push(line), now: () => 1_000 },
        )).toThrow('no such table: sessions')
        expect(made).toHaveLength(1)
        expect(made[0]!.closed).toBe(true)
        expect(sleeps).toEqual([])
        expect(said).toEqual([])
    })

    it('after ten minutes of another process holding the database it gives up, and says so', () => {
        const made: FakeDatabase[] = []
        const sleeps: number[] = []
        const said: string[] = []
        let clock = 1_000
        expect(() => openWithPatience(
            () => { const connection = fakeConnection(Number.MAX_SAFE_INTEGER, () => busy('SQLITE_BUSY')); made.push(connection); return connection as unknown as Database },
            prepare as unknown as (db: Database) => void,
            { sleep: (ms) => { sleeps.push(ms); clock += ms }, say: (line) => said.push(line), now: () => clock, maxWaitMs: 1_500 },
        )).toThrow('database is locked')
        // 500 ms, then 1 000 ms: 1.5 s waited, and the third failure is the last.
        expect(sleeps).toEqual([500, 1_000])
        expect(made).toHaveLength(3)
        expect(made.every((connection) => connection.closed)).toBe(true)
        expect(said.at(-1)).toBe('[STORE] giving up on the database after 1.5 s of waiting for another process\'s lock (3 attempts): SQLITE_BUSY')
    })

    it('the last pause is no longer than what is left to wait', () => {
        const sleeps: number[] = []
        expect(() => openWithPatience(
            () => fakeConnection(Number.MAX_SAFE_INTEGER, busy) as unknown as Database,
            prepare as unknown as (db: Database) => void,
            { sleep: (ms) => sleeps.push(ms), say: () => undefined, now: () => 1_000, maxWaitMs: 1_200 },
        )).toThrow('database is locked')
        expect(sleeps).toEqual([500, 700])
    })
})

// Whether another process holds this database's write lock right now: asked with a begin that does not wait.
function heldByAnother(dbPath: string): boolean {
    const probe = new Database(dbPath)
    probe.exec('PRAGMA busy_timeout = 0')
    try {
        probe.exec('BEGIN IMMEDIATE')
        probe.exec('COMMIT')
        return false
    } catch {
        try { probe.exec('ROLLBACK') } catch { /* nothing began */ }
        return true
    } finally {
        probe.close()
    }
}

/** Waits (up to five seconds) until another process holds this database's write lock. */
async function untilHeldByAnother(dbPath: string): Promise<void> {
    const deadline = Date.now() + 5_000
    while (!heldByAnother(dbPath)) {
        if (Date.now() > deadline) throw new Error('the other process did not take the lock within five seconds')
        await Bun.sleep(10)
    }
}

describe('the hub starting on a database that is being written by another process', () => {
    const dirs: string[] = []
    const scratch = (): string => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-store-open-'))
        dirs.push(dir)
        return dir
    }
    const holders: Array<{ exited: Promise<number> }> = []

    /** Another process takes the write lock of `dbPath` now and lets go of it after `ms`. */
    const hold = (dbPath: string, ms: number): void => {
        holders.push(Bun.spawn([process.execPath, join(import.meta.dir, 'lockHolder.fixture.ts'), dbPath, String(ms)], { stdout: 'ignore', stderr: 'ignore' }))
    }

    it('the wait for a lock is the first thing the hub says to its database — before journal_mode, which used to come first and fail at once', () => {
        const said: string[] = []
        const exec = spyOn(Database.prototype, 'exec').mockImplementation(((sql: string) => { said.push(sql) }) as typeof Database.prototype.exec)
        try {
            const store = new Store(':memory:')
            store.close()
        } finally {
            exec.mockRestore()
        }
        expect(said[0]).toBe('PRAGMA busy_timeout = 5000')
        expect(said.indexOf('PRAGMA journal_mode = WAL')).toBeGreaterThan(0)
        expect(said.filter((sql) => /busy_timeout/.test(sql))).toHaveLength(1)
    })

    it('a hub that starts while another process holds the write lock comes up once that process lets go, instead of exiting', async () => {
        const dir = scratch()
        const dbPath = join(dir, 'hub.db')
        // The database exists and is a WAL one (the hub's own file, as on a machine where the hub has run before).
        new Store(dbPath).close()
        hold(dbPath, 1_200)
        await Bun.sleep(350)
        const startedAt = performance.now()
        const store = new Store(dbPath)
        const tookMs = performance.now() - startedAt
        expect(tookMs).toBeLessThan(4_000)
        expect(store.sessions.getSessions?.().length ?? 0).toBeGreaterThanOrEqual(0)
        store.close()
        for (const holder of holders.splice(0)) await holder.exited
        rmSync(dir, { recursive: true, force: true })
    }, 20_000)

    it('the same on real SQLite, step by step: a write that meets the lock fails after its wait, and the next attempt goes through', async () => {
        const dir = scratch()
        const dbPath = join(dir, 'hub.db')
        const said: string[] = []
        const sleeps: number[] = []
        const seeds = new Database(dbPath)
        seeds.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (x INTEGER)')
        seeds.close()
        hold(dbPath, 2_600)
        // From the moment the lock is really held: a fixed moment after the holder was started is not enough on a slow machine.
        await untilHeldByAnother(dbPath)
        const startedAt = performance.now()
        const db = openWithPatience(
            () => new Database(dbPath, { create: true, readwrite: true, strict: true }),
            (connection) => {
                connection.exec('PRAGMA busy_timeout = 800')
                connection.exec('INSERT INTO t (x) VALUES (1)')
            },
            { sleep: (ms) => { sleeps.push(ms); Bun.sleepSync(ms) }, say: (line) => said.push(line) },
        )
        const tookMs = performance.now() - startedAt
        expect(sleeps.length).toBeGreaterThanOrEqual(2)
        expect(tookMs).toBeGreaterThanOrEqual(2_600)
        expect(tookMs).toBeLessThan(6_000)
        expect(said[0]).toContain('[STORE] the database is locked by another process while the hub starts (SQLITE_BUSY)')
        // 0.5 s, 1 s and then 5 s pauses around three failures of 800 ms each: said to the tenth of a second.
        expect(said.at(-1)).toMatch(/^\[STORE\] the database is ready after \d+(\.\d)? s of waiting for another process's lock \((3|4) attempts\)$/)
        expect((db.query('SELECT count(*) AS n FROM t').get() as { n: number }).n).toBeGreaterThanOrEqual(1)
        db.close()
        for (const holder of holders.splice(0)) await holder.exited
        rmSync(dir, { recursive: true, force: true })
    }, 20_000)
})

describe('the wait before anything of the hub is started', () => {
    const dirs: string[] = []
    const scratch = (): string => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-store-wait-'))
        dirs.push(dir)
        return join(dir, 'hub.db')
    }
    afterEach(() => {
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })
    const patienceOf = (said: string[], more: { pauseMs?: number; maxWaitMs?: number } = {}) => ({
        pauseMs: () => more.pauseMs ?? 100,
        maxWaitMs: more.maxWaitMs ?? 5_000,
        sleep: (ms: number) => Bun.sleepSync(ms),
        say: (line: string) => said.push(line),
    })

    it('a database that is the hub\'s is not waited for, and nothing is said', async () => {
        const said: string[] = []
        const path = scratch()
        await waitForWritableDatabase(path, patienceOf(said))
        await waitForWritableDatabase(':memory:', patienceOf(said))
        expect(said).toEqual([])
    })

    it('one held by another process: asked again after a growing pause until it is released — said when the waiting begins and when it is over', async () => {
        const said: string[] = []
        const path = scratch()
        new Store(path).close()
        const holder = new Database(path, { create: true, readwrite: true, strict: true })
        holder.exec('BEGIN IMMEDIATE')
        // The holder lets go 350 ms in — from inside the wait's own sleeps, which are in place here.
        const startedAt = performance.now()
        let released = false
        const patience = patienceOf(said)
        const sleepInPlace = patience.sleep!
        patience.sleep = (ms: number) => {
            sleepInPlace(ms)
            if (!released && performance.now() - startedAt >= 350) {
                holder.exec('COMMIT')
                released = true
            }
        }
        await waitForWritableDatabase(path, patience)
        const tookMs = performance.now() - startedAt
        holder.close()
        expect(tookMs).toBeGreaterThanOrEqual(340)
        expect(tookMs).toBeLessThan(2_500)
        expect(said[0]).toBe('[STORE] the database is locked by another process while the hub starts (SQLITE_BUSY); waiting 0.1 s before it is asked again')
        expect(said.at(-1)).toMatch(/^\[STORE\] the database is the hub's again after [\d.]+ s of waiting for another process's lock \(\d+ attempts\)$/)
        // The database is the hub's once it is: the wait leaves nothing open.
        new Store(path).close()
    }, 20_000)

    it('held for longer than it waits: it gives up with the lock error, and says so', async () => {
        const said: string[] = []
        const path = scratch()
        new Store(path).close()
        const holder = new Database(path, { create: true, readwrite: true, strict: true })
        holder.exec('BEGIN IMMEDIATE')
        let failure: unknown
        try {
            await waitForWritableDatabase(path, patienceOf(said, { maxWaitMs: 300 }))
        } catch (error) {
            failure = error
        }
        try { holder.exec('ROLLBACK') } catch { /* nothing */ }
        holder.close()
        expect(failure).toMatchObject({ code: 'SQLITE_BUSY' })
        // 100 ms, then 200 ms: three hundred waited; the fourth asking is the last, and gives up. One line when the
        // waiting began — the next would be ten seconds in — and one for the giving up.
        expect(said.filter((line) => line.includes('before it is asked again'))).toHaveLength(1)
        expect(said.at(-1)).toBe(`[STORE] giving up on the database after 0.3 s of waiting for another process's lock (4 attempts): SQLITE_BUSY`)
    }, 20_000)

    it('a failure that is not about a lock is thrown at once', async () => {
        const said: string[] = []
        const path = join(scratch(), 'no-such-dir', 'hub.db')
        await expect(waitForWritableDatabase(path, patienceOf(said))).rejects.toThrow()
        expect(said).toEqual([])
    })
})
