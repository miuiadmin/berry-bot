import { existsSync } from 'node:fs'

/**
 * What a reader of an agent's own record needs from a SQLite database the agent keeps (OpenCode's `opencode.db`, Berry's
 * `sessions.db`): opened read-only while the agent may be writing to it, and the least of a query API — `bun:sqlite`'s
 * `Database` has it, and so does the connection a test hands over.
 */

/** The least of a SQLite database a record reader uses. */
export type RecordDatabase = {
    query: (sql: string) => { all: (...params: unknown[]) => unknown[]; get: (...params: unknown[]) => unknown }
    close: () => void
}

export type RecordDatabaseOpener = (path: string) => Promise<RecordDatabase | null>

/** Whether a query gave a row: `bun:sqlite` answers `null` for none, `node:sqlite` `undefined`. */
export const hasRecordRow = (row: unknown): boolean => row !== null && row !== undefined

/** Table names are constants at the call sites, so they are inlined: SQLite takes none as bound parameters. */
export function hasRecordTable(db: RecordDatabase, table: string): boolean {
    try {
        const row = db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${table}'`).get() as { name?: unknown } | null | undefined
        return row?.name === table
    } catch {
        return false
    }
}

/** A column that holds a JSON object, read; `null` for anything else. */
export function recordJsonObject(value: unknown): Record<string, unknown> | null {
    if (typeof value !== 'string' || !value.trim()) return null
    try {
        const parsed: unknown = JSON.parse(value)
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
    } catch {
        return null
    }
}

/** The moment of a row's creation, in ms since epoch; both agents write milliseconds. */
export const recordRowTime = (value: unknown): number | undefined => (
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
)

/**
 * Opens the database read-only, waiting for a writer rather than failing: the agent is writing to it all the while. One
 * that cannot be opened is simply not read — a runtime without `bun:sqlite`, or a database a read-only connection cannot
 * bring back in order after the agent itself was killed. Nothing is concluded from it, and the question is asked again.
 */
type OpenedDatabase = RecordDatabase & { exec?: (sql: string) => void }

/** What `bun:sqlite`'s `Database` is to this module. */
type SqliteDatabase = new (path: string, options?: { readonly?: boolean }) => OpenedDatabase

/**
 * Opens the database and makes sure it can be read. A connection that cannot be made fails at once, but one SQLite
 * takes and then cannot use fails only at the first read: a database in WAL mode with no `-shm` file beside it.
 */
const openReadable = (Database: SqliteDatabase, path: string, readonly: boolean): OpenedDatabase | null => {
    let db: OpenedDatabase
    try {
        db = new Database(path, readonly ? { readonly: true } : undefined)
    } catch {
        return null
    }
    try {
        // A read of the schema, which is a read of the file.
        db.query('SELECT count(*) FROM sqlite_master').get()
        return db
    } catch {
        try {
            db.close()
        } catch {
            // Nothing turns on a database that would not close.
        }
        return null
    }
}

export const openRecordDatabase: RecordDatabaseOpener = async (path) => {
    if (!existsSync(path)) return null
    try {
        const { Database } = await import('bun:sqlite') as unknown as { Database: SqliteDatabase }
        // Read-only first. A database in WAL mode that the agent closed cleanly has no `-shm` file left, and a read-only
        // connection cannot make one (SQLite's rule; measured on Berry 0.1.1-alpha.29, 2026-12-24). That is the state of
        // the database after every clean exit — and so the one a process finds when it starts and asks about the prompts
        // of the one before it. It is opened then as the agent itself would, for all that nothing here writes: the
        // directory is the agent's own, and the agent makes the same files when it starts.
        const db = openReadable(Database, path, true) ?? openReadable(Database, path, false)
        if (!db) return null
        try {
            db.exec?.('PRAGMA busy_timeout = 5000')
        } catch {
            // An older runtime without `exec`: the read fails, and nothing is concluded from it.
        }
        return db
    } catch {
        return null
    }
}
