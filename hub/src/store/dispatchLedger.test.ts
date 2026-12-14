import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Store } from './index'
import {
    COMMAND_DISPATCH_PRUNE_BATCH,
    COMMAND_DISPATCH_TTL_MS,
    type CommandKey
} from './dispatchLedger'

/**
 * Real SQLite, in memory and on disk: a dispatch reference is only worth
 * what a later process can read back, so the restart cases run on a file,
 * and the install cases watch `sqlite_master` to prove an untouched
 * database stays untouched.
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
    const dir = mkdtempSync(join(tmpdir(), `berry-command-dispatch-${tag}-`))
    tempDirs.push(dir)
    return join(dir, 'berry.db')
}

function makeStore(path = ':memory:'): Store {
    return new Store(path)
}

function session(store: Store, id: string, namespace = 'default'): string {
    return store.sessions.getOrCreateSession(id, { path: '/tmp' }, null, namespace, undefined, undefined, undefined, id).id
}

function key(overrides: Partial<CommandKey> = {}): CommandKey {
    return { namespace: 'default', userId: 1, sessionId: 's1', commandId: 'cmd-1', ...overrides }
}

function hasTable(store: Store): boolean {
    const db = (store as unknown as { db: Database }).db
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'command_dispatch'").get() !== null
}

function rows(store: Store): number {
    const db = (store as unknown as { db: Database }).db
    return (db.prepare('SELECT COUNT(*) AS n FROM command_dispatch').get() as { n: number }).n
}

describe('CommandDispatchStore: install', () => {
    it('touching nothing: a fresh Store has no table, and reads never create one', () => {
        const store = makeStore()
        expect(hasTable(store)).toBe(false)
        expect(store.commandLedger.dispatch.reference(key())).toBeNull()
        expect(store.commandLedger.dispatch.pruneExpired()).toBe(0)
        expect(hasTable(store)).toBe(false)
        store.close()
    })

    it('the first record for a live session installs the table', () => {
        const store = makeStore()
        session(store, 's1')
        store.commandLedger.dispatch.record(key(), 'send', 'local-1')
        expect(hasTable(store)).toBe(true)
        store.close()
    })

    it('a record for a session that is not there installs nothing and records nothing', () => {
        const store = makeStore()
        store.commandLedger.dispatch.record(key(), 'send', 'local-1')
        expect(hasTable(store)).toBe(false)
        store.close()
    })

    it('BERRY_COMMAND_LEDGER=1 pre-installs at open, =0 refuses to write while reads stay', () => {
        const path = tempDatabasePath('env')
        process.env.BERRY_COMMAND_LEDGER = '1'
        const warm = makeStore(path)
        expect(hasTable(warm)).toBe(true)
        session(warm, 's1')
        warm.commandLedger.dispatch.record(key(), 'send', 'local-1')
        expect(warm.commandLedger.dispatch.reference(key())).toBe('local-1')
        warm.close()

        process.env.BERRY_COMMAND_LEDGER = '0'
        const off = makeStore(path)
        // Nothing new is written — but what was recorded before is still readable.
        expect(off.commandLedger.dispatch.reference(key())).toBe('local-1')
        session(off, 's2')
        off.commandLedger.dispatch.record(key({ sessionId: 's2', commandId: 'cmd-2' }), 'send', 'local-2')
        expect(rows(off)).toBe(1)
        off.close()
    })
})

describe('CommandDispatchStore: record and read', () => {
    it('serves the reference only for its own key, kind, namespace and session', () => {
        const store = makeStore()
        session(store, 's1')
        session(store, 'other')
        session(store, 'tenant-s', 'tenant')
        const dispatch = store.commandLedger.dispatch

        dispatch.record(key(), 'send', 'local-1')
        expect(dispatch.reference(key())).toBe('local-1')
        expect(dispatch.reference(key(), 'send')).toBe('local-1')
        expect(dispatch.reference(key(), 'cancel')).toBeNull()
        expect(dispatch.reference(key({ commandId: 'cmd-2' }))).toBeNull()
        expect(dispatch.reference(key({ userId: 2 }))).toBeNull()
        expect(dispatch.reference(key({ sessionId: 'other' }))).toBeNull()
        expect(dispatch.reference(key({ sessionId: 'tenant-s' }))).toBeNull()
        expect(dispatch.reference(key({ namespace: 'tenant', sessionId: 's1' }))).toBeNull()
        store.close()
    })

    it('records write-once per key: a repeat of the same command changes nothing', () => {
        const store = makeStore()
        session(store, 's1')
        const dispatch = store.commandLedger.dispatch
        dispatch.record(key(), 'send', 'local-1')
        // A re-claim of the same command carries the same fingerprint and the
        // same reference; the first record stands either way.
        dispatch.record(key(), 'send', 'local-1')
        expect(dispatch.reference(key())).toBe('local-1')
        expect(rows(store)).toBe(1)
        store.close()
    })

    it('separates users and command ids', () => {
        const store = makeStore()
        session(store, 's1')
        const dispatch = store.commandLedger.dispatch
        dispatch.record(key({ userId: 1, commandId: 'cmd-1' }), 'send', 'local-a')
        dispatch.record(key({ userId: 2, commandId: 'cmd-1' }), 'send', 'local-b')
        dispatch.record(key({ userId: 1, commandId: 'cmd-2' }), 'send', 'local-c')
        expect(rows(store)).toBe(3)
        expect(dispatch.reference(key({ userId: 2, commandId: 'cmd-1' }))).toBe('local-b')
        store.close()
    })
})

describe('CommandDispatchStore: across restarts and session lifetime', () => {
    it('a restart reads the reference back, and the ledger carries it as its own sub-store', () => {
        const path = tempDatabasePath('restart')
        const first = makeStore(path)
        session(first, 's1')
        first.commandLedger.dispatch.record(key(), 'send', 'local-1')
        first.close()

        const second = makeStore(path)
        expect(second.commandLedger.dispatch.reference(key())).toBe('local-1')
        second.close()
    })

    it('a deleted session takes its references with it, and a recreated id starts clean', () => {
        const store = makeStore()
        session(store, 's1')
        store.commandLedger.dispatch.record(key(), 'send', 'local-1')
        expect(store.sessions.deleteSession('s1', 'default')).toBe(true)
        expect(store.commandLedger.dispatch.reference(key())).toBeNull()

        session(store, 's1')
        expect(store.commandLedger.dispatch.reference(key())).toBeNull()
        expect(store.commandLedger.dispatch.reference(key({ commandId: 'cmd-9' }))).toBeNull()
        store.commandLedger.dispatch.record(key(), 'send', 'local-2')
        expect(store.commandLedger.dispatch.reference(key())).toBe('local-2')
        store.close()
    })

    it('serves nothing once the session row is gone, even when a row survived a non-cascading delete', () => {
        const path = tempDatabasePath('revoked')
        const store = makeStore(path)
        session(store, 's1')
        store.commandLedger.dispatch.record(key(), 'send', 'local-1')

        const db = new Database(path, { create: true, readwrite: true, strict: true })
        try {
            db.exec('PRAGMA foreign_keys = OFF')
            db.exec("DELETE FROM sessions WHERE id = 's1'")
            expect((db.prepare('SELECT COUNT(*) AS n FROM command_dispatch').get() as { n: number }).n).toBe(1)
        } finally {
            db.close()
        }

        expect(store.commandLedger.dispatch.reference(key())).toBeNull()
        store.close()
    })
})

describe('CommandDispatchStore: TTL', () => {
    it('prunes expired references in bounded batches, oldest first, and stops reading past expiry', () => {
        const store = makeStore()
        session(store, 's1')
        const dispatch = store.commandLedger.dispatch
        const now = Date.now()
        const stale = now - COMMAND_DISPATCH_TTL_MS - 1
        dispatch.record(key({ commandId: 'old-1' }), 'send', 'local-old-1', stale)
        dispatch.record(key({ commandId: 'old-2' }), 'send', 'local-old-2', stale)
        dispatch.record(key({ commandId: 'fresh' }), 'send', 'local-fresh', now)
        expect(rows(store)).toBe(3)

        // Past expiry the reference is already unreadable, prune or no prune.
        expect(dispatch.reference(key({ commandId: 'old-1' }), 'send', now)).toBeNull()

        expect(dispatch.pruneExpired(now, 2)).toBe(2)
        expect(dispatch.pruneExpired(now, COMMAND_DISPATCH_PRUNE_BATCH)).toBe(0)
        expect(dispatch.reference(key({ commandId: 'fresh' }))).toBe('local-fresh')
        expect(rows(store)).toBe(1)
        store.close()
    })

    it('retains explicit unknown across TTL, including its localId guard, and clears a released reference', () => {
        const store = makeStore()
        session(store, 's1')
        const ledger = store.commandLedger
        const now = Date.now(), then = now - COMMAND_DISPATCH_TTL_MS - 1
        const first = ledger.claim(key(), 'send', 'a', then, 'a')
        if (first.type !== 'claimed') throw new Error('expected claim')
        expect(ledger.release(key(), first.owner, then)).toBe(true)
        expect(ledger.dispatch.reference(key(), 'send', then)).toBeNull()
        const second = ledger.claim(key(), 'send', 'b', then, 'b')
        if (second.type !== 'claimed') throw new Error('expected claim')
        expect(ledger.finish(key(), second.owner, { kind: 'send', state: 'unknown', status: 503, body: null }, then)).toBe(true)
        expect(ledger.pruneExpired(now)).toBe(0)
        expect(ledger.dispatch.reference(key(), 'send', now)).toBe('b')
        expect(ledger.claim(key(), 'send', 'b', now, 'b').type).toBe('existing')
        expect(ledger.claim(key({ commandId: 'new' }), 'send', 'b', now, 'b').type).toBe('conflict')
        store.close()
    })

    it('keeps fresh owners in control and never overwrites a late finish during recovery', () => {
        const store = makeStore()
        session(store, 's1')
        const ledger = store.commandLedger, now = Date.now()
        const claim = ledger.claim(key(), 'send', 'fp', now, 'a')
        if (claim.type !== 'claimed') throw new Error('expected claim')
        store.messages.addMessage('s1', { role: 'user' }, 'a')
        expect(ledger.recoverSend(key(), () => true, true, now)).toBeNull()
        const late = now + COMMAND_DISPATCH_TTL_MS + 1
        expect(ledger.recoverSend(key(), () => {
            expect(ledger.finish(key(), claim.owner, { kind: 'send', state: 'failed', status: 409, body: {} }, late)).toBe(true)
            return true
        }, true, late)).toBeNull()
        expect(ledger.get(key())?.state).toBe('failed')
        expect(ledger.dispatch.reference(key(), 'send', late)).toBe('a')
        expect(ledger.pruneExpired(late + COMMAND_DISPATCH_TTL_MS + 1)).toBe(1)
        expect(rows(store)).toBe(0)
        store.close()
    })

    it('the command ledger retains pending claims and their references together', () => {
        const store = makeStore()
        session(store, 's1')
        const now = Date.now()
        const stale = now - COMMAND_DISPATCH_TTL_MS - 1
        store.commandLedger.claim(key({ commandId: 'old' }), 'send', 'fp-old', stale)
        store.commandLedger.dispatch.record(key({ commandId: 'old' }), 'send', 'local-old', stale)
        store.commandLedger.claim(key({ commandId: 'fresh' }), 'send', 'fp-fresh', now)
        store.commandLedger.dispatch.record(key({ commandId: 'fresh' }), 'send', 'local-fresh', now)

        expect(store.commandLedger.pruneExpired(now, 10)).toBe(0)
        expect(store.commandLedger.dispatch.reference(key({ commandId: 'old' }))).toBe('local-old')
        expect(store.commandLedger.claim(key({ commandId: 'old' }), 'send', 'fp-old', now).type).toBe('existing')
        expect(store.commandLedger.dispatch.reference(key({ commandId: 'fresh' }))).toBe('local-fresh')
        store.close()
    })
})
