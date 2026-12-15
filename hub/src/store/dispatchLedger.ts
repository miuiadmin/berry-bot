import type { Database } from 'bun:sqlite'

import { readHubEnv } from '../config/environment'
import { prepareCached } from './statementCache'
import { isLockError } from './lockError'

/** The ledger row's identity: who ran the command, where, and under which idempotency key. */
export type CommandKey = {
    namespace: string
    userId: number
    sessionId: string
    commandId: string
}

/** Terminal retention only. Unresolved claims keep their evidence. */
export const COMMAND_DISPATCH_TTL_MS = 7 * 24 * 60 * 60_000

/**
 * Dispatch-reference ledger: the durable link from a claimed command to the
 * message row its execution was to produce or act on. The command ledger
 * itself never stores the request — it proves only what the Hub did with a
 * key — so recovery evidence needs this separate, minimal record: `send`
 * references the localId the client committed, queue operations reference
 * the messageId they targeted. It is written once, next to the claim, before
 * any execution; a crash between claim and finish therefore still leaves the
 * probe key behind. Reads join `sessions(id, namespace)` so a reference is
 * served only while its session still belongs to that namespace, mirroring
 * the command ledger's discipline.
 */

/** How many newly recorded references between opportunistic prunes. */
export const COMMAND_DISPATCH_AUTO_PRUNE_EVERY = 64

/** How many expired rows one `pruneExpired` call removes at most. */
export const COMMAND_DISPATCH_PRUNE_BATCH = 500

/** Reference text is capped like the ledger's key fields; longer is a caller bug. */
const MAX_TEXT_LENGTH = 1024

export const COMMAND_DISPATCH_TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS command_dispatch (
        namespace TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        command_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        reference TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, user_id, session_id, command_id),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_command_dispatch_recorded
        ON command_dispatch(recorded_at);
    CREATE INDEX IF NOT EXISTS idx_command_dispatch_target
        ON command_dispatch(session_id, kind, reference);
    -- Same guard as the command ledger: an external writer may not have
    -- enabled foreign_keys, and a fresh session under a reused id must never
    -- inherit the old session's dispatch references.
    CREATE TRIGGER IF NOT EXISTS command_dispatch_new_session AFTER INSERT ON sessions
    BEGIN
        DELETE FROM command_dispatch WHERE session_id = NEW.id;
    END;
`

type DbDispatchRow = {
    namespace: string
    user_id: number
    session_id: string
    command_id: string
    kind: string
    reference: string
    recorded_at: number
}

function checkKey(key: CommandKey): void {
    checkText('namespace', key.namespace)
    checkText('sessionId', key.sessionId)
    checkText('commandId', key.commandId)
    if (!Number.isSafeInteger(key.userId)) throw new TypeError('command dispatch: userId must be a safe integer')
}

function checkText(name: string, value: string): void {
    if (typeof value !== 'string' || value.length === 0) throw new TypeError(`command dispatch: ${name} must be a non-empty string`)
    if (value.length > MAX_TEXT_LENGTH) throw new TypeError(`command dispatch: ${name} is longer than ${MAX_TEXT_LENGTH} characters`)
}

export class CommandDispatchStore {
    private readonly db: Database
    /** `BERRY_COMMAND_LEDGER=0`: nothing is recorded; reads stay. */
    readonly disabled: boolean
    private readonly autoPruneEvery: number
    private recordsSincePrune = 0

    constructor(db: Database, options?: { disabled?: boolean; autoPruneEvery?: number }) {
        this.db = db
        this.disabled = options?.disabled ?? (readHubEnv('BERRY_COMMAND_LEDGER') === '0')
        this.autoPruneEvery = Math.max(1, options?.autoPruneEvery ?? COMMAND_DISPATCH_AUTO_PRUNE_EVERY)
    }

    /**
     * Remember the message-row reference a claimed command acts on, before
     * execution. Write-once per key: a re-claim of the same command carries
     * the same fingerprint and therefore the same reference, so an existing
     * row is left as it is. Lazy install: only a record for a live session
     * creates the table.
     */
    record(key: CommandKey, kind: string, reference: string, now: number = Date.now()): void {
        checkKey(key)
        checkText('kind', kind)
        checkText('reference', reference)
        if (this.disabled) return
        this.write(() => {
            if (!this.sessionExists(key)) return
            if (!this.hasTable()) this.db.exec(COMMAND_DISPATCH_TABLE_SQL)
            const inserted = prepareCached(this.db,
                `INSERT OR IGNORE INTO command_dispatch
                    (namespace, user_id, session_id, command_id, kind, reference, recorded_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).run(key.namespace, key.userId, key.sessionId, key.commandId, kind, reference, now)
            if (!inserted.changes && this.reference(key, kind, now) !== reference) {
                throw new Error('command dispatch: reference was not recorded')
            }
        })
        if (!this.db.inTransaction) this.autoPrune(now)
    }

    /**
     * The recorded reference for a key, read-only; null when nothing was
     * recorded, the kind differs, or the session is gone from its namespace.
     * Never installs or writes; works while disabled.
     */
    reference(key: CommandKey, kind?: string, now: number = Date.now()): string | null {
        checkKey(key)
        if (kind !== undefined) checkText('kind', kind)
        if (!this.hasTable()) return null
        const row = this.select(key, now)
        if (!row) return null
        if (kind !== undefined && row.kind !== kind) return null
        return row.reference
    }

    /**
     * Remove references past their TTL, at most `maxRows`, oldest first.
     * Never installs the table. The command ledger's own prune calls this
     * with the same clock so the two tables age together.
     */
    pruneExpired(now: number = Date.now(), maxRows: number = COMMAND_DISPATCH_PRUNE_BATCH): number {
        if (this.disabled || !this.hasTable()) return 0
        const result = prepareCached(this.db,
            `DELETE FROM command_dispatch WHERE rowid IN (
                 SELECT rowid FROM command_dispatch d WHERE recorded_at < ?
                 AND NOT (${this.retainedClaim(1)}) ORDER BY recorded_at LIMIT ?
             )`
        ).run(now - COMMAND_DISPATCH_TTL_MS, Math.max(0, Math.floor(maxRows)))
        return result.changes
    }

    /** Create the table and index if absent — the pre-warm for `BERRY_COMMAND_LEDGER=1`. */
    ensureInstalled(): void {
        if (this.disabled || this.hasTable()) return
        this.write(() => {
            if (!this.hasTable()) this.db.exec(COMMAND_DISPATCH_TABLE_SQL)
        })
    }

    /** Called within the claim/release transaction, including for pre-upgrade orphan references. */
    forget(key: CommandKey): void {
        if (this.disabled || !this.hasTable()) return
        prepareCached(this.db, `DELETE FROM command_dispatch
            WHERE namespace = ? AND user_id = ? AND session_id = ? AND command_id = ?`
        ).run(key.namespace, key.userId, key.sessionId, key.commandId)
    }

    /** A second command id must not cause a second emit for the same local message. */
    sendReserved(key: CommandKey, reference: string): boolean {
        if (!this.hasTable() || !this.ledgerExists()) return false
        return prepareCached(this.db, `SELECT 1 FROM command_dispatch d
            JOIN command_ledger l USING (namespace, user_id, session_id, command_id, kind)
            WHERE d.namespace = ? AND d.session_id = ? AND d.kind = 'send' AND d.reference = ? LIMIT 1`
        ).get(key.namespace, key.sessionId, reference) !== null
    }

    private ledgerExists(): boolean {
        return prepareCached(this.db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='command_ledger'").get() !== null
    }

    private retainedClaim(cutoffParameter: 1 | 5): string {
        // Without a command table, only the reference timestamp governs retention.
        if (!this.ledgerExists()) return '0'
        return `EXISTS (SELECT 1 FROM command_ledger l
            WHERE l.namespace = d.namespace AND l.user_id = d.user_id AND l.session_id = d.session_id
              AND l.command_id = d.command_id AND l.kind = d.kind
              AND (l.state IN ('pending', 'unknown') OR l.updated_at >= ?${cutoffParameter}))`
    }

    /** Every so many new records, expired rows go — opportunistically, never in the record's way. */
    private autoPrune(now: number): void {
        this.recordsSincePrune += 1
        if (this.recordsSincePrune < this.autoPruneEvery) return
        this.recordsSincePrune = 0
        try {
            this.pruneExpired(now)
        } catch (error) {
            if (!isLockError(error)) throw error
        }
    }

    /** The row, only while its session still exists in the row's namespace. */
    private select(key: CommandKey, now: number): DbDispatchRow | null {
        const row = prepareCached(this.db,
            `SELECT d.namespace, d.user_id, d.session_id, d.command_id, d.kind, d.reference, d.recorded_at
             FROM command_dispatch d
             JOIN sessions s ON s.id = d.session_id AND s.namespace = d.namespace
             WHERE d.namespace = ? AND d.user_id = ? AND d.session_id = ? AND d.command_id = ?
               AND (d.recorded_at >= ? OR ${this.retainedClaim(5)})`
        ).get(key.namespace, key.userId, key.sessionId, key.commandId, now - COMMAND_DISPATCH_TTL_MS) as DbDispatchRow | null
        return row
    }

    private sessionExists(key: CommandKey): boolean {
        return prepareCached(this.db,
            'SELECT 1 FROM sessions WHERE id = ? AND namespace = ? LIMIT 1'
        ).get(key.sessionId, key.namespace) !== null
    }

    hasTable(): boolean {
        return prepareCached(this.db,
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'command_dispatch' LIMIT 1"
        ).get() !== null
    }

    /** One short write transaction; a caller's own transaction is joined instead of nested. */
    private write<T>(fn: () => T): T {
        if (this.db.inTransaction) return fn()
        this.db.exec('BEGIN IMMEDIATE')
        try {
            const result = fn()
            this.db.exec('COMMIT')
            return result
        } catch (error) {
            try {
                this.db.exec('ROLLBACK')
            } catch {
                // already out of it
            }
            throw error
        }
    }
}
