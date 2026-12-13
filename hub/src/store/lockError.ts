/**
 * Whether an error is SQLite saying that the database is in another process's hands right now — a maintenance
 * job's transaction, a checkpoint, the recovery of a WAL — rather than anything wrong with the statement itself.
 * Such an error says nothing about the hub's own work: the same statement goes through once the other process
 * lets go.
 */
export function isLockError(error: unknown): boolean {
    const code = (error as { code?: unknown } | null)?.code
    if (typeof code === 'string') return code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED')
    // The same thing said in words, by a layer that kept the message and dropped the code.
    return saysLocked(String((error as { message?: unknown } | null)?.message ?? ''))
}

/**
 * For a `catch` that turns what was thrown into a plain answer — `false`, `{ result: 'error' }` — so that nothing of the
 * statement's own failure goes further. An error about a lock is not the statement's failure: the database is in another
 * process's hands right now, and the same statement goes through once it lets go. Turned into a plain answer, it would be
 * a write silently not written (an event the write gate believes handled, a route answering 500 for what is a moment's
 * waiting); so it is given back as it is.
 */
export function rethrowIfLockError(error: unknown): void {
    if (isLockError(error)) throw error
}

/** The SQLite code of an error, as the log names it: `SQLITE_BUSY_SNAPSHOT`; `unknown` when it has none. */
export function lockCode(error: unknown): string {
    const code = (error as { code?: unknown } | null)?.code
    return typeof code === 'string' ? code : 'unknown'
}

/**
 * Whether a text — the message of an error, the body of an answer — is SQLite saying that the database is in
 * another process's hands: the words for `SQLITE_BUSY`, `SQLITE_BUSY_SNAPSHOT`, `SQLITE_BUSY_RECOVERY` and
 * `SQLITE_LOCKED` are all some form of "database is locked".
 */
export function saysLocked(text: string): boolean {
    return /database (?:table )?is locked/i.test(text)
}
