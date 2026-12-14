import { afterEach, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, SCHEMA_VERSION } from './index'
import { dropTimelineIndex } from './timelineStamp'

const handles: (Store | Database)[] = []
const dirs: string[] = []
function track<T extends Store | Database>(handle: T): T {
    handles.push(handle)
    return handle
}
afterEach(() => {
    for (const handle of handles.splice(0).reverse()) handle.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'berry-timeline-'))
    dirs.push(dir)
    const path = join(dir, 'db')
    const store = track(new Store(path, { timelineIndex: true }))
    const db = track(new Database(path))
    db.exec(`PRAGMA recursive_triggers = OFF;
        INSERT INTO sessions(id, namespace, created_at, updated_at) VALUES
        ('a', 'one', 1, 1), ('b', 'two', 1, 1), ('c', 'one', 1, 1)`)
    const read = (id = 'a', ns = 'one') => {
        const stamp = store.getTimelineStamp(id, ns)
        expect(stamp).toMatch(/^[a-f0-9]{32}$/)
        return stamp
    }
    return { store, path, db, read }
}

const insert = `INSERT INTO messages(id, session_id, seq, created_at, content, local_id)
                VALUES ('m', 'a', 1, 10, '{}', 'queued')`

it('isolates scopes and covers queue edits, order, moves, implicit replacements and epochs on another connection', () => {
    const { db, read, store } = setup()
    expect(store.getTimelineStamp('missing', 'one')).toBeNull()
    expect(store.getTimelineStamp('a', 'two')).toBeNull()
    const c = read('c')
    const mutate = (sql: string, affected: string) => {
        const a = read(), b = read('b', 'two')
        db.exec(sql)
        expect(read() !== a).toBe(affected.includes('a'))
        expect(read('b', 'two') !== b).toBe(affected.includes('b'))
        expect(read('c')).toBe(c)
    }
    mutate(insert, 'a')
    mutate(`UPDATE messages SET content = '{"edited":true}'`, 'a')
    mutate('UPDATE messages SET scheduled_at = 30', 'a')
    mutate("UPDATE messages SET delivery_state = 'sent'", 'a')
    mutate('UPDATE messages SET invoked_at = 50', 'a')
    mutate("UPDATE messages SET session_id = 'b'", 'ab')
    mutate(insert.replace('INSERT', 'INSERT OR REPLACE'), 'ab')
    mutate('DELETE FROM messages', 'a')
    mutate("INSERT INTO message_epochs VALUES ('a', 1)", 'a')
    mutate('UPDATE message_epochs SET epoch = 2', 'a')
    mutate("UPDATE message_epochs SET session_id = 'b'", 'ab')
    mutate('DELETE FROM message_epochs', 'b')
    mutate("INSERT INTO message_epochs(rowid, session_id, epoch) VALUES (77, 'a', 1)", 'a')
    mutate("REPLACE INTO message_epochs(rowid, session_id, epoch) VALUES (77, 'b', 2)", 'ab')
    mutate("INSERT INTO messages(rowid, id, session_id, seq, created_at, content) VALUES (77, 'x', 'a', 1, 5, '{}')", 'a')
    mutate("REPLACE INTO messages(rowid, id, session_id, seq, created_at, content) VALUES (77, 'y', 'b', 1, 5, '{}')", 'ab')
    mutate("UPDATE sessions SET content_revision = 4 WHERE id = 'a'", 'a')
    mutate('UPDATE sessions SET pinned = 1, updated_at = 5', '')
    const old = read()
    db.exec("UPDATE sessions SET namespace = 'two' WHERE id = 'a'")
    expect(store.getTimelineStamp('a', 'one')).toBeNull()
    const moved = read('a', 'two')
    expect(moved).not.toBe(old)
    db.exec("DELETE FROM sessions WHERE id = 'a'")
    expect(store.getTimelineStamp('a', 'two')).toBeNull()
    db.exec("INSERT INTO sessions(id, namespace, created_at, updated_at) VALUES ('a', 'two', 1, 1)")
    expect(read('a', 'two')).not.toBe(moved)
})

it('rolls back the stamp with real nested Store writes and isolates uncommitted writes', () => {
    const { db, read, store, path } = setup()
    const old = read()
    expect(() => store.runInTransaction(() => {
        store.messages.addMessage('a', { role: 'user', content: { type: 'text', text: 'draft' } }, 'q')
        expect(read()).not.toBe(old)
        throw new Error('rollback')
    })).toThrow('rollback')
    expect(read()).toBe(old)
    db.exec(`BEGIN IMMEDIATE; ${insert}`)
    expect(read()).toBe(old)
    // Opening a healthy database must not request a writer lock here.
    const second = track(new Store(path, { timelineIndex: true }))
    expect(second.getTimelineStamp('a', 'one')).toBe(old)
    db.exec('COMMIT')
    expect(read()).not.toBe(old)
    expect(second.getTimelineStamp('a', 'one')).toBe(read())
})

it('seeds pre-index sessions at current user_version and persists across restarts and backup branches', () => {
    const { db, path, store } = setup()
    store.close()
    dropTimelineIndex(db)
    dropTimelineIndex(db)
    expect(db.query("SELECT name FROM sqlite_master WHERE name GLOB 'timeline_*'").all()).toEqual([])
    expect(db.prepare(insert).run().changes).toBe(1)
    const upgraded = track(new Store(path, { timelineIndex: true }))
    const initial = upgraded.getTimelineStamp('a', 'one')
    expect(initial).toMatch(/^[0-9a-f]{32}$/)
    expect(upgraded.getTimelineStamp('c', 'one')).toMatch(/^[0-9a-f]{32}$/)
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
    upgraded.close()
    const restarted = track(new Store(path, { timelineIndex: true }))
    expect(restarted.getTimelineStamp('a', 'one')).toBe(initial)
    const backup = path + '.backup'
    db.query('VACUUM INTO ?').run(backup)
    const branch = track(new Store(backup, { timelineIndex: true }))
    const snapshot = branch.getTimelineStamp('a', 'one')
    expect(snapshot).toMatch(/^[0-9a-f]{32}$/)
    for (const s of [restarted, branch]) s.messages.addMessage('a', { role: 'user', content: { type: 'text', text: 'branch' } })
    expect(branch.getTimelineStamp('a', 'one')).not.toBe(snapshot)
    expect(restarted.getTimelineStamp('a', 'one')).not.toBe(branch.getTimelineStamp('a', 'one'))
})

it('fails closed on trigger loss, repairs stale stamps, and detects a gap even after identical DDL restoration', () => {
    const { db, read, store, path } = setup()
    db.exec(insert)
    const old = read()
    const trigger = 'timeline_messages_update'
    const ddl = db.query<{ sql: string }, [string]>('SELECT sql FROM sqlite_master WHERE name = ?').get(trigger)!.sql
    db.exec(`DROP TRIGGER ${trigger}; UPDATE messages SET seq = 2`)
    expect(store.getTimelineStamp('a', 'one')).toBeNull()
    db.exec(ddl)
    expect(read()).not.toBe(old)
    const before = read()
    db.exec(`DROP TRIGGER ${trigger}; CREATE TRIGGER ${trigger} AFTER UPDATE ON messages BEGIN SELECT 1; END;
        UPDATE messages SET seq = 3`)
    expect(store.getTimelineStamp('a', 'one')).toBeNull()
    const repaired = track(new Store(path, { timelineIndex: true }))
    const fresh = read()
    expect(fresh).not.toBe(before)
    expect(repaired.getTimelineStamp('a', 'one')).toBe(fresh)
    db.exec('UPDATE messages SET seq = 4')
    expect(read()).not.toBe(fresh)
    db.exec("DELETE FROM timeline_stamps WHERE session_id = 'a'")
    expect(store.getTimelineStamp('a', 'one')).toBeNull()
    expect(track(new Store(path, { timelineIndex: true })).getTimelineStamp('a', 'one')).toMatch(/^[0-9a-f]{32}$/)
    const restored = read()
    db.exec('DROP TABLE timeline_stamps')
    expect(store.getTimelineStamp('a', 'one')).toBeNull()
    const reopened = track(new Store(path, { timelineIndex: true }))
    expect(read()).not.toBe(restored)
    expect(reopened.getTimelineStamp('a', 'one')).toBe(read())
})

it('does not install triggers on a dark database; upgrades explicitly and preserves the index across a soft rollback', () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-dark-'))
    dirs.push(dir)
    const path = join(dir, 'db')
    const dark = track(new Store(path, { timelineIndex: false }))
    const db = track(new Database(path))
    db.exec("INSERT INTO sessions(id, namespace, created_at, updated_at) VALUES ('a', 'one', 1, 1)")
    expect(dark.getTimelineStamp('a', 'one')).toBeNull()
    expect(db.query("SELECT name FROM sqlite_master WHERE name GLOB 'timeline_*'").all()).toEqual([])
    const indexed = track(new Store(path, { timelineIndex: true }))
    const old = indexed.getTimelineStamp('a', 'one')
    expect(old).toMatch(/^[a-f0-9]{32}$/)
    const rollback = track(new Store(path, { timelineIndex: false }))
    expect(rollback.getTimelineStamp('a', 'one')).toBe(old)
    db.exec(insert)
    expect(indexed.getTimelineStamp('a', 'one')).not.toBe(old)
    expect(rollback.getTimelineStamp('a', 'one')).toBe(indexed.getTimelineStamp('a', 'one'))
})
