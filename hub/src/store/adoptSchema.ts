import type { Database } from 'bun:sqlite'
import { TELEMETRY_TABLES_SQL } from './telemetry'
import { SESSION_TASK_RUNS_TABLE_SQL, SESSION_TASKS_TABLE_SQL } from './sessionTasks'
import { BOTS_TABLE_SQL } from './bots'
import { SESSION_RECEIPTS_TABLE_SQL } from './sessionReceipts'
import { PASSKEY_CREDENTIALS_TABLE_SQL } from './passkeyStore'

/**
 * Adopting the tables this build owns outright.
 *
 * This build and upstream share `SCHEMA_VERSION` 42 but not the DDL behind it:
 * upstream's 37→42 adds `fcm_devices.preferences_json`, `sessions.last_notify_*`
 * and `messages.swept_at`; this one's adds the telemetry six, `session_tasks`
 * (and their run history), `bots` with its item ledger, and `session_receipts`.
 * `user_version` therefore cannot say whether a database carries the tables this
 * build reads — a database upstream migrated to 42 arrives here on the fast path
 * with `currentVersion === SCHEMA_VERSION` and never runs a step.
 *
 * The number is not ours to move: it is the rollback door. A database stamped
 * above an older build's `SCHEMA_VERSION` is one that build refuses to open, and
 * the `berry-bot.bak.pre-*` builds left on the host are exactly that. So the repair
 * happens on the fast path instead, before `assertRequiredTablesPresent()`: the
 * tables this build owns are created if absent, the columns a table predates are
 * added, and nothing is written to `user_version`. The check after it stays the
 * door — a database this cannot repair (no `sessions`) is still refused.
 *
 * Everything here is idempotent: a second pass finds every table and every column
 * in place and executes nothing.
 */

/** `store_maintenance` (fork v28→v29): the durable markers of one-time jobs. */
export const STORE_MAINTENANCE_TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS store_maintenance (
        name TEXT PRIMARY KEY,
        completed_at INTEGER NOT NULL
    );
`

/**
 * The one index this build adds to a table upstream also has (fork v27→v28):
 * the uninvoked-local lookup. Created here only when `messages` exists, so a
 * database too broken to repair still fails at `assertRequiredTablesPresent()`
 * with the list of what is missing rather than on a missing table here.
 */
export const MESSAGES_UNINVOKED_LOCAL_INDEX_SQL = `
    CREATE INDEX IF NOT EXISTS idx_messages_uninvoked_local
        ON messages(session_id, seq)
        WHERE invoked_at IS NULL AND local_id IS NOT NULL
`

/**
 * The DDL of every family this build owns. Each statement is the one its step
 * migration and `createSchema` use — one text, three callers, so an adopted
 * database is the same shape as a migrated one.
 */
export const OWN_SCHEMA_DDL: readonly string[] = [
    STORE_MAINTENANCE_TABLE_SQL,
    TELEMETRY_TABLES_SQL,
    SESSION_TASKS_TABLE_SQL,
    SESSION_TASK_RUNS_TABLE_SQL,
    BOTS_TABLE_SQL,
    SESSION_RECEIPTS_TABLE_SQL,
    PASSKEY_CREDENTIALS_TABLE_SQL
]

const CREATE_TABLE = 'CREATE TABLE IF NOT EXISTS '
const TABLE_CONSTRAINT = /^(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT)\b/i

/**
 * The tables and columns each statement above creates, read out of the DDL at
 * load time so there is no second copy of it to drift. A table that already
 * exists in an older shape (this build's own v39 `session_tasks` has no
 * `start_at`) gets the columns it predates, one `ALTER TABLE … ADD COLUMN` at a
 * time, and the columns it already has are skipped.
 */
export type OwnTable = { name: string; columns: readonly string[] }
type OwnSchemaFamily = { ddl: string; tables: readonly OwnTable[] }

const OWN_SCHEMA: readonly OwnSchemaFamily[] = OWN_SCHEMA_DDL.map((ddl) => ({
    ddl,
    tables: createTableBodies(ddl).map(({ name, body }) => ({
        name,
        columns: splitDefinitions(body)
            .filter((definition) => !TABLE_CONSTRAINT.test(definition))
            .map(alterableDefinition)
    }))
}))

/** Every table `OWN_SCHEMA_DDL` creates. */
export const OWN_SCHEMA_TABLES: readonly string[] = OWN_SCHEMA.flatMap((family) => family.tables.map((table) => table.name))

/** Creates what is missing, adds what a table predates, and touches no `user_version`. */
export function adoptOwnSchema(db: Database): void {
    for (const family of OWN_SCHEMA) {
        if (family.tables.some((table) => !tableExists(db, table.name))) db.exec(family.ddl)
        for (const table of family.tables) {
            for (const column of missingColumns(db, table)) {
                db.exec(`ALTER TABLE ${table.name} ADD COLUMN ${column}`)
            }
        }
    }
    if (tableExists(db, 'messages')) db.exec(MESSAGES_UNINVOKED_LOCAL_INDEX_SQL)
}

function tableExists(db: Database, table: string): boolean {
    return db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null
}

function missingColumns(db: Database, table: OwnTable): string[] {
    const present = new Set(
        (db.prepare(`PRAGMA table_info(${table.name})`).all() as Array<{ name: string }>).map((column) => column.name)
    )
    // An absent table was just created by the statement above, with every column.
    if (present.size === 0) return []
    return table.columns.filter((definition) => !present.has(columnName(definition)))
}

function columnName(definition: string): string {
    return definition.split(' ')[0] ?? ''
}

/**
 * One column definition, in the shape `ALTER TABLE … ADD COLUMN` accepts: no
 * primary key and no unique constraint (SQLite refuses both in an added column —
 * and a column that carries them is one the table cannot be missing), and a
 * default on every `NOT NULL`, which SQLite also refuses without one. The
 * default is what the column is worth on rows that predate it: zero, or empty.
 */
function alterableDefinition(definition: string): string {
    const withoutKeys = definition
        .replace(/\bPRIMARY\s+KEY\b/i, ' ')
        .replace(/\bAUTOINCREMENT\b/i, ' ')
        .replace(/\bUNIQUE\b/i, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    if (!/\bNOT\s+NULL\b/i.test(withoutKeys) || /\bDEFAULT\b/i.test(withoutKeys)) return withoutKeys
    return `${withoutKeys} DEFAULT ${emptyValue(withoutKeys)}`
}

function emptyValue(definition: string): string {
    const type = (definition.split(' ')[1] ?? '').toUpperCase()
    if (['INTEGER', 'INT', 'REAL', 'NUMERIC', 'FLOAT', 'DOUBLE', 'DECIMAL'].includes(type)) return '0'
    if (type === 'BLOB') return "X''"
    return "''"
}

/** The `CREATE TABLE IF NOT EXISTS <name> ( … )` bodies in one statement, by balanced parentheses. */
function createTableBodies(sql: string): Array<{ name: string; body: string }> {
    const found: Array<{ name: string; body: string }> = []
    let from = 0
    for (;;) {
        const at = sql.indexOf(CREATE_TABLE, from)
        if (at < 0) return found
        const open = sql.indexOf('(', at)
        if (open < 0) throw new Error(`own schema: no column list after "${sql.slice(at, at + 64)}"`)
        const name = sql.slice(at + CREATE_TABLE.length, open).trim()
        const close = matchingParen(sql, open)
        found.push({ name, body: sql.slice(open + 1, close) })
        from = close + 1
    }
}

function matchingParen(sql: string, open: number): number {
    let depth = 0
    let quote: string | null = null
    for (let index = open; index < sql.length; index += 1) {
        const char = sql[index]!
        if (quote !== null) {
            if (char === quote) quote = null
            continue
        }
        if (char === "'" || char === '"') {
            quote = char
            continue
        }
        if (char === '(') depth += 1
        else if (char === ')') {
            depth -= 1
            if (depth === 0) return index
        }
    }
    throw new Error('own schema: unbalanced parentheses in a CREATE TABLE statement')
}

/** The definitions in one column list, split on the commas that are not inside parentheses or quotes. */
function splitDefinitions(body: string): string[] {
    const definitions: string[] = []
    let depth = 0
    let quote: string | null = null
    let current = ''
    for (const char of body) {
        if (quote !== null) {
            current += char
            if (char === quote) quote = null
            continue
        }
        if (char === "'" || char === '"') {
            quote = char
            current += char
            continue
        }
        if (char === '(') depth += 1
        else if (char === ')') depth -= 1
        if (char === ',' && depth === 0) {
            definitions.push(current)
            current = ''
            continue
        }
        current += char
    }
    definitions.push(current)
    return definitions.map((definition) => definition.replace(/\s+/g, ' ').trim()).filter((definition) => definition.length > 0)
}
