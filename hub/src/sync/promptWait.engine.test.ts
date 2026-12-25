import { afterEach, describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@berry/protocol/types'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

/**
 * The engine's own wiring: what a prompt waiting in a queue is waiting for, from the moment it is queued to the moment it
 * is taken — told to the clients when it changes, and readable for the session list in between.
 */
describe('SyncEngine: what a waiting prompt is waiting for', () => {
    const stores: Store[] = []
    afterEach(() => { for (const store of stores.splice(0)) store.close() })

    function setup() {
        const store = new Store(':memory:')
        stores.push(store)
        // No CLI is attached: what the hub would hand a session's socket simply goes nowhere.
        const room = { emit() {} }
        const cli = { to: () => room, in: () => room, emit() {}, adapter: { rooms: new Map() }, sockets: { sockets: new Map() }, fetchSockets: async () => [] }
        const io = { of: () => cli, emit() {} }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        engine.stop()
        const session = engine.getOrCreateSession(
            `prompt-wait-engine-${Math.random().toString(36).slice(2, 8)}`,
            { path: '/tmp/project', host: 'localhost', flavor: 'dsh' },
            null,
            'default'
        )
        const events: SyncEvent[] = []
        engine.subscribe((event) => { events.push(event) })
        const waits = () => events.flatMap((event) => event.type === 'prompt-wait-changed' ? [event.wait] : [])
        /** A prompt row waiting in the queue, announced the way `sendMessage` announces it. */
        const queuePrompt = (localId: string) => {
            const row = store.messages.addMessage(session.id,
                { role: 'user', content: { type: 'text', text: 'continue' }, meta: { sentFrom: 'webapp' } }, localId)
            engine.handleRealtimeEvent({
                type: 'message-received', sessionId: session.id,
                message: { id: row.id, seq: row.seq, localId: row.localId, content: row.content, createdAt: row.createdAt, invokedAt: row.invokedAt }
            } as SyncEvent)
            return row
        }
        /** A row in the store and no event: what a sweep of the tick finds. */
        const sweep = () => (engine as unknown as { promptWaitTracker: { sweep(): void } }).promptWaitTracker.sweep()
        /** The agent takes the prompt: the row is consumed, and the clients are told. */
        const takePrompt = (localId: string) => {
            const invokedAt = Date.now()
            store.recordMessagesConsumed(session.id, [localId], invokedAt, 'default')
            engine.handleRealtimeEvent({ type: 'messages-consumed', sessionId: session.id, localIds: [localId], invokedAt })
        }
        const alive = (thinking: boolean) => engine.handleSessionAlive({ sid: session.id, time: Date.now(), thinking })
        return { store, engine, sessionId: session.id, events, waits, queuePrompt, takePrompt, alive, sweep }
    }

    it('a prompt queued behind the agent\'s turn waits for that turn, from the moment it is queued', () => {
        const { engine, sessionId, events, waits, queuePrompt, alive } = setup()
        alive(true)
        const row = queuePrompt('local-1')
        expect(waits()).toHaveLength(1)
        expect(waits()[0]).toMatchObject({ reason: 'agent_turn', since: row.createdAt })
        expect(typeof waits()[0]?.turnStartedAt).toBe('number')
        expect(typeof waits()[0]?.lastProgressAt).toBe('number')
        // Said on the stream in the session's namespace — without one the hub's SSE gate drops an event — so every
        // connection of the namespace receives it, the session's own included.
        expect(events.find((event) => event.type === 'prompt-wait-changed')).toMatchObject({
            type: 'prompt-wait-changed', sessionId, namespace: 'default'
        })
        // The list reads the same answer without asking again.
        expect(engine.getPromptWait(sessionId)).toStrictEqual(waits()[0] ?? undefined)
    })

    it('the turn ends and the prompt is taken: being delivered, then nothing', () => {
        const { engine, sessionId, waits, queuePrompt, takePrompt, alive } = setup()
        alive(true)
        queuePrompt('local-1')
        alive(false)
        expect(waits().at(-1)).toMatchObject({ reason: 'dispatching' })
        takePrompt('local-1')
        expect(waits().at(-1)).toBeNull()
        expect(engine.getPromptWait(sessionId)).toBeUndefined()
        expect(waits()).toHaveLength(3)
    })

    it('a prompt for an idle process is being delivered; the spinner it holds for a moment is not a turn', () => {
        const { engine, sessionId, waits, queuePrompt, alive } = setup()
        alive(false)
        queuePrompt('local-1')
        expect(waits()).toEqual([expect.objectContaining({ reason: 'dispatching' })])
        // `sendMessage` turns `thinking` on so the spinner holds until the prompt is picked up.
        const cache = (engine as unknown as { sessionCache: { markMessageQueued(sessionId: string): void } }).sessionCache
        cache.markMessageQueued(sessionId)
        expect(engine.getSession(sessionId)?.thinking).toBe(true)
        engine.handleRealtimeEvent({ type: 'messages-requeued', sessionId, localIds: [] })
        expect(waits().at(-1)).toMatchObject({ reason: 'dispatching' })
        expect(waits()).toHaveLength(1)
    })

    it('a prompt for a process that is not there waits for the process; the tick finds it without an event', () => {
        const { store, engine, sessionId, waits, sweep } = setup()
        store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: 'continue' }, meta: { sentFrom: 'webapp' } }, 'local-1')
        expect(waits()).toEqual([])
        sweep()
        expect(waits()).toEqual([expect.objectContaining({ reason: 'agent_offline' })])
        expect(engine.getPromptWait(sessionId)).toMatchObject({ reason: 'agent_offline' })
    })

    it('a prompt in an archived session waits for a person to reopen it, not for a process to come back (0.2.80)', () => {
        const { store, engine, sessionId, waits, sweep } = setup()
        store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: 'continue' }, meta: { sentFrom: 'webapp' } }, 'local-1')
        const session = engine.getSession(sessionId)!
        const metadata = session.metadata
        if (!metadata) throw new Error('the fixture session carries no metadata to archive')
        session.metadata = { ...metadata, lifecycleState: 'archived' }
        sweep()
        expect(waits()).toEqual([expect.objectContaining({ reason: 'session_archived' })])
        expect(engine.getPromptWait(sessionId)).toMatchObject({ reason: 'session_archived' })
        // Reopened, with no process attached yet: an offline session again, which does come back by itself.
        session.metadata = { ...metadata, lifecycleState: 'running' }
        engine.handleRealtimeEvent({ type: 'messages-requeued', sessionId, localIds: [] })
        expect(waits().at(-1)).toMatchObject({ reason: 'agent_offline' })
    })

    it('a turn held by a question waits for the person, not for the agent', () => {
        const { engine, sessionId, waits, queuePrompt, alive } = setup()
        alive(true)
        queuePrompt('local-1')
        engine.getSession(sessionId)!.agentState = { requests: { 'request-1': { tool: 'AskUserQuestion' } } } as never
        engine.handleRealtimeEvent({ type: 'messages-requeued', sessionId, localIds: [] })
        expect(waits().at(-1)).toMatchObject({ reason: 'awaiting_user' })
    })
})
