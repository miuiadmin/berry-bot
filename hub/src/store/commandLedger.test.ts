import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Store } from './index'
import {
    COMMAND_LEDGER_AUTO_PRUNE_EVERY,
    COMMAND_LEDGER_MAX_BODY_BYTES,
    COMMAND_LEDGER_PRUNE_BATCH,
    COMMAND_LEDGER_TTL_MS,
    CommandLedgerStore,
    PENDING_UNKNOWN_MS,
    fitsCommandLedgerBody,
    type CommandKey
} from './commandLedger'

/**
 * Real SQLite, both in memory and on disk: the ledger's claim is only as good
 * as what another connection (or a later process) can see, so the durability
 * and cross-connection cases run on a file, and the install cases watch
 * `sqlite_master` to prove an untouched database stays untouched.
 */

const tempDirs: string[] = []
const flags = ['BERRY_COMMAND_LEDGER', 'HAPI_COMMAND_LEDGER']
let saved: (string | undefined)[]
beforeEach(() => {
    saved = flags.map(k => process.env[k])
    for (const k of flags) delete process.env[k]
})

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
    flags.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k]
        else process.env[k] = saved[i]
    })
})

function tempDatabasePath(tag: string): string {
    const dir = mkdtempSync(join(tmpdir(), `berry-command-ledger-${tag}-`))
    tempDirs.push(dir)
    return join(dir, 'berry.db')
}

function makeStore(path = ':memory:'): Store {
    return new Store(path)
}

/** A session whose id is known (the store generates ids unless one is requested). */
function session(store: Store, id: string, namespace = 'default'): string {
    return store.sessions.getOrCreateSession(id, { path: '/tmp' }, null, namespace, undefined, undefined, undefined, id).id
}

function key(overrides: Partial<CommandKey> = {}): CommandKey {
    return { namespace: 'default', userId: 1, sessionId: 's1', commandId: 'cmd-1', ...overrides }
}

function hasTable(store: Store): boolean {
    const db = (store as unknown as { db: Database }).db
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'command_ledger'").get() !== null
}

function rows(store: Store): number {
    const db = (store as unknown as { db: Database }).db
    return (db.prepare('SELECT COUNT(*) AS n FROM command_ledger').get() as { n: number }).n
}

const entry = (state: 'completed' | 'failed' | 'unknown', status = 200, body: Record<string, unknown> | null = { ok: true }) =>
    ({ kind: 'restart', state, status, body })

describe('CommandLedgerStore: install', () => {
    it('touching nothing: a fresh Store has no table, and reads never create one', () => {
        const store = makeStore()
        expect(hasTable(store)).toBe(false)
        expect(store.commandLedger.get(key())).toBeNull()
        expect(store.commandLedger.peek(key(), 'fp')).toEqual({ type: 'absent' })
        expect(store.commandLedger.finish(key(), 'owner', entry('completed'))).toBe(false)
        expect(store.commandLedger.release(key(), 'owner')).toBe(false)
        expect(store.commandLedger.pruneExpired()).toBe(0)
        expect(hasTable(store)).toBe(false)
        store.close()
    })

    it('the first claim for a live session installs the table', () => {
        const store = makeStore()
        session(store, 's1')
        expect(store.commandLedger.claim(key(), 'restart', 'fp-1').type).toBe('claimed')
        expect(hasTable(store)).toBe(true)
        store.close()
    })

    it('indexes the session (cascade deletes) and the expiry walk', () => {
        const store = makeStore()
        session(store, 's1')
        expect(store.commandLedger.claim(key(), 'restart', 'fp-1').type).toBe('claimed')
        const db = (store as unknown as { db: Database }).db
        const names = new Set(
            (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'command_ledger'").all() as Array<{ name: string }>)
                .map((row) => row.name)
        )
        expect(names.has('idx_command_ledger_session')).toBe(true)
        expect(names.has('idx_command_ledger_updated')).toBe(true)
        const plan = db.prepare('EXPLAIN QUERY PLAN DELETE FROM command_ledger WHERE session_id = ?').all('s1') as Array<{ detail: string }>
        expect(plan.map((row) => row.detail).join('\n')).toContain('idx_command_ledger_session')
        store.close()
    })

    it('a prewarmed ledger opens read-only while another WAL connection owns the write lock', () => {
        process.env.BERRY_COMMAND_LEDGER = '1'
        const path = tempDatabasePath('reader')
        const writer = makeStore(path)
        session(writer, 's1')
        writer.commandLedger.claim(key(), 'send', 'fp')
        const lock = new Database(path)
        try {
            lock.exec('BEGIN IMMEDIATE')
            const reader = makeStore(path)
            try { expect(reader.commandLedger.get(key())?.state).toBe('pending') }
            finally { reader.close() }
        } finally {
            lock.exec('ROLLBACK')
            lock.close()
            writer.close()
        }
    })

    it('a claim for a session that is not there installs nothing and records nothing', () => {
        const store = makeStore()
        expect(store.commandLedger.claim(key(), 'restart', 'fp-1')).toEqual({ type: 'missing' })
        expect(hasTable(store)).toBe(false)
        store.close()
    })

    it('BERRY_COMMAND_LEDGER=1 pre-installs at open, =0 refuses to write while reads stay', () => {
        const path = tempDatabasePath('env')
        process.env.BERRY_COMMAND_LEDGER = '1'
        const warm = makeStore(path)
        expect(hasTable(warm)).toBe(true)
        session(warm, 's1')
        const claimed = warm.commandLedger.claim(key(), 'restart', 'fp-1')
        expect(claimed.type).toBe('claimed')
        expect(warm.commandLedger.finish(key(), (claimed as { owner: string }).owner, entry('completed'))).toBe(true)
        warm.close()

        process.env.BERRY_COMMAND_LEDGER = '0'
        const off = makeStore(path)
        // Nothing is written and nothing is installed — but what was recorded before is still readable.
        expect(off.commandLedger.get(key())).toMatchObject({ kind: 'restart', state: 'completed', status: 200 })
        expect(off.commandLedger.peek(key(), 'fp-1')).toMatchObject({ type: 'match' })
        session(off, 's2')
        expect(off.commandLedger.claim(key({ sessionId: 's2', commandId: 'cmd-2' }), 'restart', 'fp-2')).toEqual({ type: 'missing' })
        expect(off.commandLedger.finish(key(), 'whoever', entry('failed'))).toBe(false)
        expect(off.commandLedger.release(key(), (claimed as { owner: string }).owner)).toBe(false)
        expect(rows(off)).toBe(1)
        off.close()
    })
})

describe('CommandLedgerStore: claim', () => {
    it('claims once per key and hands later callers the record', () => {
        const store = makeStore()
        session(store, 's1')
        const first = store.commandLedger.claim(key(), 'restart', 'fp-1')
        expect(first).toEqual({ type: 'claimed', owner: expect.any(String) })

        const again = store.commandLedger.claim(key(), 'restart', 'fp-1')
        expect(again).toEqual({ type: 'existing', entry: { kind: 'restart', state: 'pending', status: 0, body: null } })
        // Not a second executor, not a preemption: the same row, still pending.
        expect(store.commandLedger.get(key())?.state).toBe('pending')

        expect(store.commandLedger.claim(key(), 'restart', 'fp-other')).toEqual({ type: 'conflict' })
        expect(store.commandLedger.claim(key(), 'stop', 'fp-1')).toEqual({ type: 'conflict' })
        store.close()
    })

    it('separates namespaces, users and command ids', () => {
        const store = makeStore()
        session(store, 's1')
        session(store, 'other')
        session(store, 'tenant-s', 'tenant')

        // The same session id in another namespace is not this namespace's session.
        expect(store.commandLedger.claim(key({ sessionId: 'tenant-s' }), 'restart', 'fp')).toEqual({ type: 'missing' })
        expect(store.commandLedger.claim(key({ namespace: 'tenant', sessionId: 's1' }), 'restart', 'fp')).toEqual({ type: 'missing' })

        expect(store.commandLedger.claim(key({ userId: 1 }), 'restart', 'fp').type).toBe('claimed')
        expect(store.commandLedger.claim(key({ userId: 2 }), 'restart', 'fp').type).toBe('claimed')
        expect(store.commandLedger.claim(key({ commandId: 'cmd-2' }), 'restart', 'fp').type).toBe('claimed')
        expect(store.commandLedger.claim(key({ sessionId: 'other' }), 'restart', 'fp').type).toBe('claimed')
        expect(rows(store)).toBe(4)
        store.close()
    })

    it('a stale pending claim is read as unknown, never re-claimed, and still finishable by its owner', () => {
        const store = makeStore()
        session(store, 's1')
        const at = 1_000_000
        const claimed = store.commandLedger.claim(key(), 'restart', 'fp-1', at)
        expect(claimed.type).toBe('claimed')

        const late = at + PENDING_UNKNOWN_MS + 1
        expect(store.commandLedger.get(key(), late)?.state).toBe('unknown')
        expect(store.commandLedger.claim(key(), 'restart', 'fp-1', late))
            .toEqual({ type: 'existing', entry: { kind: 'restart', state: 'unknown', status: 0, body: null } })
        expect(store.commandLedger.claim(key(), 'restart', 'fp-1', late).type).toBe('existing')

        // Late completion by the same owner: the row was pending all along.
        expect(store.commandLedger.finish(key(), (claimed as { owner: string }).owner, entry('completed', 200, { done: true }), late)).toBe(true)
        expect(store.commandLedger.get(key(), late + 1)).toMatchObject({ state: 'completed', status: 200, body: { done: true } })
        store.close()
    })
})

describe('CommandLedgerStore: finish', () => {
    it('records the outcome for the persisted owner only', () => {
        const store = makeStore()
        session(store, 's1')
        const claimed = store.commandLedger.claim(key(), 'restart', 'fp-1')
        const owner = (claimed as { owner: string }).owner

        expect(store.commandLedger.finish(key(), 'not-the-owner', entry('completed'))).toBe(false)
        expect(store.commandLedger.finish(key(), owner, { kind: 'stop', state: 'completed', status: 200, body: null })).toBe(false)
        expect(store.commandLedger.finish(key(), owner, { kind: 'restart', state: 'pending' as 'completed', status: 0, body: null })).toBe(false)
        expect(store.commandLedger.get(key())?.state).toBe('pending')

        expect(store.commandLedger.finish(key(), owner, entry('completed', 200, { ok: true }))).toBe(true)
        expect(store.commandLedger.get(key())).toEqual({ kind: 'restart', state: 'completed', status: 200, body: { ok: true } })

        // Terminal: a second finish by the same owner changes nothing.
        expect(store.commandLedger.finish(key(), owner, entry('failed', 500))).toBe(false)
        expect(store.commandLedger.get(key())?.state).toBe('completed')
        store.close()
    })

    it('records failure and recorded-uncertainty the same way', () => {
        const store = makeStore()
        session(store, 's1')
        session(store, 's2')
        const a = store.commandLedger.claim(key(), 'restart', 'fp-a')
        expect(store.commandLedger.finish(key(), (a as { owner: string }).owner, entry('failed', 500, { error: 'boom' }))).toBe(true)
        expect(store.commandLedger.get(key())).toEqual({ kind: 'restart', state: 'failed', status: 500, body: { error: 'boom' } })

        const b = store.commandLedger.claim(key({ sessionId: 's2', commandId: 'cmd-2' }), 'restart', 'fp-b')
        expect(store.commandLedger.finish(key({ sessionId: 's2', commandId: 'cmd-2' }), (b as { owner: string }).owner, entry('unknown', 502, null))).toBe(true)
        expect(store.commandLedger.get(key({ sessionId: 's2', commandId: 'cmd-2' }))).toEqual({ kind: 'restart', state: 'unknown', status: 502, body: null })
        store.close()
    })

    it('bounds the recorded response: an oversized body is refused, the row stays claimable', () => {
        const store = makeStore()
        session(store, 's1')
        const claimed = store.commandLedger.claim(key(), 'restart', 'fp-1')
        const owner = (claimed as { owner: string }).owner
        const oversized = { blob: 'x'.repeat(COMMAND_LEDGER_MAX_BODY_BYTES) }

        expect(fitsCommandLedgerBody(oversized)).toBe(false)
        expect(fitsCommandLedgerBody({ ok: true })).toBe(true)
        expect(fitsCommandLedgerBody(null)).toBe(true)
        expect(store.commandLedger.finish(key(), owner, { kind: 'restart', state: 'completed', status: 200, body: oversized })).toBe(false)
        expect(store.commandLedger.get(key())?.state).toBe('pending')

        // The route stores a reference in place of the message and finishes again.
        const reference = { messageRef: 'messages/1234' }
        expect(store.commandLedger.finish(key(), owner, { kind: 'restart', state: 'completed', status: 200, body: reference })).toBe(true)
        expect(store.commandLedger.get(key())?.body).toEqual({ messageRef: 'messages/1234' })
        store.close()
    })

    it('a body that is not an object is refused', () => {
        const store = makeStore()
        session(store, 's1')
        const claimed = store.commandLedger.claim(key(), 'restart', 'fp-1')
        const owner = (claimed as { owner: string }).owner
        expect(store.commandLedger.finish(key(), owner, { kind: 'restart', state: 'completed', status: 200, body: ['not', 'a', 'record'] as unknown as Record<string, unknown> })).toBe(false)
        expect(store.commandLedger.get(key())?.state).toBe('pending')
        store.close()
    })
})

describe('CommandLedgerStore: release', () => {
    it('gives a definitely-unexecuted claim back to its owner only, inside the pending window', () => {
        const store = makeStore()
        session(store, 's1')
        const at = 5_000_000
        const claimed = store.commandLedger.claim(key(), 'restart', 'fp-1', at)
        const owner = (claimed as { owner: string }).owner

        expect(store.commandLedger.release(key(), 'not-the-owner', at + 1)).toBe(false)
        expect(store.commandLedger.get(key(), at + 1)?.state).toBe('pending')
        expect(store.commandLedger.release(key(), owner, at + 1)).toBe(true)
        expect(store.commandLedger.get(key())).toBeNull()
        expect(rows(store)).toBe(0)

        // A released key starts over: a fresh claim, a fresh owner.
        const reclaimed = store.commandLedger.claim(key(), 'restart', 'fp-1', at + 2)
        expect(reclaimed.type).toBe('claimed')
        expect((reclaimed as { owner: string }).owner).not.toBe(owner)
        store.close()
    })

    it('refuses to release a claim that already reads as unknown', () => {
        const store = makeStore()
        session(store, 's1')
        const at = 5_000_000
        const claimed = store.commandLedger.claim(key(), 'restart', 'fp-1', at)
        const owner = (claimed as { owner: string }).owner
        const late = at + PENDING_UNKNOWN_MS + 1

        expect(store.commandLedger.get(key(), late)?.state).toBe('unknown')
        expect(store.commandLedger.release(key(), owner, late)).toBe(false)
        expect(store.commandLedger.get(key(), late)?.state).toBe('unknown')
        // ... and the owner can still be the one to settle it.
        expect(store.commandLedger.finish(key(), owner, entry('completed'), late)).toBe(true)
        store.close()
    })
})

describe('CommandLedgerStore: across connections and restarts', () => {
    it('a second connection sees the claim and the persisted owner settles it', () => {
        const path = tempDatabasePath('two-connections')
        const a = makeStore(path)
        session(a, 's1')
        const claimed = a.commandLedger.claim(key(), 'restart', 'fp-1')
        const owner = (claimed as { owner: string }).owner

        const db = new Database(path, { create: true, readwrite: true, strict: true })
        try {
            db.exec('PRAGMA busy_timeout = 5000')
            db.exec('PRAGMA foreign_keys = ON')
            const b = new CommandLedgerStore(db)
            expect(b.claim(key(), 'restart', 'fp-1')).toEqual({ type: 'existing', entry: { kind: 'restart', state: 'pending', status: 0, body: null } })
            expect(b.claim(key(), 'restart', 'fp-other')).toEqual({ type: 'conflict' })
            // The owner token is worth as much on this connection as on the one that claimed.
            expect(b.finish(key(), owner, entry('completed', 200, { via: 'second-connection' }))).toBe(true)
            expect(b.get(key())).toMatchObject({ state: 'completed', body: { via: 'second-connection' } })
        } finally {
            db.close()
        }
        expect(a.commandLedger.get(key())?.state).toBe('completed')
        a.close()
    })

    it('a restart replays the record instead of running again', () => {
        const path = tempDatabasePath('restart')
        const first = makeStore(path)
        session(first, 's1')
        const claimed = first.commandLedger.claim(key(), 'restart', 'fp-1')
        const owner = (claimed as { owner: string }).owner
        expect(first.commandLedger.finish(key(), owner, entry('completed', 200, { answer: 42 }))).toBe(true)
        first.close()

        const second = makeStore(path)
        expect(second.commandLedger.claim(key(), 'restart', 'fp-1')).toEqual({
            type: 'existing', entry: { kind: 'restart', state: 'completed', status: 200, body: { answer: 42 } }
        })
        expect(second.commandLedger.get(key())?.body).toEqual({ answer: 42 })
        second.close()
    })

    it('a pending claim survives a restart and its owner can finish it there', () => {
        const path = tempDatabasePath('pending-restart')
        const first = makeStore(path)
        session(first, 's1')
        const claimed = first.commandLedger.claim(key(), 'restart', 'fp-1', 1_000_000)
        const owner = (claimed as { owner: string }).owner
        first.close()

        const second = makeStore(path)
        expect(second.commandLedger.get(key(), 1_000_001)?.state).toBe('pending')
        expect(second.commandLedger.finish(key(), owner, entry('completed'), 1_500_000)).toBe(true)
        second.close()
    })
})

describe('CommandLedgerStore: a deleted session', () => {
    it('takes its commands with it, and a session recreated under the same id starts clean', () => {
        const store = makeStore()
        session(store, 's1')
        const claimed = store.commandLedger.claim(key(), 'restart', 'fp-1')
        const owner = (claimed as { owner: string }).owner
        expect(store.commandLedger.finish(key(), owner, entry('completed', 200, { old: true }))).toBe(true)

        expect(store.sessions.deleteSession('s1', 'default')).toBe(true)
        expect(store.commandLedger.get(key())).toBeNull()
        // The owner's late finish has nothing left to settle.
        expect(store.commandLedger.finish(key(), owner, entry('completed'))).toBe(false)

        // A new session under the same id: the old receipt is unreachable, a
        // new claim of the same command id is a new command.
        session(store, 's1')
        const fresh = store.commandLedger.claim(key(), 'restart', 'fp-1')
        expect(fresh).toEqual({ type: 'claimed', owner: expect.any(String) })
        expect((fresh as { owner: string }).owner).not.toBe(owner)
        expect(store.commandLedger.get(key())?.state).toBe('pending')
        store.close()
    })

    it('serves and finishes nothing once the session row is gone, even when a row survived a non-cascading delete', () => {
        const path = tempDatabasePath('revoked')
        const store = makeStore(path)
        session(store, 's1')
        const claimed = store.commandLedger.claim(key(), 'restart', 'fp-1')
        const owner = (claimed as { owner: string }).owner
        expect(store.commandLedger.finish(key(), owner, entry('completed', 200, { done: true }))).toBe(true)

        // A connection with foreign keys off removes the session without the cascade.
        const db = new Database(path, { create: true, readwrite: true, strict: true })
        try {
            db.exec('PRAGMA foreign_keys = OFF')
            db.exec("DELETE FROM sessions WHERE id = 's1'")
            // The row is still there — and still worthless: every read refuses it.
            expect((db.prepare('SELECT COUNT(*) AS n FROM command_ledger').get() as { n: number }).n).toBe(1)
        } finally {
            db.close()
        }

        expect(store.commandLedger.get(key())).toBeNull()
        expect(store.commandLedger.peek(key(), 'fp-1')).toEqual({ type: 'absent' })
        expect(store.commandLedger.claim(key(), 'restart', 'fp-1')).toEqual({ type: 'missing' })
        expect(store.commandLedger.finish(key(), owner, entry('completed'))).toBe(false)
        session(store, 's1')
        expect(store.commandLedger.get(key())).toBeNull()
        expect(store.commandLedger.claim(key(), 'restart', 'fp-1').type).toBe('claimed')
        store.close()
    })
})

describe('CommandLedgerStore: peek', () => {
    it('answers absent, match and conflict without writing', () => {
        const store = makeStore()
        expect(store.commandLedger.peek(key(), 'fp-1')).toEqual({ type: 'absent' })
        expect(hasTable(store)).toBe(false)

        session(store, 's1')
        const claimed = store.commandLedger.claim(key(), 'restart', 'fp-1')
        expect(store.commandLedger.finish(key(), (claimed as { owner: string }).owner, entry('completed', 201, { ok: true }))).toBe(true)

        expect(store.commandLedger.peek(key(), 'fp-1')).toEqual({ type: 'match', entry: { kind: 'restart', state: 'completed', status: 201, body: { ok: true } } })
        expect(store.commandLedger.peek(key(), 'fp-1', 'restart')).toEqual({ type: 'match', entry: { kind: 'restart', state: 'completed', status: 201, body: { ok: true } } })
        expect(store.commandLedger.peek(key(), 'fp-other')).toEqual({ type: 'conflict' })
        expect(store.commandLedger.peek(key(), 'fp-1', 'stop')).toEqual({ type: 'conflict' })
        expect(store.commandLedger.peek(key({ commandId: 'nope' }), 'fp-1')).toEqual({ type: 'absent' })
        store.close()
    })
})

describe('CommandLedgerStore: automatic prune', () => {
    it('prunes expired rows while new commands are claimed', () => {
        const store = makeStore()
        session(store, 's1')
        const now = Date.now()
        const stale = now - COMMAND_LEDGER_TTL_MS - 1
        const ledger = new CommandLedgerStore((store as unknown as { db: Database }).db, { autoPruneEvery: 3 })

        for (const commandId of ['old', 'old-2']) {
            const claim = ledger.claim(key({ commandId }), 'restart', commandId, stale)
            if (claim.type !== 'claimed') throw new Error('expected new claim')
            expect(ledger.finish(key({ commandId }), claim.owner, entry('completed'), stale)).toBe(true)
        }

        // The third new claim triggers the opportunistic prune.
        expect(ledger.claim(key({ commandId: 'fresh' }), 'restart', 'fp-fresh', now).type).toBe('claimed')
        expect(ledger.get(key({ commandId: 'old' }))).toBeNull()
        expect(ledger.get(key({ commandId: 'old-2' }))).toBeNull()
        expect(ledger.get(key({ commandId: 'fresh' }))?.state).toBe('pending')
        store.close()
    })

    it('the Store\'s own ledger prunes at its default rate', () => {
        const store = makeStore()
        session(store, 's1')
        const now = Date.now()
        const stale = now - COMMAND_LEDGER_TTL_MS - 1
        const old = store.commandLedger.claim(key({ commandId: 'old' }), 'restart', 'fp-old', stale)
        if (old.type !== 'claimed') throw new Error('expected new claim')
        expect(store.commandLedger.finish(key({ commandId: 'old' }), old.owner, entry('failed'), stale)).toBe(true)

        for (let i = 0; i < COMMAND_LEDGER_AUTO_PRUNE_EVERY; i += 1) {
            expect(store.commandLedger.claim(key({ commandId: `n-${i}` }), 'restart', `fp-${i}`, now).type).toBe('claimed')
        }
        expect(store.commandLedger.get(key({ commandId: 'old' }))).toBeNull()
        expect(store.commandLedger.get(key({ commandId: 'n-0' }))?.state).toBe('pending')
        store.close()
    })
})

describe('CommandLedgerStore: TTL', () => {
    it('prunes expired rows in bounded batches, oldest first, by the index', () => {
        const store = makeStore()
        session(store, 's1')
        const now = Date.now()
        const stale = now - COMMAND_LEDGER_TTL_MS - 1
        // Six expired commands and one fresh one.
        for (let i = 1; i <= 6; i += 1) {
            const claimed = store.commandLedger.claim(key({ commandId: `old-${i}` }), 'restart', `fp-${i}`, stale)
            expect(claimed.type).toBe('claimed')
            expect(store.commandLedger.finish(key({ commandId: `old-${i}` }), (claimed as { owner: string }).owner, entry('completed'), stale)).toBe(true)
        }
        expect(store.commandLedger.claim(key({ commandId: 'fresh' }), 'restart', 'fp-fresh', now).type).toBe('claimed')
        expect(rows(store)).toBe(7)

        expect(store.commandLedger.pruneExpired(now, 2)).toBe(2)
        expect(store.commandLedger.pruneExpired(now, 2)).toBe(2)
        expect(store.commandLedger.pruneExpired(now, COMMAND_LEDGER_PRUNE_BATCH)).toBe(2)
        expect(store.commandLedger.pruneExpired(now)).toBe(0)
        expect(store.commandLedger.get(key({ commandId: 'old-6' }))).toBeNull()
        expect(store.commandLedger.get(key({ commandId: 'fresh' }))?.state).toBe('pending')
        expect(rows(store)).toBe(1)

        const db = (store as unknown as { db: Database }).db
        const plan = db.prepare(
            'EXPLAIN QUERY PLAN DELETE FROM command_ledger WHERE rowid IN (SELECT rowid FROM command_ledger WHERE updated_at < ? ORDER BY updated_at LIMIT ?)'
        ).all(now, 10) as Array<{ detail: string }>
        expect(plan.map((row) => row.detail).join('\n')).toContain('idx_command_ledger_updated')
        store.close()
    })
})
