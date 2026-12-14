import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'
import { OWN_SCHEMA_TABLES, adoptOwnSchema } from './adoptSchema'

/**
 * The two ladders share the number and not the DDL. A database upstream migrated
 * to 42 arrives here with `currentVersion === SCHEMA_VERSION`, so no step runs —
 * and without the tables this build reads. `adoptOwnSchema` builds them on the
 * fast path, before the required-table check, and never touches `user_version`
 * (a number above an older build's `SCHEMA_VERSION` is a database that build
 * refuses to open, and those builds are the rollback).
 */

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

function tempDatabasePath(tag: string): string {
    const dir = mkdtempSync(join(tmpdir(), `berry-adopt-${tag}-`))
    tempDirs.push(dir)
    return join(dir, 'berry.db')
}

function withDatabase<T>(path: string, fn: (db: Database) => T): T {
    const db = new Database(path, { create: true, readwrite: true })
    try {
        return fn(db)
    } finally {
        db.close()
    }
}

function userVersion(db: Database): number {
    return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
}

function tableNames(db: Database): Set<string> {
    return new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
            .map((row) => row.name)
    )
}

function columnNames(db: Database, table: string): string[] {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name)
}

/** Every object in the database with the text that made it: a change nothing but a repair can explain shows up here. */
function schemaSnapshot(db: Database): string {
    return (db.prepare(
        "SELECT type, name, COALESCE(sql, '') AS sql FROM sqlite_master ORDER BY type, name"
    ).all() as Array<{ type: string; name: string; sql: string }>)
        .map((row) => `${row.type} ${row.name} ${row.sql}`)
        .join('\n')
}

const UPSTREAM_ONLY_COLUMNS: ReadonlyArray<readonly [string, string]> = [
    ['sessions', 'last_notify_status TEXT'],
    ['sessions', 'last_notify_at INTEGER'],
    ['sessions', 'last_notify_note TEXT'],
    ['sessions', 'last_notify_cleared_at INTEGER'],
    ['sessions', 'last_notify_received_at INTEGER'],
    ['sessions', 'last_notify_cleared_author_at INTEGER'],
    ['sessions', 'last_notify_updated_at INTEGER'],
    ['sessions', 'blocked_ack_at INTEGER'],
    ['sessions', 'blocked_ack_reason TEXT'],
    ['sessions', 'blocked_ack_key TEXT'],
    ['messages', 'received_at INTEGER'],
    ['messages', 'agent_delivered INTEGER'],
    ['messages', 'swept_at INTEGER'],
    ['fcm_devices', 'preferences_json TEXT'],
    ['session_receipts', 'outcome_json TEXT']
]

/** The families only this build has: absent from a database upstream's ladder migrated. */
const OWN_ONLY_TABLES = [
    'telemetry_events',
    'perf_samples',
    'perf_sse_episodes',
    'perf_web_vitals',
    'perf_rollup_daily',
    'perf_deploy_marks',
    'session_tasks',
    'session_task_runs',
    'bots',
    'bot_items',
    'bot_item_events',
    'store_maintenance'
] as const

/**
 * A database in the shape upstream's v37→v42 leaves: the shared tables with
 * upstream's own columns, `session_receipts` and `passkey_credentials` (upstream
 * has both), none of the telemetry six, no `store_maintenance`, no
 * `session_tasks`, no `bots`, no `idx_messages_uninvoked_local` — and
 * `user_version` 42.
 */
function upstreamV42Database(path: string): void {
    const store = new Store(path)
    store.close()

    withDatabase(path, (db) => {
        db.exec('PRAGMA foreign_keys = OFF')
        for (const table of OWN_ONLY_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
        db.exec('DROP INDEX IF EXISTS idx_messages_uninvoked_local')
        for (const [table, definition] of UPSTREAM_ONLY_COLUMNS) {
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`)
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    })
}

describe('a database upstream migrated to the same number', () => {
    it('opens with this build\'s tables adopted, keeps the number, and keeps what upstream put there', () => {
        const path = tempDatabasePath('upstream')
        upstreamV42Database(path)

        const presentBefore = withDatabase(path, tableNames)
        for (const table of OWN_ONLY_TABLES) expect(presentBefore.has(table)).toBe(false)

        const store = new Store(path)
        const session = store.sessions.getOrCreateSession('adopted', { path: '/tmp', flavor: 'cursor' }, null, 'default')
        const task = store.sessionTasks.create({
            sessionId: session.id,
            kind: 'repeat',
            items: ['hello'],
            intervalMs: 60_000,
            maxRuns: 3,
            startAt: Date.now(),
            nextRunAt: Date.now()
        })
        // The adopted tables are usable, not just present: this insert needs every
        // column of session_tasks, and reads it back through the row mapper.
        expect(store.sessionTasks.getById(task.id)?.items).toEqual(['hello'])
        store.close()

        withDatabase(path, (db) => {
            const present = tableNames(db)
            for (const table of OWN_SCHEMA_TABLES) expect(present.has(table)).toBe(true)
            // The repair moved nothing: the number is the rollback door.
            expect(userVersion(db)).toBe(SCHEMA_VERSION)
            // Upstream's own columns are still there, untouched.
            expect(columnNames(db, 'sessions')).toContain('last_notify_status')
            expect(columnNames(db, 'fcm_devices')).toContain('preferences_json')
            expect(columnNames(db, 'messages')).toContain('swept_at')
            expect(columnNames(db, 'session_receipts')).toContain('outcome_json')
        })
    })
})

describe('a database this cannot repair', () => {
    it('is still refused, with the tables that are missing', () => {
        const path = tempDatabasePath('broken')
        withDatabase(path, (db) => {
            db.exec(`
                CREATE TABLE users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    platform TEXT NOT NULL,
                    platform_user_id TEXT NOT NULL
                );
                PRAGMA user_version = ${SCHEMA_VERSION};
            `)
        })

        expect(() => new Store(path)).toThrow(/missing required tables/)
        expect(() => new Store(path)).toThrow(/sessions/)
    })
})

describe('adopting a database that already has everything', () => {
    it('changes nothing the second time', () => {
        const path = tempDatabasePath('idempotent')
        const first = new Store(path)
        first.close()

        const before = withDatabase(path, (db) => {
            const snapshot = schemaSnapshot(db)
            const version = userVersion(db)
            adoptOwnSchema(db)
            adoptOwnSchema(db)
            expect(schemaSnapshot(db)).toBe(snapshot)
            expect(userVersion(db)).toBe(version)
            return snapshot
        })

        // Opening it again runs the fast path and its adopt a second time.
        const second = new Store(path)
        second.close()
        withDatabase(path, (db) => {
            expect(schemaSnapshot(db)).toBe(before)
            expect(userVersion(db)).toBe(SCHEMA_VERSION)
        })
    })
})

describe('a table that predates one of its columns', () => {
    it('gets the column, keeps its rows, and keeps the number', () => {
        const path = tempDatabasePath('columns')
        const seeded = new Store(path)
        const session = seeded.sessions.getOrCreateSession('columns', { path: '/tmp', flavor: 'cursor' }, null, 'default')
        const task = seeded.sessionTasks.create({
            sessionId: session.id,
            kind: 'repeat',
            items: ['first'],
            intervalMs: 60_000,
            maxRuns: null,
            startAt: 1_700_000_000_000,
            nextRunAt: 1_700_000_060_000
        })
        seeded.close()

        // Back to this build's v40 shape: `start_at` came in the v40→v41 step, and
        // `seq` was added to telemetry_events after the table was first created.
        withDatabase(path, (db) => {
            db.exec('ALTER TABLE session_tasks DROP COLUMN start_at')
            db.exec('ALTER TABLE telemetry_events DROP COLUMN seq')
            expect(columnNames(db, 'session_tasks')).not.toContain('start_at')
            expect(columnNames(db, 'telemetry_events')).not.toContain('seq')
        })

        const store = new Store(path)
        const kept = store.sessionTasks.getById(task.id)
        store.close()

        expect(kept?.items).toEqual(['first'])
        expect(kept?.startAt).toBe(0)
        withDatabase(path, (db) => {
            expect(columnNames(db, 'session_tasks')).toContain('start_at')
            expect(columnNames(db, 'telemetry_events')).toContain('seq')
            expect(userVersion(db)).toBe(SCHEMA_VERSION)
        })
    })
})

describe('the columns of every table this build owns', () => {
    it('can each be added to a table that predates it, and the result is the table the DDL builds', () => {
        const freshPath = tempDatabasePath('fresh')
        const fresh = new Store(freshPath)
        fresh.close()

        const expected = withDatabase(freshPath, (db) => {
            const columns = new Map<string, string[]>()
            for (const table of OWN_SCHEMA_TABLES) columns.set(table, columnNames(db, table).sort())
            return columns
        })

        // Every owned table present but bare — one of its own columns and nothing
        // else: the shape a build older than the rest could have left, one
        // `ALTER TABLE … ADD COLUMN` away from this one. A definition here that
        // SQLite refuses to add to an existing table fails this test.
        const stubPath = tempDatabasePath('stub')
        withDatabase(stubPath, (db) => {
            for (const table of OWN_SCHEMA_TABLES) {
                // `expected.get(table)` is `string[] | undefined`; a table with no
                // recorded columns would be a bug in the list above, and this says so
                // rather than building `CREATE TABLE t () TEXT`.
                const first = expected.get(table)?.[0]
                if (first === undefined) throw new Error(`no columns recorded for ${table}`)
                db.exec(`CREATE TABLE ${table} (${first} TEXT)`)
            }
            adoptOwnSchema(db)
            for (const table of OWN_SCHEMA_TABLES) {
                expect({ table, columns: columnNames(db, table).sort() }).toEqual({
                    table,
                    columns: expected.get(table) ?? []
                })
            }
        })
    })
})
