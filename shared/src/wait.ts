/**
 * A wait, written down: what is being waited for, when the wait ends, and what happens when it does.
 *
 * Every recurrence in 0.2.9 → 0.2.25 was a wait that did not say one of those three things — a gate entry that blocked
 * until the process restarted, an "accepted" install with no end, a follow-up whose clock only started when the other
 * side showed up. Naming the three parts in a type means a new wait cannot be written without answering them, and the
 * places that decide "has this expired?" ask this module instead of comparing numbers of their own.
 */
export type WaitExpiry =
    /** Try again (the caller decides how many times). */
    | 'retry'
    /** Close the matter: settle the row, release the task, stop asking. */
    | 'settle'
    /** It is a person's turn: say so, visibly. */
    | 'attention'

export type Wait = {
    /** Where the wait comes from, for a log line or a UI sentence (`auto-upgrade`, `upgrade-gate`, `task:prompt`). */
    source: string
    /** Epoch milliseconds. Never `Infinity`: see `check:pitfalls`' `no-infinite-wait`. */
    deadlineAt: number
    /** What the owner does when the deadline passes. */
    onExpiry: WaitExpiry
}

export function waitUntil(source: string, deadlineAt: number, onExpiry: WaitExpiry): Wait {
    if (!Number.isFinite(deadlineAt)) {
        throw new Error(`wait: ${source} has no deadline (${deadlineAt})`)
    }
    return { source, deadlineAt, onExpiry }
}

export function waitExpired(wait: Wait, now: number): boolean {
    return now >= wait.deadlineAt
}

export function waitRemainingMs(wait: Wait, now: number): number {
    return Math.max(0, wait.deadlineAt - now)
}

/**
 * Is this wait still blocking at `now`? `undefined` is "no wait" — not blocking. The one question every read site asks,
 * so no caller has to remember whether a deadline means `<` or `<=`.
 */
export function waitBlocks(wait: Wait | undefined | null, now: number): boolean {
    return wait !== undefined && wait !== null && now < wait.deadlineAt
}

/** A wait that ends `ms` from `now` — the constructor for the common "blocked for the next N minutes" case. */
export function waitFor(source: string, ms: number, now: number, onExpiry: WaitExpiry = 'retry'): Wait {
    return waitUntil(source, now + ms, onExpiry)
}

/**
 * The same rule for a deadline that is stored rather than carried: a SQL row's `deadline_at`, a protocol field. It exists
 * so "has this passed?" has one spelling whether the number came from a `Wait` or from a row.
 */
export function deadlinePassed(deadlineAt: number, now: number): boolean {
    return now >= deadlineAt
}

/**
 * A cache entry's lifetime. Not a wait — nobody is *waiting* for the entry to expire, it is merely stale after — but the
 * same discipline applies: it has a source and an end, and no entry lives forever.
 */
export type Ttl = { source: string; expiresAt: number }

export function ttlUntil(source: string, ms: number, now: number): Ttl {
    if (!Number.isFinite(ms) || ms < 0) throw new Error(`ttl: ${source} has no bound (${ms})`)
    return { source, expiresAt: now + ms }
}

export function ttlExpired(ttl: Ttl | undefined | null, now: number): boolean {
    return ttl === undefined || ttl === null || now >= ttl.expiresAt
}

/** One line for a log: `auto-upgrade wait ends in 15m (retry)`. */
export function describeWait(wait: Wait, now: number): string {
    const remaining = waitRemainingMs(wait, now)
    const minutes = Math.round(remaining / 60_000)
    const left = remaining < 60_000 ? `${Math.round(remaining / 1000)}s` : `${minutes}m`
    return `${wait.source} wait ends in ${left} (${wait.onExpiry})`
}
