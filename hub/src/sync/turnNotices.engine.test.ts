import { afterEach, describe, expect, it } from 'bun:test'
import { getFlavorLabel } from '@berry/protocol'
import type { SyncEvent } from '@berry/protocol/types'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

/** The engine's own wiring: a launcher's `ready` row reaching the hub is what makes the hub look at the turn. */
describe('SyncEngine: the hub speaking about a turn', () => {
    const stores: Store[] = []
    afterEach(() => { for (const store of stores.splice(0)) store.close() })

    function setup() {
        const store = new Store(':memory:')
        stores.push(store)
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        engine.stop()
        const session = engine.getOrCreateSession(
            `turn-notices-engine-${Math.random().toString(36).slice(2, 8)}`,
            { path: '/tmp/project', host: 'localhost', flavor: 'dsh' },
            null,
            'default'
        )
        const add = (content: unknown) => store.messages.addMessageSweepingLiveSnapshots(session.id, content).message
        const readyEvent = (message: { id: string; seq: number; localId: string | null; content: unknown; createdAt: number; invokedAt: number | null }) =>
            ({
                type: 'message-received', sessionId: session.id,
                message: { id: message.id, seq: message.seq, localId: message.localId, content: message.content, createdAt: message.createdAt, invokedAt: message.invokedAt }
            }) as SyncEvent
        return { store, engine, sessionId: session.id, add, readyEvent }
    }

    const prompt = { role: 'user', content: { type: 'text', text: 'continue' }, meta: { sentFrom: 'cli' } }
    const thinking = (characters: number) => ({ role: 'agent', content: { type: 'codex', data: { type: 'reasoning', message: 't'.repeat(characters), id: 'r' } } })
    const text = (message: string) => ({ role: 'agent', content: { type: 'codex', data: { type: 'message', message } } })
    const ready = () => ({ role: 'agent', content: { id: 'e', type: 'event', data: { type: 'ready' } } })

    it('writes one line and fans it out when a turn ends on a thinking block', () => {
        const { store, engine, sessionId, add, readyEvent } = setup()
        add(prompt)
        add(thinking(12))
        const readyRow = add(ready())
        const seen: SyncEvent[] = []
        engine.subscribe((event) => { seen.push(event) })
        engine.handleRealtimeEvent(readyEvent(readyRow))
        const rows = store.messages.getMessages(sessionId, 200)
        expect(rows.length).toBe(4)
        expect(rows[3]!.content).toMatchObject({
            role: 'agent',
            content: { type: 'event', data: { type: 'message', message: `${getFlavorLabel('dsh')} ended this turn without a text reply. Its last output was a thinking block (12 characters). Send a message to continue.` } }
        })
        // The hub's own line goes out as a `message-received` of its own (the ready event itself is the other one).
        expect(seen.filter((event) => event.type === 'message-received' && event.message?.id === rows[3]!.id)).toHaveLength(1)
    })

    it('writes nothing when the turn ended with a text reply', () => {
        const { store, engine, sessionId, add, readyEvent } = setup()
        add(prompt)
        add(text('Done.'))
        const readyRow = add(ready())
        engine.handleRealtimeEvent(readyEvent(readyRow))
        expect(store.messages.getMessages(sessionId, 200).length).toBe(3)
    })

    it('writes nothing for a turn the hub itself stopped', async () => {
        const { store, engine, sessionId, add, readyEvent } = setup()
        add(prompt)
        add(thinking(12))
        // No CLI socket is attached here, so the stop itself has nobody to reach; the hub has still asked for it.
        await engine.abortSession(sessionId).catch(() => {})
        const readyRow = add(ready())
        engine.handleRealtimeEvent(readyEvent(readyRow))
        expect(store.messages.getMessages(sessionId, 200).length).toBe(3)
    })
})
