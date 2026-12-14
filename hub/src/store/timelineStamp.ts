import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { prepareCached } from './statementCache'

// This is derived state, not a user_version migration. Install after every
// schema path (including an already-current upstream or pre-index database).
const table = `CREATE TABLE timeline_stamps (
    session_id TEXT PRIMARY KEY,
    stamp TEXT NOT NULL
) WITHOUT ROWID`
const randomStamp = 'lower(hex(randomblob(16)))'
const rotate = (id: string) => `UPDATE timeline_stamps SET stamp = ${randomStamp} WHERE session_id = ${id};`
const seed = `INSERT INTO timeline_stamps VALUES (NEW.id, ${randomStamp})
    ON CONFLICT(session_id) DO UPDATE SET stamp = excluded.stamp;`

// No dependence on connection-local foreign_keys, recursive_triggers or JS
// functions: maintenance tools and older hubs can still write this database.
const triggers: Record<string, string> = {
    session_insert: `AFTER INSERT ON sessions BEGIN ${seed} END`,
    session_delete: 'AFTER DELETE ON sessions BEGIN DELETE FROM timeline_stamps WHERE session_id = OLD.id; END',
    session_move: `AFTER UPDATE OF id ON sessions WHEN OLD.id IS NOT NEW.id BEGIN
        DELETE FROM timeline_stamps WHERE session_id = OLD.id;
        ${seed}
    END`,
    session_update: `AFTER UPDATE OF namespace, content_revision ON sessions BEGIN ${rotate('NEW.id')} END`,
}
for (const source of ['messages', 'message_epochs']) {
    triggers[`${source}_insert`] = `AFTER INSERT ON ${source} BEGIN ${rotate('NEW.session_id')} END`
    triggers[`${source}_delete`] = `AFTER DELETE ON ${source} BEGIN ${rotate('OLD.session_id')} END`
    // Deliberately cover every column, including queued edits and changes of position.
    triggers[`${source}_update`] = `AFTER UPDATE ON ${source} BEGIN ${rotate('NEW.session_id')} END`
    triggers[`${source}_move`] = `AFTER UPDATE OF session_id ON ${source}
        WHEN OLD.session_id IS NOT NEW.session_id BEGIN ${rotate('OLD.session_id')} END`
    // Raw SQLite importers can also REPLACE by explicit rowid. For an
    // auto-assigned rowid the BEFORE value is undefined; at worst a match
    // causes an extra invalidation, never the omission of the AFTER rotation.
    for (const [name, event] of [['insert', 'INSERT'], ['update', 'UPDATE OF rowid, _rowid_, oid']]) {
        triggers[`${source}_rowid_${name}`] = `BEFORE ${event} ON ${source} BEGIN
            ${rotate(`(SELECT session_id FROM ${source} WHERE rowid = NEW.rowid AND session_id <> NEW.session_id)`)}
        END`
    }
}
// REPLACE can implicitly delete a message in another session without running
// DELETE triggers. Look up the displaced id before it disappears. A local_id
// conflict is already scoped to NEW.session_id by the composite unique index.
for (const [name, event] of [['insert', 'INSERT'], ['update', 'UPDATE OF id']]) {
    triggers[`messages_replace_${name}`] = `BEFORE ${event} ON messages BEGIN
        ${rotate('(SELECT session_id FROM messages WHERE id = NEW.id AND session_id <> NEW.session_id)')}
    END`
}
const ddl = new Map([['timeline_stamps', table]])
for (const [suffix, body] of Object.entries(triggers)) {
    const name = `timeline_${suffix}`
    ddl.set(name, `CREATE TRIGGER ${name} ${body}`)
}

function intact(db: Database): boolean {
    const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE name GLOB 'timeline_*'").all() as { name: string; sql: string }[]
    const actual = new Map(rows.map(row => [row.name, row.sql]))
    for (const [name, sql] of ddl) {
        if (actual.get(name) !== sql) return false
    }
    return true
}

function ready(db: Database): boolean {
    return intact(db) && !db.prepare(`SELECT 1 FROM sessions s
        WHERE NOT EXISTS (SELECT 1 FROM timeline_stamps t WHERE t.session_id = s.id
            AND length(t.stamp) = 32 AND t.stamp NOT GLOB '*[^0-9a-f]*') LIMIT 1`).get()
}

function version(db: Database): number {
    return (db.prepare('PRAGMA main.schema_version').get() as { schema_version: number }).schema_version
}

const verified = new WeakMap<Database, number>()

// Offline downgrade: older Bun callers count trigger writes as affected rows.
// Remove triggers and table together so no stale stamp survives a downgrade.
export function dropTimelineIndex(db: Database): void {
    db.transaction(() => {
        for (const suffix of Object.keys(triggers)) db.exec(`DROP TRIGGER IF EXISTS timeline_${suffix}`)
        db.exec('DROP TABLE IF EXISTS timeline_stamps')
    }).immediate()
    verified.delete(db)
}

export function ensureTimelineIndex(db: Database): void {
    // A healthy open takes only a read snapshot, even with a WAL writer active.
    const current = db.transaction(() => ready(db) ? version(db) : null)()
    const installed = current ?? db.transaction(() => {
        if (!ready(db)) {
            // A missing/replaced trigger may have missed writes. Never reuse any
            // old stamps. The covering sessions PK suffices; no message scan.
            dropTimelineIndex(db)
            for (const sql of ddl.values()) db.exec(sql)
            db.exec(`INSERT INTO timeline_stamps SELECT id, ${randomStamp} FROM sessions`)
        }
        return version(db)
    }).immediate()
    verified.set(db, installed)
}

export function readTimelineStamp(db: Database, sessionId: string, namespace: string): string | null {
    // Authorization, token and schema cookie must come from one SQLite snapshot.
    let row: { stamp: string; schema_version: number } | null
    try {
        row = prepareCached(db, `SELECT t.stamp, p.schema_version FROM sessions s
            JOIN timeline_stamps t ON t.session_id = s.id CROSS JOIN pragma_schema_version p
            WHERE s.id = ? AND s.namespace = ?`).get(sessionId, namespace) as typeof row
    } catch (error) {
        // A dropped table invalidates even a previously prepared SELECT.
        // Keep unrelated errors (in particular database lock errors) visible.
        if (error instanceof Error && /no such (table: (main\.)?timeline_stamps|column: t\.)/.test(error.message)) return null
        throw error
    }
    if (!row || !/^[0-9a-f]{32}$/.test(row.stamp)) return null
    if (verified.get(db) !== row.schema_version) {
        // Revalidate once on external DDL. Do not cache uncommitted schema changes.
        if (!db.transaction(() => version(db) === row.schema_version && intact(db))()) return null
        if (!db.inTransaction) verified.set(db, row.schema_version)
    }
    // Even dropping and recreating identical triggers between reads can hide
    // writes. Bind the public token to the cookie; unrelated DDL conservatively
    // invalidates once, without writing on reads or disabling subsequent hits.
    return createHash('sha256').update(`${row.schema_version}:${row.stamp}`).digest('hex').slice(0, 32)
}
