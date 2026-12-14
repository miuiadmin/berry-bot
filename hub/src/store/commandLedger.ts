import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'

import { readHubEnv } from '../config/environment'
import { prepareCached } from './statementCache'
import { decodeMessageContent } from './contentCodec'
import { safeJsonParse } from './json'
import { isLockError } from './lockError'
import { COMMAND_DISPATCH_TTL_MS, CommandDispatchStore, type CommandKey } from './dispatchLedger'

/**
 * Command idempotency ledger: one execution per command key
 * (namespace/userId/sessionId/commandId), decided by the table's PRIMARY KEY
 * inside one short `BEGIN IMMEDIATE` transaction, so retries, other
 * connections and restarts cannot run a command twice. Only kind,
 * fingerprint, state and a bounded response are stored — never the request.
 * Rows join `sessions(id, namespace)` on every read, so a record is served,
 * finished or claimed only while its session still belongs to that namespace.
 */

export type { CommandKey } from './dispatchLedger'

/** What the ledger knows about one command: how it was classified, and what came of it. */
export type LedgerEntry = {
    kind: string
    state: 'pending' | 'completed' | 'failed' | 'unknown'
    /** The recorded response status; 0 while none was recorded (pending/unknown). */
    status: number
    /** The recorded response body (bounded, never the request); null while none was recorded. */
    body: Record<string, unknown> | null
}

/** What `claim` says: run it, replay it, refuse the reuse, or nothing is recordable. */
export type CommandClaimResult =
    | { type: 'claimed'; owner: string }
    | { type: 'existing'; entry: LedgerEntry }
    | { type: 'conflict' }
    | { type: 'missing' }

/** What a no-write `peek` says: nothing there, a replay, or a reused key. */
export type CommandPeekResult =
    | { type: 'absent' }
    | { type: 'match'; entry: LedgerEntry }
    | { type: 'conflict' }

/** A pending claim older than this is read as `unknown`; the row stays `pending` so its owner may still finish late. */
export const PENDING_UNKNOWN_MS = 2 * 60_000

/** How long a terminal command's record lives from its last update; after that it may be pruned. */
export const COMMAND_LEDGER_TTL_MS = COMMAND_DISPATCH_TTL_MS

/** The most response body (serialized JSON, UTF-8 bytes) one entry may record. */
export const COMMAND_LEDGER_MAX_BODY_BYTES = 16 * 1024

/** How many expired rows one `pruneExpired` call removes at most. */
export const COMMAND_LEDGER_PRUNE_BATCH = 500

/** How many newly claimed commands between opportunistic prunes. */
export const COMMAND_LEDGER_AUTO_PRUNE_EVERY = 64

/** Text fields of a key or command are capped at this length; longer is a caller bug. */
const MAX_TEXT_LENGTH = 1024

export const COMMAND_LEDGER_TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS command_ledger (
        namespace TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        command_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        state TEXT NOT NULL,
        owner TEXT NOT NULL,
        status INTEGER,
        body_json TEXT,
        created_at INTEGER NOT NULL,
        claimed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, user_id, session_id, command_id),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_command_ledger_updated
        ON command_ledger(updated_at);
    CREATE INDEX IF NOT EXISTS idx_command_ledger_session
        ON command_ledger(session_id);
    -- An external writer may not have enabled foreign_keys. A fresh session,
    -- even with an old id (including REPLACE), never inherits orphan receipts.
    CREATE TRIGGER IF NOT EXISTS command_ledger_new_session AFTER INSERT ON sessions
    BEGIN
        DELETE FROM command_ledger WHERE session_id = NEW.id;
    END;
`

type DbLedgerRow = {
    namespace: string
    user_id: number
    session_id: string
    command_id: string
    kind: string
    fingerprint: string
    state: string
    owner: string
    status: number | null
    body_json: string | null
    created_at: number
    claimed_at: number
    updated_at: number
}

const LEDGER_COLUMNS = 'namespace, user_id, session_id, command_id, kind, fingerprint, state, owner, status, body_json, created_at, claimed_at, updated_at'
const QUALIFIED_COLUMNS = LEDGER_COLUMNS.split(', ').map((column) => `l.${column}`).join(', ')

/** Whether `body` is storable as one entry's response: null, or an object whose JSON fits the cap. */
export function fitsCommandLedgerBody(body: Record<string, unknown> | null): boolean {
    return serializeBody(body).ok
}

type SerializedBody = { ok: true; json: string | null } | { ok: false }

function serializeBody(body: Record<string, unknown> | null): SerializedBody {
    if (body === null) return { ok: true, json: null }
    if (typeof body !== 'object' || Array.isArray(body)) return { ok: false }
    let json: string
    try {
        json = JSON.stringify(body)
    } catch {
        return { ok: false }
    }
    if (json === undefined || Buffer.byteLength(json, 'utf8') > COMMAND_LEDGER_MAX_BODY_BYTES) return { ok: false }
    return { ok: true, json }
}

function parseBody(json: string | null): Record<string, unknown> | null {
    if (json === null) return null
    const parsed = safeJsonParse(json)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
    }
    return null
}

function toEntry(row: DbLedgerRow, now: number): LedgerEntry {
    const state = row.state === 'pending' && now - row.claimed_at > PENDING_UNKNOWN_MS
        ? 'unknown'
        : (row.state as LedgerEntry['state'])
    return { kind: row.kind, state, status: row.status ?? 0, body: parseBody(row.body_json) }
}

function checkKey(key: CommandKey): void {
    checkText('namespace', key.namespace)
    checkText('sessionId', key.sessionId)
    checkText('commandId', key.commandId)
    if (!Number.isSafeInteger(key.userId)) throw new TypeError('command ledger: userId must be a safe integer')
}

function checkText(name: string, value: string): void {
    if (typeof value !== 'string' || value.length === 0) throw new TypeError(`command ledger: ${name} must be a non-empty string`)
    if (value.length > MAX_TEXT_LENGTH) throw new TypeError(`command ledger: ${name} is longer than ${MAX_TEXT_LENGTH} characters`)
}

export class CommandLedgerStore {
    private readonly db: Database
    /** `BERRY_COMMAND_LEDGER=0`: no claims, finishes or releases; reads stay. */
    readonly disabled: boolean
    /**
     * The dispatch-reference ledger sharing this database (see
     * `dispatchLedger.ts`): what a claimed command was to act on, recorded
     * before execution so a crash between claim and finish leaves the
     * recovery probe its key. Disabled and enabled together with the ledger.
     */
    readonly dispatch: CommandDispatchStore
    private readonly autoPruneEvery: number
    private claimsSincePrune = 0

    constructor(db: Database, options?: { disabled?: boolean; autoPruneEvery?: number }) {
        this.db = db
        this.disabled = options?.disabled ?? (readHubEnv('BERRY_COMMAND_LEDGER') === '0')
        this.dispatch = new CommandDispatchStore(db, { disabled: this.disabled })
        this.autoPruneEvery = Math.max(1, options?.autoPruneEvery ?? COMMAND_LEDGER_AUTO_PRUNE_EVERY)
    }

    /**
     * Claim a command for execution. `claimed`: you are the executor; `owner`
     * is your persisted proof of ownership. `existing`: the same key, kind and
     * fingerprint are already recorded — the entry says what came of it
     * (pending in flight, unknown when nobody can say, completed/failed with
     * the response to serve); never re-claimed or preempted. `conflict`: the
     * key was reused for a different command. `missing`: nothing is
     * recordable — the ledger is disabled, or the key's session is gone from
     * its namespace.
     */
    claim(key: CommandKey, kind: string, fingerprint: string, now: number = Date.now(), reference?: string | null): CommandClaimResult {
        checkKey(key)
        checkText('kind', kind)
        checkText('fingerprint', fingerprint)
        if (this.disabled) return { type: 'missing' }
        const result = this.write<CommandClaimResult>(() => {
            if (!this.sessionExists(key)) return { type: 'missing' }
            // Lazy install: only a claim for a live session creates the table.
            if (!this.tableExists()) this.db.exec(COMMAND_LEDGER_TABLE_SQL)
            const row = this.select(key)
            if (row) return this.classify(row, kind, fingerprint, now)
            if (kind === 'send' && reference && (this.dispatch.sendReserved(key, reference)
                || prepareCached(this.db, 'SELECT 1 FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1')
                    .get(key.sessionId, reference))) return { type: 'conflict' }
            const owner = randomUUID()
            const inserted = prepareCached(this.db,
                `INSERT OR IGNORE INTO command_ledger
                    (${LEDGER_COLUMNS})
                 VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, ?, ?, ?)`
            ).run(key.namespace, key.userId, key.sessionId, key.commandId, kind, fingerprint, owner, now, now, now)
            if (inserted.changes > 0) {
                this.dispatch.forget(key)
                if (reference) this.dispatch.record(key, kind, reference, now)
                this.autoPrune(now)
                return { type: 'claimed', owner }
            }
            // The PRIMARY KEY is the atomic claim; a claim nested in a caller's
            // own transaction could still lose the race — settle it by the row.
            const raced = this.select(key)
            if (!raced) throw new Error('command ledger claim found no row after insert')
            return this.classify(raced, kind, fingerprint, now)
        })
        return result
    }

    /**
     * Record a command's outcome. True iff the row is still `pending`, its
     * persisted owner is `owner`, its session still belongs to the key's
     * namespace, the entry's kind matches the claim, and the body is null or
     * an object whose JSON fits the cap (store a reference in its place when
     * the response is larger; the row stays pending, so the same owner may
     * finish again with a smaller one). A late finish works after the claim
     * reads as `unknown`; a finished row is never overwritten.
     */
    finish(key: CommandKey, owner: string, entry: LedgerEntry, now: number = Date.now()): boolean {
        checkKey(key)
        checkText('owner', owner)
        if (this.disabled) return false
        if (entry.state !== 'completed' && entry.state !== 'failed' && entry.state !== 'unknown') return false
        if (!Number.isSafeInteger(entry.status)) return false
        const body = serializeBody(entry.body)
        if (!body.ok) return false
        if (!this.tableExists()) return false
        const result = prepareCached(this.db,
            `UPDATE command_ledger
             SET state = ?, status = ?, body_json = ?, updated_at = ?
             WHERE namespace = ? AND user_id = ? AND session_id = ? AND command_id = ?
               AND owner = ? AND kind = ? AND state = 'pending'
               AND EXISTS (SELECT 1 FROM sessions s
                           WHERE s.id = command_ledger.session_id
                             AND s.namespace = command_ledger.namespace)`
        ).run(entry.state, entry.status ?? 0, body.json, now,
            key.namespace, key.userId, key.sessionId, key.commandId, owner, entry.kind)
        return result.changes > 0
    }

    /** The recorded entry for a key, read-only; null when nothing is recorded or the session is gone from its namespace. Never installs or writes; works while disabled. */
    get(key: CommandKey, now: number = Date.now()): LedgerEntry | null {
        checkKey(key)
        const row = this.readRow(key)
        return row ? toEntry(row, now) : null
    }

    /**
     * Give a claimed command back, for a temporary error where the command
     * *definitely did not execute*. True iff the row is still `pending`, its
     * persisted owner is `owner`, and the claim is still inside its
     * `PENDING_UNKNOWN_MS` window — older already reads as `unknown`, and
     * releasing it would let the next claim re-run an uncertain command. A
     * released row is gone; the next claim starts fresh with a new owner.
     */
    release(key: CommandKey, owner: string, now: number = Date.now()): boolean {
        checkKey(key)
        checkText('owner', owner)
        if (this.disabled) return false
        if (!this.tableExists()) return false
        return this.write(() => {
            if (!this.sessionExists(key)) return false
            const result = prepareCached(this.db,
                `DELETE FROM command_ledger
                 WHERE namespace = ? AND user_id = ? AND session_id = ? AND command_id = ?
                   AND owner = ? AND state = 'pending' AND claimed_at >= ?`
            ).run(key.namespace, key.userId, key.sessionId, key.commandId, owner, now - PENDING_UNKNOWN_MS)
            if (!result.changes) return false
            this.dispatch.forget(key)
            return true
        })
    }

    /** One snapshot of the original claim and its exact message. Never match a server id or a successor session. */
    recoverSend(key: CommandKey, verify: (content: unknown, localId: string, scheduledAt: number | null, hash: string) => boolean,
        persist = false, now = Date.now()): LedgerEntry | null {
        checkKey(key)
        if (!this.tableExists() || !this.dispatch.hasTable()) return null
        const row = prepareCached(this.db, `SELECT l.owner, l.fingerprint, m.content, m.local_id, m.scheduled_at
            FROM command_ledger l JOIN sessions s ON s.id = l.session_id AND s.namespace = l.namespace
            JOIN command_dispatch d ON d.namespace = l.namespace AND d.user_id = l.user_id
                AND d.session_id = l.session_id AND d.command_id = l.command_id AND d.kind = l.kind
            JOIN messages m ON m.session_id = l.session_id AND m.local_id = d.reference
            WHERE l.namespace = ? AND l.user_id = ? AND l.session_id = ? AND l.command_id = ? AND l.kind = 'send'
              AND (l.state = 'unknown' OR (l.state = 'pending' AND l.claimed_at < ?))`
        ).get(key.namespace, key.userId, key.sessionId, key.commandId, now - PENDING_UNKNOWN_MS) as {
            owner: string; fingerprint: string; content: string | Uint8Array; local_id: string; scheduled_at: number | null
        } | null
        if (!row || !verify(decodeMessageContent(row.content), row.local_id, row.scheduled_at, row.fingerprint)) return null
        const entry: LedgerEntry = { kind: 'send', state: 'completed', status: 200, body: { ok: true } }
        // Receipt GETs and withdrawn routes never write. A replay may persist the proof for this owner only.
        if (!persist || this.disabled) return entry
        const updated = prepareCached(this.db, `UPDATE command_ledger
            SET state = 'completed', status = 200, body_json = ?, updated_at = ?
            WHERE namespace = ? AND user_id = ? AND session_id = ? AND command_id = ? AND owner = ?
              AND (state = 'unknown' OR (state = 'pending' AND claimed_at < ?))
              AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = command_ledger.session_id AND s.namespace = command_ledger.namespace)`
        ).run(JSON.stringify(entry.body), now, key.namespace, key.userId, key.sessionId, key.commandId, row.owner, now - PENDING_UNKNOWN_MS)
        return updated.changes ? entry : null
    }

    /**
     * Look a key up without writing anything: `match` when the fingerprint —
     * and kind, when given — match what was recorded, `conflict` when they
     * differ, `absent` when nothing is recordable (no row, or the session is
     * gone from its namespace). Never installs; works while disabled.
     */
    peek(key: CommandKey, fingerprint: string, kind?: string, now: number = Date.now()): CommandPeekResult {
        checkKey(key)
        checkText('fingerprint', fingerprint)
        if (kind !== undefined) checkText('kind', kind)
        const row = this.readRow(key)
        if (!row) return { type: 'absent' }
        if (row.fingerprint !== fingerprint || (kind !== undefined && row.kind !== kind)) return { type: 'conflict' }
        return { type: 'match', entry: toEntry(row, now) }
    }

    /**
     * Remove terminal commands past their 7-day TTL, at most `maxRows`, oldest first,
     * walking `idx_command_ledger_updated`. Returns how many went; call again
     * while it answers more than zero. Never installs the table. The paired
     * dispatch references age out with the same clock.
     */
    pruneExpired(now: number = Date.now(), maxRows: number = COMMAND_LEDGER_PRUNE_BATCH): number {
        if (this.disabled) return 0
        this.dispatch.pruneExpired(now, maxRows)
        if (!this.tableExists()) return 0
        const result = prepareCached(this.db,
            `DELETE FROM command_ledger WHERE rowid IN (
                 SELECT rowid FROM command_ledger WHERE state IN ('completed', 'failed') AND updated_at < ? ORDER BY updated_at LIMIT ?
             )`
        ).run(now - COMMAND_LEDGER_TTL_MS, Math.max(0, Math.floor(maxRows)))
        return result.changes
    }

    /** Create the table and indexes if absent — the pre-warm for `BERRY_COMMAND_LEDGER=1`. */
    ensureInstalled(): void {
        // An ordinary reader must be able to open a healthy WAL DB while a writer holds it.
        if (this.disabled || (this.tableExists() && this.dispatch.hasTable())) return
        this.write(() => {
            if (!this.tableExists()) this.db.exec(COMMAND_LEDGER_TABLE_SQL)
            this.dispatch.ensureInstalled()
        })
    }

    // ---- inside

    /** Every so many new claims, expired rows go — opportunistically, never in the claim's way. */
    private autoPrune(now: number): void {
        this.claimsSincePrune += 1
        if (this.claimsSincePrune < this.autoPruneEvery) return
        this.claimsSincePrune = 0
        try {
            this.pruneExpired(now)
        } catch (error) {
            // The database in another process's hands is the expected failure; any other is left for the next round.
            if (!isLockError(error)) throw error
        }
    }

    private classify(row: DbLedgerRow, kind: string, fingerprint: string, now: number): CommandClaimResult {
        if (row.kind !== kind || row.fingerprint !== fingerprint) return { type: 'conflict' }
        return { type: 'existing', entry: toEntry(row, now) }
    }

    private readRow(key: CommandKey): DbLedgerRow | null {
        if (!this.tableExists()) return null
        return this.select(key)
    }

    /** The row, only while its session still exists in the ledger row's namespace — the same SQL, so no window between the two. */
    private select(key: CommandKey): DbLedgerRow | null {
        return prepareCached(this.db,
            `SELECT ${QUALIFIED_COLUMNS}
             FROM command_ledger l
             JOIN sessions s ON s.id = l.session_id AND s.namespace = l.namespace
             WHERE l.namespace = ? AND l.user_id = ? AND l.session_id = ? AND l.command_id = ?`
        ).get(key.namespace, key.userId, key.sessionId, key.commandId) as DbLedgerRow | null
    }

    private sessionExists(key: CommandKey): boolean {
        return prepareCached(this.db,
            'SELECT 1 FROM sessions WHERE id = ? AND namespace = ? LIMIT 1'
        ).get(key.sessionId, key.namespace) !== null
    }

    private tableExists(): boolean {
        return prepareCached(this.db,
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'command_ledger' LIMIT 1"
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
