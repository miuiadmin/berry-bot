import type { WriteGate } from './writeGate'
import { isLockError, lockCode } from './lockError'

/**
 * The hub's last line of defence against a lock error: `uncaughtException` and `unhandledRejection` on the process.
 *
 * The write gate keeps lock errors from happening where it can and catches those that happen where it is. The hub
 * has other code that writes — a route, a timer, something started before the gate — and in a lock error that
 * nothing caught, the hub used to die: the process exited with code 1, systemd started it again, and it died
 * again, for as long as another process held the database (seventeen times in four minutes one night, ten in two
 * another).
 *
 * An error about a lock is not a reason to die. The statement that failed is over, nothing is half-written (a
 * transaction it was in is rolled back), and the same work goes through once the database can be written. So it is
 * written down, the gate is told — nothing more is handled until the database answers — and the hub goes on. What
 * was being done for the event that raised it is lost: the one thing in all of this that is.
 *
 * Anything else that nothing catches still ends the hub, as it always did. And if lock errors keep escaping —
 * `ESCAPES_BEFORE_GIVING_UP` in `ESCAPE_WINDOW_MS` — the gate is not doing its job, and the hub exits for systemd to
 * start it again: the same limit as before, reached no sooner. systemd's own limit on starting the hub is set to
 * match (the drop-in in the deploy tooling), so that a hub that has to be started that often is.
 */

export const ESCAPES_BEFORE_GIVING_UP = 20
export const ESCAPE_WINDOW_MS = 10 * 60_000

export interface LockSafetyNetDeps {
    /** Default: `console.warn`. */
    log?: (line: string) => void
    /** Default: `process.exit`. */
    exit?: (code: number) => never
    /** Default: `console.error`, as the hub's own end of an uncaught error always looked. */
    report?: (error: unknown) => void
    now?: () => number
    maxEscapes?: number
    windowMs?: number
}

/** Installs the net; returns what takes it out again. */
export function installLockSafetyNet(gate: Pick<WriteGate, 'noteEscape'>, deps: LockSafetyNetDeps = {}): () => void {
    const log = deps.log ?? ((line) => console.warn(line))
    const exit = deps.exit ?? ((code) => process.exit(code) as never)
    const report = deps.report ?? ((error) => console.error(error))
    const now = deps.now ?? (() => Date.now())
    const maxEscapes = deps.maxEscapes ?? ESCAPES_BEFORE_GIVING_UP
    const windowMs = deps.windowMs ?? ESCAPE_WINDOW_MS
    const escapes: number[] = []

    const nothingCaught = (error: unknown, how: string): void => {
        if (!isLockError(error)) {
            log(`[STORE] an error nothing caught, and not about a lock (${how}): exiting, as the hub always did`)
            report(error)
            exit(1)
        }
        const at = now()
        escapes.push(at)
        while (escapes.length > 0 && at - escapes[0]! > windowMs) escapes.shift()
        if (escapes.length >= maxEscapes) {
            log(`[STORE] ${escapes.length} lock errors in the last ${Math.round(windowMs / 1000)} s escaped even the write gate (${lockCode(error)}, ${how}): exiting, for the hub to be started again`)
            exit(1)
        }
        log(`[STORE] a lock error nothing caught (${lockCode(error)}, ${how}); the hub goes on — ${escapes.length} in the last ${Math.round(windowMs / 1000)} s, ${maxEscapes} is the limit`)
        gate.noteEscape(error)
    }

    const onUncaught = (error: unknown): void => {
        try {
            nothingCaught(error, 'uncaughtException')
        } catch (failure) {
            // The net itself failed: nothing is left to hold the hub up.
            log(`[STORE] the lock safety net failed (${String(failure)}): exiting`)
            exit(1)
        }
    }
    const onUnhandled = (reason: unknown): void => {
        try {
            nothingCaught(reason, 'unhandledRejection')
        } catch (failure) {
            log(`[STORE] the lock safety net failed (${String(failure)}): exiting`)
            exit(1)
        }
    }
    process.on('uncaughtException', onUncaught)
    process.on('unhandledRejection', onUnhandled)
    return () => {
        process.off('uncaughtException', onUncaught)
        process.off('unhandledRejection', onUnhandled)
    }
}
