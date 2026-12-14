import { readHubEnv } from '../config/environment'
import type { Database } from 'bun:sqlite'
import { isLockError, lockCode } from './lockError'

/**
 * The gate in front of everything the hub writes on behalf of what reaches it — socket events above all.
 *
 * The hub's database can be in another process's hands: a maintenance job trimming it while the hub runs. Nothing
 * is wrong with the hub's own work then, only with the moment. So, before an event is handled, the hub asks whether
 * the database is writable (a probe that does not wait); and when it is not, the event waits instead:
 *
 *   · a lock that is gone within half a second is a maintenance job's batch — the events of that moment are held
 *     and then handled in order, and nothing is said;
 *   · a lock that lasts longer is a pause: what comes in waits in a queue (in order, up to its caps), HTTP writes are
 *     answered 503 at once (see the hub's web server), the wait for a lock on the hub's own statements is cut short so
 *     that nothing freezes the hub, and the database is asked again half a second later, then more rarely up to every
 *     five seconds. Two lines are said: one when the pause has lasted two seconds, one when it is over — and one at
 *     a minute and at five minutes while it lasts;
 *   · an event whose handling runs into a lock error anyway (the probe and the write are two moments) is put back at
 *     the head of the queue and done again once the database answers: written at least once, never dropped for that.
 *
 * `BERRY_DB_WRITE_GATE=off` turns all of it off: every event is handled as it comes, as before.
 */

export type GateState = 'open' | 'hesitating' | 'paused'

/** How long the hub's own statements wait for a lock in each state. Open: as long as the hub always did. */
export const BUSY_TIMEOUT_MS = 5_000
/** Hesitating: a batch of a maintenance job is under way, and the hub's other statements may wait for it — briefly. */
const HESITATING_BUSY_TIMEOUT_MS = 500
/** Paused: another process holds the database for long; a statement of the hub's that meets it gives up at once, and its caller hears so. */
const PAUSED_BUSY_TIMEOUT_MS = 50
/**
 * How long a write of work the gate is dispatching may wait for a lock. The database was found writable a moment before —
 * or the work was kept until it was — so a lock met all the same is one taken in the few microseconds between the asking
 * and the writing: not to be waited out for the open state's five seconds, with the whole hub. Half a second lets the
 * short batches of the nightly job go by; what meets a longer one fails, and is done again.
 */
const DISPATCH_BUSY_TIMEOUT_MS = 500
/** The probe's answer is good for this long: it is asked at most two hundred times a second. The shorter, the fewer the events let through into a lock taken a moment after an answer — their writes would be the first to wait on it. */
const PROBE_CACHE_MS = 5
/** A lock gone within this long is a batch, not a pause. */
export const HESITATION_MS = 500
const HESITATION_POLL_MS = 25
/** While paused, the database is asked this often: half a second in, one, two, four, eight, then every five seconds. */
const PAUSE_POLL_MS = [500, 1_000, 2_000, 4_000, 8_000]
const PAUSE_POLL_LIMIT_MS = 5_000
/** The ladder starts over at its first step once the gate has been open this long. */
const LADDER_RESET_MS = 60_000
/** A pause shorter than this is not announced: it is counted, and said with the next line. */
export const ANNOUNCE_PAUSE_MS = 2_000
/**
 * A lock that comes back every second or two — a maintenance job's batches, half a second apart — is one thing going on,
 * and not one of its pauses is long enough to be said. Said of, all the same: a line for every `EPISODE_SAY_MS` the
 * database was in the other process's hands, of pauses that begin within `EPISODE_GAP_MS` of the last one's end.
 */
const EPISODE_GAP_MS = 10_000
/**
 * How the first moments of a pause are asked for: often. A lock that comes in batches — a maintenance job's, with half a
 * second between them — lets go for a moment each time, and what waited goes through in that moment only if the gate
 * looks then. Asked on the ladder alone (half a second, one, two, four…), a pause outlives the lock by seconds: the
 * asking may be two or four seconds apart, and land in the next batch each time. The asking costs microseconds; after
 * `FLAPPING_WINDOW_MS` the ladder goes on from where it was, as it did.
 */
const FLAPPING_POLL_MS = 250
const FLAPPING_WINDOW_MS = ANNOUNCE_PAUSE_MS
const EPISODE_SAY_MS = 10_000
/** While a pause lasts, one line at each of these ages. */
const ANNOUNCE_AT_MS = [60_000, 300_000]
/** The queue keeps at most this many events in all, and this many of one socket's. */
export const QUEUE_MAX_ITEMS = 20_000
export const QUEUE_MAX_PER_KEY = 10_000
/** … and at most this much of them. Over a cap, the oldest go: an event that is minutes late is of little use, and the hub must not run out of memory for them. */
export const QUEUE_MAX_BYTES = 64 * 1024 * 1024

/** What a write refused because the database is in another process's hands is told: come back this many seconds later. A pause: as long as it takes to be asked again. A hesitation: sooner, it is usually over in a moment. */
export const WRITE_GATE_RETRY_AFTER_PAUSED_S = 5
export const WRITE_GATE_RETRY_AFTER_HESITATING_S = 1

/** One thing to be done on the database's behalf when the database can take it. `size` is what it holds in memory, for the queue's cap. */
export interface GatedWork {
    /** For the log and the tests: what it is, never what it carries. */
    name: string
    /** Whose it is, for the per-source cap. */
    key?: string
    size: number | (() => number)
    invoke: () => void
}

export interface WriteGateDeps {
    db: Database
    /** Default: on, unless `BERRY_DB_WRITE_GATE` is `off`. */
    enabled?: boolean
    now?: () => number
    setTimer?: (fn: () => void, ms: number) => unknown
    clearTimer?: (timer: unknown) => void
    log?: (line: string) => void
}

export interface WriteGateStats {
    state: GateState
    enabled: boolean
    waiting: number
    waitingBytes: number
    /** Events that ran into a lock error and were put back to be done again. */
    redone: number
    /** Events dropped from the queue for its caps. */
    dropped: number
    /** Times the database was held and let go before anything was said — hesitations and pauses alike. */
    shortPauses: number
    /** Pauses that lasted the two seconds it takes for one to be announced, since the hub started. */
    pauses: number
    /** Lock errors that reached the hub's last line of defence (where nothing caught them). */
    escapes: number
    /** Times the probe found the database in another process's hands. */
    foundLocked: number
    busyTimeoutMs: number
}

type Timer = unknown

export class WriteGate {
    readonly enabled: boolean
    private state: GateState = 'open'
    private readonly queue: GatedWork[] = []
    private queuedBytes = 0
    private readonly perKey = new Map<string, number>()
    private probeAnswerAt = Number.NEGATIVE_INFINITY
    private probeAnswer = true
    private timer: Timer | null = null
    private announceTimers: Timer[] = []
    private busyTimeoutMs = BUSY_TIMEOUT_MS
    /** What the connection was last told; `null` until the gate first says it. */
    private appliedBusyTimeout: number | null = null
    private flushing = false
    private hesitatingSince = 0
    private pausedAt = 0
    private openedAt = Number.NEGATIVE_INFINITY
    private ladder = 0
    private announced = false
    private firstCode = ''
    private replayed = 0
    /** What lines have already told of, so that each line says what happened since the last one. */
    private reported = { redone: 0, dropped: 0 }
    private redone = 0
    private dropped = 0
    private shortPauses = 0
    private pauses = 0
    private escapes = 0
    private foundLocked = 0
    /** The shorter pauses that are one thing going on: none of it as long as nothing is going on. */
    private episode: { since: number; endedAt: number; pauses: number; heldMs: number; saidMs: number } = { since: 0, endedAt: Number.NEGATIVE_INFINITY, pauses: 0, heldMs: 0, saidMs: 0 }
    private readonly db: Database
    private readonly now: () => number
    private readonly setTimer: (fn: () => void, ms: number) => Timer
    private readonly clearTimer: (timer: Timer) => void
    private readonly log: (line: string) => void

    constructor(deps: WriteGateDeps) {
        this.db = deps.db
        this.enabled = deps.enabled ?? readHubEnv('BERRY_DB_WRITE_GATE') !== 'off'
        this.now = deps.now ?? (() => Date.now())
        this.setTimer = deps.setTimer ?? ((fn, ms) => {
            const timer = setTimeout(fn, ms)
            if (typeof timer === 'object' && timer && 'unref' in timer && typeof timer.unref === 'function') (timer as { unref: () => void }).unref()
            return timer
        })
        this.clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
        this.log = deps.log ?? ((line) => console.warn(line))
    }

    get current(): GateState {
        return this.state
    }

    get waiting(): number {
        return this.queue.length
    }

    /** Whether the database was found in another process's hands and not yet let go: HTTP writes are answered 503 while so. */
    isPaused(): boolean {
        return this.enabled && this.state === 'paused'
    }

    /** How long a request that met the lock is told to wait before it tries again: `Retry-After`, in seconds. */
    retryAfterSeconds(): number {
        return this.state === 'paused' ? WRITE_GATE_RETRY_AFTER_PAUSED_S : WRITE_GATE_RETRY_AFTER_HESITATING_S
    }

    /**
     * For what is not kept to be done again — an HTTP write, which is answered 503 instead: whether it can go to the
     * database now. A no makes the gate hold, as an event it kept would have, so that what comes next is not handled
     * either until the database answers.
     *
     * The database is asked each time, not answered from the gate's few milliseconds of memory: a write that went
     * on would hold the whole hub for the lock, and there are few enough of these to ask.
     */
    canWrite(): boolean {
        if (!this.enabled) return true
        const answer = this.askDatabase()
        this.probeAnswerAt = this.now()
        this.probeAnswer = answer
        if (answer) {
            // The database is back, and the gate had not asked yet (it asks no oftener than every five seconds): it asks
            // again at once, and lets what waited through there.
            if (this.state !== 'open') this.pollIn(0)
            return true
        }
        this.foundLocked += 1
        this.hold()
        return false
    }

    /** Whether the database was found in another process's hands and has not been found released since. */
    isHolding(): boolean {
        return this.enabled && this.state !== 'open'
    }

    stats(): WriteGateStats {
        return {
            state: this.state,
            enabled: this.enabled,
            waiting: this.queue.length,
            waitingBytes: this.queuedBytes,
            redone: this.redone,
            dropped: this.dropped,
            shortPauses: this.shortPauses,
            pauses: this.pauses,
            escapes: this.escapes,
            foundLocked: this.foundLocked,
            busyTimeoutMs: this.busyTimeoutMs,
        }
    }

    /** Handles `work` now if the database can take it; otherwise keeps it for when it can. */
    run(work: GatedWork): 'ran' | 'queued' {
        if (!this.enabled) {
            work.invoke()
            return 'ran'
        }
        // While what waited is being let through (or the database is not the hub's to write), what comes now takes its turn behind it.
        if (this.state === 'open' && this.queue.length === 0 && this.probe()) {
            return this.perform(work) ? 'ran' : 'queued'
        }
        if (this.state === 'open' && this.queue.length === 0) {
            this.foundLocked += 1
            this.hold()
        }
        this.enqueue(work)
        return 'queued'
    }

    /**
     * Handles `work` now, whatever the database: for an event whose whole meaning is lost by being kept
     * (socket/handledNow.ts). Should it write after all and meet the lock, it is kept to be done again, as any event is.
     */
    runNow(work: GatedWork): 'ran' | 'queued' {
        if (!this.enabled) {
            work.invoke()
            return 'ran'
        }
        return this.perform(work) ? 'ran' : 'queued'
    }

    /**
     * Runs `fn`, which is not an event to be done again — a periodic task's tick, a frame of a relay socket — and
     * keeps a lock error from going further: the database is asked again from now on, and what `fn` could not do is
     * left to its next tick or its caller. Anything else `fn` throws is thrown on, as it would have been.
     */
    guard<T>(name: string, fn: () => T): T | undefined {
        if (!this.enabled) return fn()
        this.setBusyTimeout(Math.min(this.busyTimeoutMs, DISPATCH_BUSY_TIMEOUT_MS))
        try {
            return fn()
        } catch (error) {
            if (!isLockError(error)) throw error
            this.logOnce(`[STORE] ${name}: ${lockCode(error)} — the database is in another process's hands; left for later`)
            this.lockGotAway()
            return undefined
        } finally {
            this.setBusyTimeout(this.timeoutForState())
        }
    }

    /**
     * Told by the hub's last line of defence (`lockSafetyNet`) of a lock error nothing caught. The statement that
     * failed is over; a transaction it was in is rolled back, so that nothing goes on inside one that can no longer
     * be written to. What the hub was doing for that event is lost — the one thing in all of this that is.
     */
    noteEscape(error: unknown): void {
        this.escapes += 1
        this.lockGotAway(lockCode(error))
    }

    /** Nothing more is dispatched and no timer is left: the hub is stopping. */
    stop(): void {
        this.clearAllTimers()
        this.queue.length = 0
        this.queuedBytes = 0
        this.perKey.clear()
        // The wait is put back if the gate had changed it; a gate that never held left it alone.
        if (this.appliedBusyTimeout !== null) this.setBusyTimeout(BUSY_TIMEOUT_MS)
        this.state = 'open'
    }

    /**
     * Every listener a socket registers from now on is handled through the gate, with the socket as `this` and its
     * arguments as they came. (The hub's sockets only ever use `on`.) An event `handledNow` says yes to is handled at
     * once, lock or no lock (`runNow`); every other waits for the database as before.
     */
    wrapSocketListeners<S extends { on: (...args: never[]) => unknown }>(socket: S, label: string, key: string, handledNow?: (event: string) => boolean): void {
        if (!this.enabled) return
        const on = socket.on.bind(socket) as unknown as (event: string, ...listeners: unknown[]) => unknown
        socket.on = ((event: string, ...listeners: unknown[]) => {
            for (const listener of listeners) {
                if (typeof listener !== 'function') continue
                const argsOf = (args: unknown[]): { size: () => number; invoke: () => void } => ({
                    size: () => roughSize(args[0]),
                    invoke: () => (listener as (...args: unknown[]) => void).apply(socket, args),
                })
                on(event, (...args: unknown[]) => {
                    const work = argsOf(args)
                    const gated: GatedWork = { name: `${label}:${String(event)}`, key, size: work.size, invoke: work.invoke }
                    if (handledNow?.(String(event))) this.runNow(gated)
                    else this.run(gated)
                })
            }
            return socket
        }) as typeof socket.on
    }

    // ---- inside

    /** Does the work; a lock error puts it back at the head of the queue, to be done again. Says whether it was done. */
    private perform(work: GatedWork): boolean {
        this.setBusyTimeout(Math.min(this.busyTimeoutMs, DISPATCH_BUSY_TIMEOUT_MS))
        try {
            work.invoke()
            return true
        } catch (error) {
            if (!isLockError(error)) throw error
            this.redone += 1
            this.foundLocked += 1
            this.lockGotAway(lockCode(error))
            this.enqueue(work, true)
            return false
        } finally {
            this.setBusyTimeout(this.timeoutForState())
        }
    }

    /** The wait the state asks of the connection. */
    private timeoutForState(): number {
        if (this.state === 'paused') return PAUSED_BUSY_TIMEOUT_MS
        if (this.state === 'hesitating') return HESITATING_BUSY_TIMEOUT_MS
        return BUSY_TIMEOUT_MS
    }

    private enqueue(work: GatedWork, atHead = false): void {
        if (atHead) this.queue.unshift(work)
        else this.queue.push(work)
        const size = typeof work.size === 'number' ? work.size : (work.size = work.size())
        this.queuedBytes += size
        if (work.key !== undefined) this.perKey.set(work.key, (this.perKey.get(work.key) ?? 0) + 1)
        // The caps: the oldest go first, and are counted. What was just put in — a thing to be done again included — is never among them.
        const keptIndex = atHead ? 0 : this.queue.length - 1
        while (this.queue.length > 1 && (this.queue.length > QUEUE_MAX_ITEMS || this.queuedBytes > QUEUE_MAX_BYTES)) {
            const oldest = this.queue.findIndex((_, index) => index !== keptIndex)
            if (oldest < 0) break
            this.dropAt(oldest)
        }
        while (work.key !== undefined && (this.perKey.get(work.key) ?? 0) > QUEUE_MAX_PER_KEY) {
            const oldestOfKey = this.queue.findIndex((queued, index) => index !== keptIndex && queued.key === work.key)
            if (oldestOfKey < 0) break
            this.dropAt(oldestOfKey)
        }
    }

    private dropAt(index: number): void {
        const [gone] = this.queue.splice(index, 1)
        if (!gone) return
        this.queuedBytes -= typeof gone.size === 'number' ? gone.size : 0
        if (gone.key !== undefined) {
            const left = (this.perKey.get(gone.key) ?? 1) - 1
            if (left > 0) this.perKey.set(gone.key, left)
            else this.perKey.delete(gone.key)
        }
        this.dropped += 1
    }

    /** Asks whether the database can be written right now, without waiting. The answer is good for `PROBE_CACHE_MS`. */
    private probe(): boolean {
        const now = this.now()
        if (now - this.probeAnswerAt < PROBE_CACHE_MS) return this.probeAnswer
        this.probeAnswerAt = now
        this.probeAnswer = this.askDatabase()
        return this.probeAnswer
    }

    private askDatabase(): boolean {
        // The wait is off for the two words of the probe, and back to what the state asks once it is said.
        this.setBusyTimeout(0)
        let began = false
        try {
            // Two statements, not one string of two: given as one, a busy BEGIN is reported by the COMMIT after it ("cannot commit — no transaction is active"), and the code is lost.
            this.db.exec('BEGIN IMMEDIATE')
            began = true
        } catch (error) {
            if (isLockError(error)) return false
            // Not about a lock (a transaction of the hub's own is open, say): nothing here is the wiser; let the work through.
            return true
        } finally {
            this.setBusyTimeout(this.busyTimeoutMs)
        }
        try {
            if (began) this.db.exec('COMMIT')
        } catch {
            // An empty transaction that cannot be committed is not a lock; let the work through.
            try {
                this.db.exec('ROLLBACK')
            } catch {
                // nothing began
            }
        }
        return true
    }

    private setBusyTimeout(ms: number): void {
        if (this.appliedBusyTimeout === ms) return
        this.db.exec(`PRAGMA busy_timeout = ${ms}`)
        this.appliedBusyTimeout = ms
        if (ms !== 0) this.busyTimeoutMs = ms
    }

    private rollbackIfInsideTransaction(): void {
        if (!this.db.inTransaction) return
        try {
            this.db.exec('ROLLBACK')
        } catch {
            // already out of it
        }
    }

    /** The database is (or was just now) in another process's hands: nothing is handled until it answers. */
    private hold(): void {
        this.probeAnswerAt = Number.NEGATIVE_INFINITY
        if (!this.enabled || this.state !== 'open') return
        this.state = 'hesitating'
        this.hesitatingSince = this.now()
        this.firstCode = ''
        this.setBusyTimeout(HESITATING_BUSY_TIMEOUT_MS)
        this.pollIn(HESITATION_POLL_MS)
    }

    private lockGotAway(code = 'SQLITE_BUSY'): void {
        this.probeAnswerAt = Number.NEGATIVE_INFINITY
        this.rollbackIfInsideTransaction()
        this.hold()
        if (this.state === 'hesitating' && !this.firstCode) this.firstCode = code
    }

    private pollIn(ms: number): void {
        // Only the asking is replaced: what is to be said while the pause lasts stays.
        if (this.timer !== null) this.clearTimer(this.timer)
        this.timer = this.setTimer(() => {
            this.timer = null
            this.poll()
        }, ms)
    }

    private poll(): void {
        if (this.state === 'open') return
        if (this.probe()) {
            this.resume()
            return
        }
        if (this.state === 'hesitating') {
            if (this.now() - this.hesitatingSince < HESITATION_MS) {
                this.pollIn(HESITATION_POLL_MS)
                return
            }
            this.enterPaused()
            return
        }
        if (this.now() - this.pausedAt < FLAPPING_WINDOW_MS) {
            this.pollIn(FLAPPING_POLL_MS)
            return
        }
        this.pollIn(this.nextAskIn())
        this.ladder += 1
    }

    private enterPaused(): void {
        this.state = 'paused'
        this.pausedAt = this.now()
        // Paused again soon after it was last open: the asking stays as rare as it had become; after a long quiet, it starts over.
        if (!(this.openedAt !== Number.NEGATIVE_INFINITY && this.pausedAt - this.openedAt < LADDER_RESET_MS)) this.ladder = 0
        this.setBusyTimeout(PAUSED_BUSY_TIMEOUT_MS)
        this.replayed = 0
        this.announced = false
        this.announceTimers.push(this.setTimer(() => this.announce(), ANNOUNCE_PAUSE_MS))
        for (const age of ANNOUNCE_AT_MS) this.announceTimers.push(this.setTimer(() => this.announce(age), age))
        // Asked for often at first (see FLAPPING_POLL_MS); the ladder goes on from where it is once that is over.
        this.pollIn(FLAPPING_POLL_MS)
    }

    /** How long until the database is asked again while paused: the next step of the ladder, never more than five seconds. */
    private nextAskIn(): number {
        return Math.min(PAUSE_POLL_LIMIT_MS, PAUSE_POLL_MS[Math.min(this.ladder, PAUSE_POLL_MS.length - 1)]!)
    }

    private announce(age?: number): void {
        if (this.state !== 'paused') return
        if (!this.announced) {
            if (age !== undefined) return
            this.announced = true
            this.pauses += 1
            const shorter = this.shortPauses ? `; ${this.shortPauses} shorter pause(s) since the last line` : ''
            this.shortPauses = 0
            this.log(`[STORE] database is locked by another process (${this.firstCode || 'SQLITE_BUSY'}): writes paused${this.escapes ? `, after ${this.escapes} lock error(s) nothing caught` : ''}; ${this.queue.length} event(s) waiting${this.sinceLastLine()}${shorter}`)
            return
        }
        if (age === undefined) return
        this.log(`[STORE] database still locked by another process after ${Math.round(age / 1000)} s: ${this.queue.length} event(s) waiting${this.sinceLastLine()}`)
    }

    /** `, N done again after a lock error, M dropped` — what happened since the last line said; nothing when nothing did. */
    private sinceLastLine(): string {
        const redone = this.redone - this.reported.redone
        const dropped = this.dropped - this.reported.dropped
        this.reported = { redone: this.redone, dropped: this.dropped }
        const happened = [redone ? `${redone} done again after a lock error` : '', dropped ? `${dropped} dropped` : ''].filter(Boolean).join(', ')
        return happened ? `; since the last line: ${happened}` : ''
    }

    private resume(): void {
        const wasPaused = this.state === 'paused'
        const lasted = this.now() - (wasPaused ? this.pausedAt : this.hesitatingSince)
        const wasAnnounced = wasPaused && this.announced
        this.clearAllTimers()
        this.state = 'open'
        this.openedAt = this.now()
        this.setBusyTimeout(BUSY_TIMEOUT_MS)
        this.flush()
        if (!wasPaused || !wasAnnounced) {
            // Over before anything was said: counted, and said with the next line — unless something was dropped, which is said at once.
            this.shortPauses += 1
            const dropped = this.sinceLastLine()
            if (dropped) this.log(`[STORE] database in another process's hands for ${Math.round(lasted / 1000)} s${dropped}`)
            this.noteShortPause(lasted)
            return
        }
        this.announced = false
        this.log(`[STORE] database writable again after ${Math.round(lasted / 1000)} s; ${this.replayed} event(s) let through${this.sinceLastLine()}`)
    }

    /** A shorter pause that is over: one of a series, or one alone. Said of once the series has taken ten seconds in all, and again for every ten more. */
    private noteShortPause(lasted: number): void {
        const now = this.now()
        if (this.episode.since === 0 || now - this.episode.endedAt > EPISODE_GAP_MS) {
            this.episode = { since: now - lasted, endedAt: now, pauses: 0, heldMs: 0, saidMs: 0 }
        }
        this.episode.pauses += 1
        this.episode.heldMs += lasted
        this.episode.endedAt = now
        if (this.episode.heldMs - this.episode.saidMs < EPISODE_SAY_MS) return
        this.episode.saidMs = this.episode.heldMs
        const tenths = (ms: number): string => `${(Math.round(ms / 100) / 10).toFixed(1)} s`
        this.log(`[STORE] the database keeps being taken by another process: ${this.episode.pauses} shorter pause(s), ${tenths(this.episode.heldMs)} in all over the last ${tenths(now - this.episode.since)}; writes wait for each and go on between`)
    }

    /** Handles what waited, in the order it came, for as long as the database takes it. */
    private flush(): void {
        if (this.flushing) return
        this.flushing = true
        try {
            this.letThrough()
        } finally {
            this.flushing = false
        }
    }

    private letThrough(): void {
        while (this.state === 'open' && this.queue.length > 0) {
            if (!this.probe()) {
                this.foundLocked += 1
                this.hold()
                return
            }
            const work = this.queue.shift()!
            this.queuedBytes -= typeof work.size === 'number' ? work.size : 0
            if (work.key !== undefined) {
                const left = (this.perKey.get(work.key) ?? 1) - 1
                if (left > 0) this.perKey.set(work.key, left)
                else this.perKey.delete(work.key)
            }
            if (!this.perform(work)) return
            this.replayed += 1
        }
    }

    private clearAllTimers(): void {
        if (this.timer !== null) {
            this.clearTimer(this.timer)
            this.timer = null
        }
        for (const timer of this.announceTimers) this.clearTimer(timer)
        this.announceTimers = []
    }

    private saidRecently = new Map<string, number>()

    private logOnce(line: string): void {
        const now = this.now()
        const last = this.saidRecently.get(line) ?? Number.NEGATIVE_INFINITY
        if (now - last < 60_000) return
        this.saidRecently.set(line, now)
        this.log(line)
    }
}

/** What an event's first argument takes in memory, roughly: for the queue's cap, so a guess will do. */
function roughSize(value: unknown): number {
    if (typeof value === 'string') return value.length * 2
    if (value === undefined || value === null || typeof value !== 'object') return 16
    try {
        return JSON.stringify(value).length * 2
    } catch {
        return 1024
    }
}
