import { describe, it, expect } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { Store } from './index'
import { bumpAllMessageEpochsForSendTimeOrder, getMessageEpoch, messagePositionAt } from './messages'

function makeStore(): Store {
    return new Store(':memory:')
}

function makeSession(store: Store, tag: string) {
    return store.sessions.getOrCreateSession(tag, { path: `/tmp/${tag}` }, null, 'default')
}

function dbOf(store: Store): Database {
    return (store as unknown as { db: Database }).db
}

describe('send-time timeline order (0.2.83)', () => {
    it('positions a queued prompt at its send time and never moves it on invocation', () => {
        const store = makeStore()
        const session = makeSession(store, 'send-time-queued')
        const prompt = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'queued prompt' } }, 'local-1', null, 1_000)
        const reply = store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'earlier reply' } }, undefined, null, 2_000)
        const later = store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'later output' } }, undefined, null, 3_000)

        expect(store.messages.getMessagesByPosition(session.id, 50).map((m) => m.id)).toEqual([
            prompt.id, reply.id, later.id
        ])

        // The agent consumes the queued prompt much later: the row stays at its send position.
        store.messages.markMessagesInvoked(session.id, ['local-1'], 9_000)
        const stored = store.messages.getAllMessages(session.id).find((m) => m.id === prompt.id)!
        expect(stored.invokedAt).toBe(9_000)
        expect(store.messages.getMessagesByPosition(session.id, 50).map((m) => m.id)).toEqual([
            prompt.id, reply.id, later.id
        ])

        // The newest position (the cursor the tail sync anchors on) is also send-time based.
        expect(store.messages.getNewestMessagePosition(session.id)).toEqual({ at: 3_000, seq: later.seq })
    })

    it('positions a scheduled prompt at the scheduled moment, not its creation time', () => {
        const store = makeStore()
        const session = makeSession(store, 'send-time-scheduled')
        const scheduled = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'later' } }, 'local-s', 60_000, 1_000)
        const ordinary = store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'now' } }, undefined, null, 2_000)

        expect(messagePositionAt(scheduled)).toBe(60_000)
        expect(store.messages.getMessagesByPosition(session.id, 50).map((m) => m.id)).toEqual([
            ordinary.id, scheduled.id
        ])
    })

    it('orders pages and cursors by send time across equal timestamps with seq tie-break', () => {
        const store = makeStore()
        const session = makeSession(store, 'send-time-pages')
        const a = store.messages.addMessage(session.id, 'a', undefined, null, 1_000)
        const b = store.messages.addMessage(session.id, 'b', undefined, null, 1_000)
        const c = store.messages.addMessage(session.id, 'c', undefined, null, 2_000)

        const latest = store.messages.getMessagesByPosition(session.id, 2)
        expect(latest.map((m) => m.id)).toEqual([b.id, c.id])

        const older = store.messages.getMessagesByPosition(session.id, 2, { at: latest[0]!.createdAt, seq: latest[0]!.seq })
        expect(older.map((m) => m.id)).toEqual([a.id])
    })

    it('bumps every session epoch once for the new order, then never again', () => {
        const store = makeStore()
        const s1 = makeSession(store, 'epoch-1')
        const s2 = makeSession(store, 'epoch-2')
        store.messages.addMessage(s1.id, 'one')
        store.messages.addMessage(s2.id, 'two')

        expect(getMessageEpoch(dbOf(store), s1.id)).toBe(0)
        expect(getMessageEpoch(dbOf(store), s2.id)).toBe(0)
        expect(store.runSendTimeOrderEpochBump()).toBe(2)
        expect(getMessageEpoch(dbOf(store), s1.id)).toBe(1)
        expect(getMessageEpoch(dbOf(store), s2.id)).toBe(1)

        // Second start: marker in store_maintenance makes it a no-op.
        expect(store.runSendTimeOrderEpochBump()).toBe(0)
        expect(getMessageEpoch(dbOf(store), s1.id)).toBe(1)
    })

    it('bumpAllMessageEpochsForSendTimeOrder is callable directly on a fresh database', () => {
        const store = makeStore()
        const session = makeSession(store, 'epoch-direct')
        store.messages.bumpMessageEpoch(session.id)
        expect(bumpAllMessageEpochsForSendTimeOrder(dbOf(store))).toBe(1)
        expect(getMessageEpoch(dbOf(store), session.id)).toBe(2)
    })
})
