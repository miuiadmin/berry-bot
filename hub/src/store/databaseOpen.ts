import { Database } from 'bun:sqlite'
import { isLockError, lockCode } from './lockError'

/** How long the hub keeps trying its first words on its database while another process holds it, before it gives up — as it used to at once. */
export const OPEN_PATIENCE_MS = 10 * 60_000

export interface OpenPatience {
    /** Give up after this long (default: `OPEN_PATIENCE_MS`). */
    maxWaitMs?: number
    /** How long to wait before the n-th new attempt (1-based). Default: 0.5 s, 1 s, 2 s, 4 s, then 5 s. */
    pauseMs?: (attempt: number) => number
    /** Waits, in place: the hub has nothing else to do until its database is there. Default: a synchronous sleep. */
    sleep?: (ms: number) => void
    /** Says what is going on: when the waiting begins, then at most every `sayEveryMs`, and how it ended. */
    say?: (line: string) => void
    sayEveryMs?: number
    now?: () => number
}

const defaultPause = (attempt: number): number => Math.min(5_000, 500 * 2 ** (attempt - 1))

/** A span for the log: `0.5 s`, `1 s`, `13 s` — not `1 s` for half of one. */
const seconds = (ms: number): string => `${ms % 1000 === 0 ? ms / 1000 : (ms / 1000).toFixed(1)} s`

/**
 * Opens the database and says its first words to it; and when that fails only because the database is in another
 * process's hands — a maintenance job trimming it while the hub starts — closes the connection, waits, and tries
 * the whole of it again. What comes out is a database prepared in one go. An error that is not about a lock is
 * thrown at once, as is the lock error once `maxWaitMs` has been waited.
 *
 * Nothing half-done is kept: every attempt begins with a new connection, and what the hub says first to a database
 * can be said again (the schema steps go by the version they find).
 */
export function openWithPatience(open: () => Database, prepare: (db: Database) => void, patience: OpenPatience = {}): Database {
    const maxWaitMs = patience.maxWaitMs ?? OPEN_PATIENCE_MS
    const pauseMs = patience.pauseMs ?? defaultPause
    const sleep = patience.sleep ?? ((ms) => Bun.sleepSync(ms))
    const say = patience.say ?? ((line) => console.warn(line))
    const sayEveryMs = patience.sayEveryMs ?? 10_000
    const now = patience.now ?? (() => Date.now())
    const startedAt = now()
    let waitedMs = 0
    let lastSaidAt = startedAt
    for (let attempt = 1; ; attempt += 1) {
        const db = open()
        let failure: unknown
        try {
            prepare(db)
        } catch (error) {
            failure = error
        }
        if (failure === undefined) {
            if (attempt > 1) say(`[STORE] the database is ready after ${seconds(waitedMs)} of waiting for another process's lock (${attempt} attempts)`)
            return db
        }
        try {
            db.close()
        } catch {
            // A connection that could not be prepared; nothing is held open on purpose.
        }
        if (!isLockError(failure) || waitedMs >= maxWaitMs) {
            if (attempt > 1) say(`[STORE] giving up on the database after ${seconds(waitedMs)} of waiting for another process's lock (${attempt} attempts): ${lockCode(failure)}`)
            throw failure
        }
        const pause = Math.max(0, Math.min(pauseMs(attempt), maxWaitMs - waitedMs))
        if (attempt === 1 || now() - lastSaidAt >= sayEveryMs) {
            say(`[STORE] the database is locked by another process while the hub starts (${lockCode(failure)}); trying again in ${seconds(pause)}${attempt > 1 ? ` (${seconds(waitedMs)} waited so far)` : ''}`)
            lastSaidAt = now()
        }
        sleep(pause)
        waitedMs += pause
    }
}

/**
 * Before anything of the hub is started: waits, asking the database now and then, until another process lets go of it.
 * The hub's first steps write (a telemetry row, the catalog), and each of them would wait its five seconds on a lock and
 * fail — and a start that fails halfway has to be a new process. So the start waits here first, where nothing is half
 * up: nothing is open but the one connection that asks.
 *
 * Says what it waits for as `openWithPatience` does; gives up the same way, with the lock error, after `maxWaitMs`.
 */
export async function waitForWritableDatabase(dbPath: string, patience: OpenPatience = {}): Promise<void> {
    if (dbPath === ':memory:' || dbPath.startsWith('file::memory:')) return
    const maxWaitMs = patience.maxWaitMs ?? OPEN_PATIENCE_MS
    const pauseMs = patience.pauseMs ?? defaultPause
    const say = patience.say ?? ((line) => console.warn(line))
    const sayEveryMs = patience.sayEveryMs ?? 10_000
    const now = patience.now ?? (() => Date.now())
    let waitedMs = 0
    let lastSaidAt = now()
    for (let attempt = 1; ; attempt += 1) {
        let failure: unknown
        let busy = false
        try {
            const db = new Database(dbPath, { create: true, readwrite: true, strict: true })
            try {
                db.exec('PRAGMA busy_timeout = 0')
                db.exec('BEGIN IMMEDIATE')
                db.exec('COMMIT')
            } finally {
                db.close()
            }
        } catch (error) {
            failure = error
            busy = isLockError(error)
        }
        if (!failure) {
            if (attempt > 1) say(`[STORE] the database is the hub's again after ${seconds(waitedMs)} of waiting for another process's lock (${attempt} attempts)`)
            return
        }
        if (!busy || waitedMs >= maxWaitMs) {
            if (attempt > 1) say(`[STORE] giving up on the database after ${seconds(waitedMs)} of waiting for another process's lock (${attempt} attempts): ${lockCode(failure)}`)
            throw failure
        }
        const pause = Math.max(0, Math.min(pauseMs(attempt), maxWaitMs - waitedMs))
        if (attempt === 1 || now() - lastSaidAt >= sayEveryMs) {
            say(`[STORE] the database is locked by another process while the hub starts (${lockCode(failure)}); waiting ${seconds(pause)} before it is asked again${attempt > 1 ? ` (${seconds(waitedMs)} waited so far)` : ''}`)
            lastSaidAt = now()
        }
        await asyncSleep(pause, patience)
        waitedMs += pause
    }
}

const asyncSleep = async (ms: number, patience: OpenPatience): Promise<void> => {
    if (patience.sleep) {
        patience.sleep(ms)
        return
    }
    await Bun.sleep(ms)
}
