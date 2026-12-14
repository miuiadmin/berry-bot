import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WriteGate, HESITATION_MS, QUEUE_MAX_ITEMS, QUEUE_MAX_PER_KEY, BUSY_TIMEOUT_MS } from './writeGate'

const busy = (code = 'SQLITE_BUSY'): Error => Object.assign(new Error('database is locked'), { code })

/** The hub's clock and timers, in the test's hands: `after(ms)` moves time forward, running what is due on the way. */
function clockInHand(): { now: () => number; setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (timer: unknown) => void; after: (ms: number) => void; pending: () => number; probesAt: () => number[] } {
    let now = 1_000_000
    let seq = 1
    const timers = new Map<number, { due: number; fn: () => void }>()
    return {
        now: () => now,
        setTimer: (fn, ms) => {
            const id = seq++
            timers.set(id, { due: now + Math.max(0, ms), fn })
            return id
        },
        clearTimer: (timer) => {
            timers.delete(timer as number)
        },
        after: (ms) => {
            const target = now + ms
            for (;;) {
                const next = [...timers].filter(([, timer]) => timer.due <= target).sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0]
                if (!next) break
                timers.delete(next[0])
                now = Math.max(now, next[1].due)
                next[1].fn()
            }
            now = target
        },
        pending: () => timers.size,
        probesAt: () => [],
    }
}

interface Rig {
    hub: Database
    other: Database
    gate: WriteGate
    lines: string[]
    clock: ReturnType<typeof clockInHand>
    dir: string
    probed: number[]
    handled: string[]
    event: (name: string, key?: string) => { name: string; key?: string; size: number; invoke: () => void }
    otherHolds: () => void
    otherLetsGo: () => void
    busyTimeout: () => number
    close: () => void
}

/** Whether another process holds the database's write lock right now: asked with a begin that does not wait, and put back as it was. */
function heldByAnother(db: Database): boolean {
    const before = (db.query('PRAGMA busy_timeout').get() as { timeout: number }).timeout
    db.exec('PRAGMA busy_timeout = 0')
    try {
        db.exec('BEGIN IMMEDIATE')
        db.exec('COMMIT')
        return false
    } catch {
        try { db.exec('ROLLBACK') } catch { /* nothing began */ }
        return true
    } finally {
        db.exec(`PRAGMA busy_timeout = ${before}`)
    }
}

/** Waits (up to five seconds) until another process holds the database's write lock. */
async function untilHeldByAnother(db: Database): Promise<void> {
    const deadline = Date.now() + 5_000
    while (!heldByAnother(db)) {
        if (Date.now() > deadline) throw new Error('the other process did not take the lock within five seconds')
        await Bun.sleep(10)
    }
}

const rigs: Rig[] = []

function make(options: { enabled?: boolean } = {}): Rig {
    const dir = mkdtempSync(join(tmpdir(), 'berry-write-gate-'))
    const path = join(dir, 'hub.db')
    const hub = new Database(path, { create: true, readwrite: true, strict: true })
    hub.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; CREATE TABLE t (name TEXT)')
    const other = new Database(path, { create: true, readwrite: true, strict: true })
    other.exec('PRAGMA busy_timeout = 5000')
    const lines: string[] = []
    const clock = clockInHand()
    const probed: number[] = []
    const handled: string[] = []
    // Every probe of the gate is seen: the hub's own connection is asked whether it can begin.
    const exec = hub.exec.bind(hub)
    ;(hub as { exec: typeof hub.exec }).exec = ((sql: string) => {
        if (sql === 'BEGIN IMMEDIATE') probed.push(clock.now())
        return exec(sql)
    }) as typeof hub.exec
    const gate = new WriteGate({
        db: hub,
        enabled: options.enabled,
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        log: (line) => lines.push(line),
    })
    const rig: Rig = {
        hub,
        other,
        gate,
        lines,
        clock,
        dir,
        probed,
        handled,
        event: (name, key) => ({ name, key, size: name.length * 2, invoke: () => { handled.push(name) } }),
        otherHolds: () => { other.exec('BEGIN IMMEDIATE'); other.exec("INSERT INTO t (name) VALUES ('other')") },
        otherLetsGo: () => { other.exec('COMMIT') },
        busyTimeout: () => (hub.query('PRAGMA busy_timeout').get() as { timeout: number }).timeout,
        close: () => {
            gate.stop()
            try { other.exec('ROLLBACK') } catch { /* not in one */ }
            other.close()
            hub.close()
            rmSync(dir, { recursive: true, force: true })
        },
    }
    rigs.push(rig)
    return rig
}

afterEach(() => {
    while (rigs.length > 0) rigs.pop()!.close()
})

describe('the write gate while the database is the hub\'s alone', () => {
    it('handles everything as it comes, asking the database at most two hundred times a second', () => {
        const rig = make()
        for (let i = 0; i < 500; i += 1) expect(rig.gate.run(rig.event(`e${i}`, 'socket-1'))).toBe('ran')
        expect(rig.handled).toHaveLength(500)
        expect(rig.probed).toHaveLength(1)
        expect(rig.gate.stats().state).toBe('open')
        expect(rig.busyTimeout()).toBe(BUSY_TIMEOUT_MS)
        expect(rig.clock.pending()).toBe(0)
        expect(rig.lines).toEqual([])
    })

    it('the answer is asked again after five milliseconds, and not reused before', () => {
        const rig = make()
        rig.gate.run(rig.event('a'))
        rig.clock.after(4)
        rig.gate.run(rig.event('b'))
        expect(rig.probed).toHaveLength(1)
        rig.clock.after(1)
        rig.gate.run(rig.event('c'))
        expect(rig.probed).toHaveLength(2)
        expect(rig.handled).toEqual(['a', 'b', 'c'])
    })
})

describe('another process holds the database for a moment — a maintenance job\'s batch', () => {
    it('what comes meanwhile waits, then is handled in order; nothing is said; the wait for a lock on the hub\'s other statements is short meanwhile', () => {
        const rig = make()
        rig.otherHolds()
        expect(rig.gate.run(rig.event('first'))).toBe('queued')
        expect(rig.gate.current).toBe('hesitating')
        expect(rig.busyTimeout()).toBe(500)
        expect(rig.gate.run(rig.event('second'))).toBe('queued')
        expect(rig.gate.run(rig.event('third'))).toBe('queued')
        // Nothing is asked of the database more often than every 25 ms.
        rig.clock.after(24)
        expect(rig.gate.current).toBe('hesitating')
        rig.otherLetsGo()
        expect(rig.handled).toEqual([])
        rig.clock.after(1)
        expect(rig.handled).toEqual(['first', 'second', 'third'])
        expect(rig.gate.current).toBe('open')
        expect(rig.busyTimeout()).toBe(BUSY_TIMEOUT_MS)
        expect(rig.gate.stats()).toMatchObject({ shortPauses: 1, pauses: 0, redone: 0, dropped: 0, waiting: 0 })
        expect(rig.lines).toEqual([])
        expect(rig.clock.pending()).toBe(0)
    })

    it('what comes while the waiting events are being let through takes its turn behind them', () => {
        const rig = make()
        rig.otherHolds()
        const late: string[] = []
        rig.gate.run({ name: 'first', size: 4, invoke: () => {
            rig.handled.push('first')
            // Handling the first makes another event reach the hub at once (a listener of the same socket re-entering).
            expect(rig.gate.run({ name: 'meanwhile', size: 8, invoke: () => { late.push('meanwhile') } })).toBe('queued')
        } })
        rig.gate.run(rig.event('second'))
        rig.otherLetsGo()
        rig.clock.after(25)
        expect(rig.handled).toEqual(['first', 'second'])
        expect(late).toEqual(['meanwhile'])
        expect(rig.gate.stats().waiting).toBe(0)
    })
})

describe('another process holds the database for long — a pause', () => {
    it(`is a pause after ${HESITATION_MS} ms: nothing is handled, HTTP writes are to be refused, the database is asked every quarter of a second for two seconds, then on the ladder — half a second on, one, two, four, eight, then every five`, () => {
        const rig = make()
        rig.otherHolds()
        expect(rig.gate.run(rig.event('e1'))).toBe('queued')
        expect(rig.gate.isPaused()).toBe(false)
        rig.clock.after(HESITATION_MS)
        expect(rig.gate.current).toBe('paused')
        expect(rig.gate.isPaused()).toBe(true)
        expect(rig.busyTimeout()).toBe(50)
        const start = rig.probed.length
        // The first two seconds of the pause are asked for every quarter of a second: a lock that comes in batches lets go between them, and what waited goes through there.
        rig.clock.after(249)
        expect(rig.probed.length).toBe(start)
        rig.clock.after(1)
        expect(rig.probed.length).toBe(start + 1)
        rig.clock.after(1_750)
        expect(rig.probed.length).toBe(start + 8)
        // Then on the ladder, from where it is: half a second on, one, two, four, eight, then every five.
        rig.clock.after(499)
        expect(rig.probed.length).toBe(start + 8)
        rig.clock.after(1)
        expect(rig.probed.length).toBe(start + 9)
        rig.clock.after(999)
        expect(rig.probed.length).toBe(start + 9)
        rig.clock.after(1)
        expect(rig.probed.length).toBe(start + 10)
        rig.clock.after(1_999)
        expect(rig.probed.length).toBe(start + 10)
        rig.clock.after(1)
        expect(rig.probed.length).toBe(start + 11)
        rig.clock.after(3_999)
        expect(rig.probed.length).toBe(start + 11)
        rig.clock.after(1)
        expect(rig.probed.length).toBe(start + 12)
        rig.clock.after(4_999)
        expect(rig.probed.length).toBe(start + 12)
        rig.clock.after(1)
        expect(rig.probed.length).toBe(start + 13)
        rig.clock.after(5_000)
        expect(rig.probed.length).toBe(start + 14)
        expect(rig.handled).toEqual([])
    })

    it('says one line after two seconds of it, one at a minute, one at five minutes; and one when it is over, with what became of what waited', () => {
        const rig = make()
        rig.gate.run(rig.event('before'))
        // The gate asks the database at most once in twenty milliseconds; a lock taken inside that moment is seen at the next asking.
        rig.clock.after(21)
        rig.otherHolds()
        rig.gate.run(rig.event('e1'))
        rig.gate.run(rig.event('e2'))
        // The pause begins half a second in; its two seconds are counted from there.
        rig.clock.after(2_499)
        expect(rig.lines).toEqual([])
        rig.clock.after(1)
        expect(rig.lines).toEqual(['[STORE] database is locked by another process (SQLITE_BUSY): writes paused; 2 event(s) waiting'])
        rig.gate.run(rig.event('e3'))
        rig.clock.after(58_000)
        expect(rig.lines).toHaveLength(2)
        expect(rig.lines[1]).toBe('[STORE] database still locked by another process after 60 s: 3 event(s) waiting')
        rig.clock.after(240_000)
        expect(rig.lines).toHaveLength(3)
        expect(rig.lines[2]).toBe('[STORE] database still locked by another process after 300 s: 3 event(s) waiting')
        rig.otherLetsGo()
        // Asked at 305 s, 310 s, …: the next asking finds it free.
        rig.clock.after(10_000)
        expect(rig.handled).toEqual(['before', 'e1', 'e2', 'e3'])
        expect(rig.lines).toHaveLength(4)
        expect(rig.lines[3]).toMatch(/^\[STORE\] database writable again after 30\d s; 3 event\(s\) let through$/)
        expect(rig.gate.stats()).toMatchObject({ state: 'open', pauses: 1, shortPauses: 0, waiting: 0 })
        expect(rig.busyTimeout()).toBe(BUSY_TIMEOUT_MS)
        expect(rig.clock.pending()).toBe(0)
    })

    it('a pause that is over within two seconds is not announced: it is counted, and said with the next line', () => {
        const rig = make()
        for (let i = 0; i < 3; i += 1) {
            rig.clock.after(21)
            rig.otherHolds()
            rig.gate.run(rig.event(`e${i}`))
            rig.clock.after(700)
            expect(rig.gate.current).toBe('paused')
            rig.otherLetsGo()
            for (let waited = 0; rig.gate.current !== 'open' && waited < 20_000; waited += 25) rig.clock.after(25)
            expect(rig.gate.current).toBe('open')
            // A minute quiet between them, so that each is asked for again as soon as the first was.
            rig.clock.after(61_000)
        }
        expect(rig.lines).toEqual([])
        expect(rig.handled).toEqual(['e0', 'e1', 'e2'])
        expect(rig.gate.stats()).toMatchObject({ shortPauses: 3, pauses: 0 })
        // And a long one says them along with itself (two seconds after it begins, half a second in).
        rig.otherHolds()
        rig.gate.run(rig.event('e3'))
        rig.clock.after(2_501)
        expect(rig.lines).toEqual(['[STORE] database is locked by another process (SQLITE_BUSY): writes paused; 1 event(s) waiting; 3 shorter pause(s) since the last line'])
        rig.otherLetsGo()
        rig.clock.after(10_000)
        expect(rig.handled).toEqual(['e0', 'e1', 'e2', 'e3'])
    })

    it('a lock that comes back every second or two — a maintenance job\'s batches — is one thing going on, and is said of every ten seconds of it, though not one of its pauses is long enough to be said', () => {
        const rig = make()
        // Twelve batches of a second and a third, half a second apart, as the index-trimming part of the nightly job takes the hub's database.
        for (let i = 0; i < 12; i += 1) {
            rig.clock.after(21)
            rig.otherHolds()
            rig.gate.run(rig.event(`e${i}`))
            rig.clock.after(1_300)
            rig.otherLetsGo()
            for (let waited = 0; rig.gate.current !== 'open' && waited < 20_000; waited += 25) rig.clock.after(25)
            expect(rig.gate.current).toBe('open')
            rig.clock.after(500)
        }
        expect(rig.handled).toEqual(Array.from({ length: 12 }, (_, i) => `e${i}`))
        expect(rig.gate.stats()).toMatchObject({ shortPauses: 12, pauses: 0, redone: 0, dropped: 0 })
        // Each pause (the part after the half second of hesitation: a second) is over a quarter of a second after the batch that caused it, it being asked for every quarter of a second; so none is long enough to be said on its own (two seconds it takes), nor is any resume: one line for the whole thing, once ten seconds of it have passed — after the tenth.
        expect(rig.lines.filter((line) => /writes paused|writable again/.test(line))).toEqual([])
        expect(rig.lines).toHaveLength(1)
        expect(rig.lines[0]).toMatch(/^\[STORE\] the database keeps being taken by another process: 10 shorter pause\(s\), 10\.0 s in all over the last 19\.[0-9] s; writes wait for each and go on between$/)
        // The two seconds after that are below the next ten: not said.
        // The series having been over for two minutes, what comes now is a series of its own, counted from its own start:
        // a single short pause, then nine batches — ten seconds of it almost, and nothing said; the tenth batch makes ten, and says so.
        const batch = (name: string, heldMs: number): void => {
            rig.clock.after(21)
            rig.otherHolds()
            rig.gate.run(rig.event(name))
            rig.clock.after(heldMs)
            rig.otherLetsGo()
            for (let waited = 0; rig.gate.current !== 'open' && waited < 20_000; waited += 25) rig.clock.after(25)
            expect(rig.gate.current).toBe('open')
            rig.clock.after(500)
        }
        rig.clock.after(120_000)
        batch('alone', 700)
        for (let i = 0; i < 9; i += 1) batch(`later-${i}`, 1_300)
        expect(rig.lines).toHaveLength(1)
        batch('later-9', 1_300)
        expect(rig.lines).toHaveLength(2)
        expect(rig.lines[1]).toMatch(/^\[STORE\] the database keeps being taken by another process: 11 shorter pause\(s\), 10\.3 s in all over the last 2[0-9]\.[0-9] s; writes wait for each and go on between$/)
        expect(rig.handled.slice(-11)).toEqual(['alone', ...Array.from({ length: 10 }, (_, i) => `later-${i}`)])
        expect(rig.gate.stats()).toMatchObject({ shortPauses: 23, pauses: 0, redone: 0, dropped: 0, waiting: 0 })
    })

    it('paused again soon after it was last open, the database is asked as rarely as it had come to be; after a long quiet it is asked soon again', () => {
        const rig = make()
        const askTimes = (): number[] => rig.probed.map((at) => at - rig.probed[0]!)
        rig.otherHolds()
        rig.gate.run(rig.event('a'))
        // Asked at once (0), then every 25 ms up to 500 — the pause begins there — then every 250 ms up to 2,500, then on the ladder: 3,000, 4,000, 6,000.
        rig.clock.after(4_000)
        expect(askTimes().slice(0, 5)).toEqual([0, 25, 50, 75, 100])
        expect(askTimes().slice(-4)).toEqual([2_250, 2_500, 3_000, 4_000])
        expect(askTimes()).toHaveLength(31)
        rig.otherLetsGo()
        rig.clock.after(4_000)
        expect(askTimes().slice(-1)).toEqual([6_000])
        expect(askTimes()).toHaveLength(32)
        // A moment open, then locked again: after its first two seconds the asking goes on from where it was — four seconds on, not half.
        rig.clock.after(21)
        rig.otherHolds()
        rig.gate.run(rig.event('b'))
        const again = rig.probed[rig.probed.length - 1]!
        rig.clock.after(500)
        expect(rig.gate.current).toBe('paused')
        expect(rig.probed).toHaveLength(32 + 21)
        rig.clock.after(2_000)
        expect(rig.probed[rig.probed.length - 1]! - again).toBe(2_500)
        expect(rig.probed).toHaveLength(32 + 21 + 8)
        rig.clock.after(3_999)
        expect(rig.probed).toHaveLength(32 + 21 + 8)
        rig.clock.after(1)
        expect(rig.probed[rig.probed.length - 1]! - again).toBe(6_500)
        rig.otherLetsGo()
        rig.clock.after(5_000)
        expect(rig.handled).toEqual(['a', 'b'])
        // A minute and more since it was last open, then locked again: half a second in again.
        rig.clock.after(21)
        rig.otherHolds()
        rig.gate.run(rig.event('c'))
        rig.clock.after(62_000)
        expect(rig.gate.current).toBe('paused')
        rig.otherLetsGo()
        for (let waited = 0; rig.gate.current !== 'open' && waited < 20_000; waited += 25) rig.clock.after(25)
        expect(rig.handled).toEqual(['a', 'b', 'c'])
        // Open for a minute: the next lock is asked for soon again.
        rig.clock.after(61_021)
        rig.otherHolds()
        rig.gate.run(rig.event('d'))
        const lastLock = rig.probed[rig.probed.length - 1]!
        rig.clock.after(500)
        expect(rig.gate.current).toBe('paused')
        rig.clock.after(249)
        expect(rig.probed[rig.probed.length - 1]).toBe(lastLock + 500)
        rig.clock.after(1)
        expect(rig.probed[rig.probed.length - 1]! - lastLock).toBe(750)
        rig.clock.after(250)
        expect(rig.probed[rig.probed.length - 1]! - lastLock).toBe(1_000)
        rig.otherLetsGo()
        rig.clock.after(2_000)
        expect(rig.handled).toEqual(['a', 'b', 'c', 'd'])
    })
})

describe('a lock error the probe did not see coming', () => {
    it('an event whose handling runs into one is put back at the head, and done again once the database answers: written at least once', () => {
        const rig = make()
        let attempts = 0
        const writes: string[] = []
        const event = {
            name: 'session:append',
            key: 'socket-1',
            size: 10,
            invoke: () => {
                attempts += 1
                writes.push(`attempt ${attempts}`)
                if (attempts === 1) {
                    // What SQLite does when another process committed after this transaction's first read: no waiting, at once.
                    throw busy('SQLITE_BUSY_SNAPSHOT')
                }
            },
        }
        expect(rig.gate.run(event)).toBe('queued')
        expect(rig.gate.current).toBe('hesitating')
        expect(writes).toEqual(['attempt 1'])
        expect(rig.gate.stats()).toMatchObject({ redone: 1, waiting: 1, foundLocked: 1 })
        rig.clock.after(25)
        expect(writes).toEqual(['attempt 1', 'attempt 2'])
        expect(rig.handled).toEqual([])
        expect(rig.gate.stats()).toMatchObject({ redone: 1, waiting: 0, state: 'open' })
    })

    it('the real thing: the other process commits after the hub\'s transaction began to read; the hub\'s write fails at once, the transaction is rolled back, and the event is done again', () => {
        const rig = make()
        let attempts = 0
        const rig_ = rig
        const event = {
            name: 'session:update',
            size: 10,
            invoke: () => {
                attempts += 1
                rig_.hub.exec('BEGIN')
                rig_.hub.query('SELECT count(*) FROM t').get()
                if (attempts === 1) {
                    rig_.otherHolds()
                    rig_.otherLetsGo()
                    // The write: SQLITE_BUSY_SNAPSHOT, whatever busy_timeout says.
                    rig_.hub.exec("INSERT INTO t (name) VALUES ('hub')")
                } else {
                    rig_.hub.exec("INSERT INTO t (name) VALUES ('hub')")
                    rig_.hub.exec('COMMIT')
                }
            },
        }
        let failure: unknown
        try {
            rig.gate.run(event)
        } catch (error) {
            failure = error
        }
        expect(failure).toBeUndefined()
        expect((rig.other.query("SELECT count(*) AS n FROM t WHERE name = 'hub'").get() as { n: number }).n).toBe(0)
        expect(rig.hub.inTransaction).toBe(false)
        expect(attempts).toBe(1)
        expect(rig.gate.stats()).toMatchObject({ redone: 1, waiting: 1 })
        rig.clock.after(25)
        expect(attempts).toBe(2)
        expect((rig.other.query("SELECT count(*) AS n FROM t WHERE name = 'hub'").get() as { n: number }).n).toBe(1)
        expect(rig.gate.stats()).toMatchObject({ redone: 1, waiting: 0, state: 'open' })
    })

    it('what is waiting is done again in its turn: it is not dropped for a cap, and stays ahead of what came after it', () => {
        const rig = make()
        let attempts = 0
        rig.otherHolds()
        rig.gate.run({ name: 'to-redo', size: 10, invoke: () => {
            attempts += 1
            rig.handled.push(`to-redo ${attempts}`)
            // Let through once the database answered, it runs into a lock error the asking did not see.
            if (attempts === 1) throw busy('SQLITE_BUSY_SNAPSHOT')
        } })
        rig.gate.run(rig.event('after-1'))
        rig.gate.run(rig.event('after-2'))
        rig.otherLetsGo()
        rig.clock.after(25)
        expect(rig.handled).toEqual(['to-redo 1'])
        expect(rig.gate.stats()).toMatchObject({ redone: 1, dropped: 0, waiting: 3, state: 'hesitating' })
        rig.clock.after(25)
        expect(rig.handled).toEqual(['to-redo 1', 'to-redo 2', 'after-1', 'after-2'])
        expect(rig.gate.stats()).toMatchObject({ redone: 1, dropped: 0, waiting: 0, state: 'open' })
    })

    it('an error that is not about a lock is thrown on, and the event is not done again', () => {
        const rig = make()
        let attempts = 0
        const event = { name: 'broken', size: 4, invoke: () => { attempts += 1; throw new TypeError('a bug') } }
        expect(() => rig.gate.run(event)).toThrow('a bug')
        expect(attempts).toBe(1)
        expect(rig.gate.stats()).toMatchObject({ redone: 0, waiting: 0, state: 'open' })
    })
})

describe('the queue\'s caps: the oldest go, and are counted', () => {
    it(`at ${QUEUE_MAX_ITEMS} events in all`, () => {
        const rig = make()
        rig.otherHolds()
        for (let i = 0; i < QUEUE_MAX_ITEMS + 3; i += 1) rig.gate.run({ name: `e${i}`, size: 8, invoke: () => { rig.handled.push(`e${i}`) } })
        expect(rig.gate.stats()).toMatchObject({ waiting: QUEUE_MAX_ITEMS, dropped: 3 })
        rig.otherLetsGo()
        rig.clock.after(25)
        expect(rig.handled).toHaveLength(QUEUE_MAX_ITEMS)
        expect(rig.handled[0]).toBe('e3')
        expect(rig.handled.at(-1)).toBe(`e${QUEUE_MAX_ITEMS + 2}`)
        expect(rig.lines).toEqual(["[STORE] database in another process's hands for 0 s; since the last line: 3 dropped"])
    })

    it(`at ${QUEUE_MAX_PER_KEY} of one socket's`, () => {
        const rig = make()
        rig.otherHolds()
        for (let i = 0; i < QUEUE_MAX_PER_KEY + 2; i += 1) rig.gate.run({ name: `a${i}`, key: 'socket-a', size: 8, invoke: () => { rig.handled.push(`a${i}`) } })
        for (let i = 0; i < 5; i += 1) rig.gate.run({ name: `b${i}`, key: 'socket-b', size: 8, invoke: () => { rig.handled.push(`b${i}`) } })
        expect(rig.gate.stats()).toMatchObject({ waiting: QUEUE_MAX_PER_KEY + 5, dropped: 2 })
        rig.otherLetsGo()
        rig.clock.after(25)
        expect(rig.handled.filter((name) => name.startsWith('a'))[0]).toBe('a2')
        expect(rig.handled.filter((name) => name.startsWith('b'))).toEqual(['b0', 'b1', 'b2', 'b3', 'b4'])
    })

    it('at sixty-four megabytes of them', () => {
        const rig = make()
        rig.otherHolds()
        // Each says it is a megabyte; only the last few fit.
        for (let i = 0; i < 70; i += 1) rig.gate.run({ name: `big${i}`, size: 1024 * 1024, invoke: () => { rig.handled.push(`big${i}`) } })
        expect(rig.gate.stats()).toMatchObject({ waiting: 64, dropped: 6 })
        rig.otherLetsGo()
        rig.clock.after(25)
        expect(rig.handled[0]).toBe('big6')
    })

    it('a single event is kept whatever its size', () => {
        const rig = make()
        rig.otherHolds()
        rig.gate.run({ name: 'huge', size: 1024 * 1024 * 200, invoke: () => { rig.handled.push('huge') } })
        expect(rig.gate.stats()).toMatchObject({ waiting: 1, dropped: 0 })
        rig.otherLetsGo()
        rig.clock.after(25)
        expect(rig.handled).toEqual(['huge'])
    })
})

describe('work that is not an event to be done again', () => {
    it('guard: a periodic task\'s tick that runs into a lock error is let go of, said once a minute, and the database is asked from then on; another error is thrown on', () => {
        const rig = make()
        expect(rig.gate.guard('expireInactive', () => { throw busy('SQLITE_BUSY') })).toBeUndefined()
        expect(rig.gate.current).toBe('hesitating')
        expect(rig.lines).toEqual(['[STORE] expireInactive: SQLITE_BUSY — the database is in another process\'s hands; left for later'])
        expect(rig.gate.guard('expireInactive', () => { throw busy('SQLITE_BUSY') })).toBeUndefined()
        expect(rig.lines).toHaveLength(1)
        expect(rig.gate.guard('expireInactive', () => 42)).toBe(42)
        expect(() => rig.gate.guard('expireInactive', () => { throw new TypeError('a bug') })).toThrow('a bug')
        expect(rig.gate.stats()).toMatchObject({ escapes: 0, redone: 0 })
    })

    it('noteEscape: what the last line of defence caught; a transaction left open is rolled back', () => {
        const rig = make()
        rig.hub.exec('BEGIN')
        expect(rig.hub.inTransaction).toBe(true)
        rig.gate.noteEscape(busy('SQLITE_BUSY_SNAPSHOT'))
        expect(rig.hub.inTransaction).toBe(false)
        expect(rig.gate.current).toBe('hesitating')
        expect(rig.gate.stats().escapes).toBe(1)
        rig.clock.after(25)
        expect(rig.gate.current).toBe('open')
    })
})

describe('the switch off', () => {
    it('BERRY_DB_WRITE_GATE=off: everything is handled as it comes, locked or not, and nothing is paused', () => {
        const previous = process.env.BERRY_DB_WRITE_GATE
        process.env.BERRY_DB_WRITE_GATE = 'off'
        try {
            const rig = make()
            rig.otherHolds()
            expect(rig.gate.stats().enabled).toBe(false)
            expect(rig.gate.run(rig.event('now'))).toBe('ran')
            expect(rig.gate.current).toBe('open')
            expect(rig.gate.isPaused()).toBe(false)
            expect(rig.probed).toEqual([])
            expect(rig.busyTimeout()).toBe(5000)
            // What is not an event still fails as it did.
            expect(() => rig.gate.guard('tick', () => { throw busy() })).toThrow('database is locked')
            rig.gate.noteEscape(busy())
            expect(rig.gate.current).toBe('open')
            expect(rig.gate.stats().escapes).toBe(1)
        } finally {
            if (previous === undefined) delete process.env.BERRY_DB_WRITE_GATE
            else process.env.BERRY_DB_WRITE_GATE = previous
        }
    })
})

describe('what is not kept to be done again', () => {
    it('canWrite: yes while the database is the hub\'s; no as soon as another process holds it — and the gate holds from then on', () => {
        const rig = make()
        expect(rig.gate.canWrite()).toBe(true)
        expect(rig.gate.canWrite()).toBe(true)
        // Asked each time: a write is not answered from memory.
        expect(rig.probed).toHaveLength(2)
        rig.otherHolds()
        expect(rig.gate.canWrite()).toBe(false)
        expect(rig.gate.current).toBe('hesitating')
        // Asked while the gate holds too: the database may be back before the gate asks again on its own.
        expect(rig.gate.canWrite()).toBe(false)
        expect(rig.probed).toHaveLength(4)
        expect(rig.gate.run(rig.event('meanwhile'))).toBe('queued')
        rig.otherLetsGo()
        rig.clock.after(25)
        expect(rig.handled).toEqual(['meanwhile'])
        expect(rig.gate.canWrite()).toBe(true)
        expect(rig.gate.stats()).toMatchObject({ shortPauses: 1, foundLocked: 2 })
    })

    it('canWrite: while the gate holds, the database is still asked for each write — and a write that finds it back has the gate ask again at once, so that what waited is let through on the next tick', () => {
        const rig = make()
        rig.otherHolds()
        rig.gate.run(rig.event('waited-1'))
        rig.gate.run(rig.event('waited-2'))
        rig.clock.after(700)
        expect(rig.gate.current).toBe('paused')
        // A pause's ladder: the next asking would be a second away.
        const asksSoFar = rig.probed.length
        expect(rig.gate.canWrite()).toBe(false)
        expect(rig.probed.length).toBe(asksSoFar + 1)
        expect(rig.gate.current).toBe('paused')
        rig.otherLetsGo()
        expect(rig.gate.canWrite()).toBe(true)
        expect(rig.gate.current).toBe('paused')
        // Not on the next rung of the ladder: now.
        rig.clock.after(0)
        expect(rig.handled).toEqual(['waited-1', 'waited-2'])
        expect(rig.gate.current).toBe('open')
        expect(rig.gate.isHolding()).toBe(false)
        expect(rig.clock.pending()).toBe(0)
    })

    it('isHolding: no while the database is the hub\'s or the gate is off; yes from the moment another process is found holding it until it is found released', () => {
        const rig = make()
        expect(rig.gate.isHolding()).toBe(false)
        rig.otherHolds()
        expect(rig.gate.canWrite()).toBe(false)
        expect(rig.gate.isHolding()).toBe(true)
        expect(rig.gate.retryAfterSeconds()).toBe(1)
        rig.otherLetsGo()
        rig.clock.after(25)
        expect(rig.gate.isHolding()).toBe(false)
        const previous = process.env.BERRY_DB_WRITE_GATE
        process.env.BERRY_DB_WRITE_GATE = 'off'
        try {
            const off = make()
            off.otherHolds()
            expect(off.gate.canWrite()).toBe(true)
            expect(off.gate.isHolding()).toBe(false)
        } finally {
            if (previous === undefined) delete process.env.BERRY_DB_WRITE_GATE
            else process.env.BERRY_DB_WRITE_GATE = previous
        }
    })

    it('canWrite: with the gate off it is always yes', () => {
        const previous = process.env.BERRY_DB_WRITE_GATE
        process.env.BERRY_DB_WRITE_GATE = 'off'
        try {
            const rig = make()
            rig.otherHolds()
            expect(rig.gate.canWrite()).toBe(true)
            expect(rig.probed).toEqual([])
        } finally {
            if (previous === undefined) delete process.env.BERRY_DB_WRITE_GATE
            else process.env.BERRY_DB_WRITE_GATE = previous
        }
    })
})

describe('a socket\'s listeners', () => {
    it('are handled through the gate from the moment they are registered, with the socket as this and the arguments as they came; `on` still gives the socket back', () => {
        const rig = make()
        const registered = new Map<string, Array<(...args: unknown[]) => void>>()
        const socket = {
            id: 'socket-1',
            on(event: string, ...listeners: Array<(...args: unknown[]) => void>) {
                for (const listener of listeners) (registered.get(event) ?? registered.set(event, []).get(event)!).push(listener)
                return socket
            },
        }
        rig.gate.wrapSocketListeners(socket as unknown as Parameters<typeof rig.gate.wrapSocketListeners>[0], 'cli', socket.id)
        const seen: unknown[] = []
        expect(socket.on('machine-alive', function (this: unknown, data: unknown, cb?: unknown) { seen.push([this, data, cb]) }, function () { seen.push('second listener') })).toBe(socket)
        expect(registered.get('machine-alive')).toHaveLength(2)
        rig.otherHolds()
        for (const listener of registered.get('machine-alive')!) listener({ machineId: 'm' }, 'ack')
        expect(seen).toEqual([])
        expect(rig.gate.stats().waiting).toBe(2)
        rig.otherLetsGo()
        rig.clock.after(25)
        expect(seen).toEqual([[socket, { machineId: 'm' }, 'ack'], 'second listener'])
    })
})

describe('stopping', () => {
    it('clears what waits and every timer, and puts the wait for a lock back', () => {
        const rig = make()
        rig.otherHolds()
        rig.gate.run(rig.event('e'))
        rig.clock.after(600)
        expect(rig.clock.pending()).toBeGreaterThan(0)
        rig.gate.stop()
        expect(rig.clock.pending()).toBe(0)
        expect(rig.gate.stats()).toMatchObject({ waiting: 0, state: 'open' })
        expect(rig.busyTimeout()).toBe(BUSY_TIMEOUT_MS)
    })
})

describe('with another process altogether', () => {
    it('a process that holds the write lock for 1.2 s: the hub neither exits nor freezes, and what came meanwhile is handled when it lets go', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-write-gate-real-'))
        const path = join(dir, 'hub.db')
        const hub = new Database(path, { create: true, readwrite: true, strict: true })
        hub.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; CREATE TABLE t (name TEXT)')
        const lines: string[] = []
        const gate = new WriteGate({ db: hub, log: (line) => lines.push(line) })
        const handled: string[] = []
        try {
            const holder = Bun.spawn([process.execPath, join(import.meta.dir, 'lockHolder.fixture.ts'), path, '1200'], { stdout: 'ignore', stderr: 'ignore' })
            // From the moment the lock is really held — not a fixed moment after the holder was started, which on a slow
            // machine (an emulated one, a busy one) is not enough for the other process to have begun.
            await untilHeldByAnother(hub)
            const startedAt = performance.now()
            const worstGap = { ms: 0 }
            const watchdog = setInterval(() => {
                const gap = performance.now() - (watchdog as unknown as { last: number }).last
                worstGap.ms = Math.max(worstGap.ms, gap)
                ;(watchdog as unknown as { last: number }).last = performance.now()
            }, 10)
            ;(watchdog as unknown as { last: number }).last = performance.now()
            for (let i = 0; i < 20; i += 1) gate.run({ name: `e${i}`, size: 4, invoke: () => { hub.exec(`INSERT INTO t (name) VALUES ('e${i}')`); handled.push(`e${i}`) } })
            expect(gate.current).toBe('hesitating')
            await Bun.sleep(700)
            expect(gate.current).toBe('paused')
            expect(gate.isPaused()).toBe(true)
            expect(handled).toEqual([])
            // The holder lets go 1.2 s after it took the lock; the gate, paused, asks half a second and then one second on, and lets what waited through at the second asking.
            await Bun.sleep(Math.max(0, 2_400 - (performance.now() - startedAt)))
            clearInterval(watchdog)
            expect(gate.current).toBe('open')
            expect(handled).toEqual(Array.from({ length: 20 }, (_, i) => `e${i}`))
            expect((hub.query('SELECT count(*) AS n FROM t').get() as { n: number }).n).toBeGreaterThanOrEqual(20)
            // The hub's loop was never held up by a wait for a lock (which would have been five seconds).
            expect(worstGap.ms).toBeLessThan(400)
            expect(performance.now() - startedAt).toBeLessThan(4_000)
            // The pause lasted about a second and a half: under two seconds, so nothing was said.
            expect(lines).toEqual([])
            expect(gate.stats()).toMatchObject({ shortPauses: 1, pauses: 0, dropped: 0 })
            await holder.exited
        } finally {
            gate.stop()
            hub.close()
            rmSync(dir, { recursive: true, force: true })
        }
    }, 20_000)
})

describe('what a refused request is told about waiting', () => {
    it('a hesitation: a second, it is usually over in a moment; a pause: five, as long as it takes to be asked again', () => {
        const rig = make()
        expect(rig.gate.retryAfterSeconds()).toBe(1)
        rig.otherHolds()
        rig.gate.run(rig.event('e'))
        expect(rig.gate.retryAfterSeconds()).toBe(1)
        rig.clock.after(600)
        expect(rig.gate.retryAfterSeconds()).toBe(5)
        rig.otherLetsGo()
        rig.clock.after(5_000)
        expect(rig.gate.retryAfterSeconds()).toBe(1)
    })
})
