import { expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { QueuedPromptWait } from '@berry/protocol'
import type { SyncEvent } from '@berry/protocol/types'
import { Store } from '../../store'
import { RpcRegistry } from '../../socket/rpcRegistry'
import { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createBootstrapRoutes } from './bootstrap'
import { createSessionsRoutes } from './sessions'

type Row = { id: string; promptWait?: QueuedPromptWait | null }

it('every surface that answers a session says what its waiting prompt waits for, and the detail validator moves with it', async () => {
    const store = new Store(':memory:')
    // No CLI is attached: what the hub would hand a session's socket simply goes nowhere.
    const room = { emit() {} }
    const cli = { to: () => room, in: () => room, emit() {}, adapter: { rooms: new Map() }, sockets: { sockets: new Map() }, fetchSockets: async () => [] }
    const engine = new SyncEngine(store, { of: () => cli, emit() {} } as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.stop()
    try {
        const session = engine.getOrCreateSession('prompt-wait-route', { path: '/tmp', host: 'mac', flavor: 'dsh' }, null, 'default')
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createSessionsRoutes(() => engine))
        app.route('/api', createBootstrapRoutes(() => engine))
        const listRow = async (): Promise<Row> => {
            const response = await app.request('/api/sessions?view=slim')
            expect(response.status).toBe(200)
            const body = await response.json() as { sessions: Row[] }
            return body.sessions.find((row) => row.id === session.id)!
        }
        const detail = async () => {
            const response = await app.request(`/api/sessions/${session.id}`)
            expect(response.status).toBe(200)
            return { etag: response.headers.get('ETag'), body: await response.json() as { session: Row } }
        }
        const promptContent = { role: 'user', content: { type: 'text', text: 'continue' }, meta: { sentFrom: 'webapp' } }

        // Nothing waits: the row and the detail are the bytes they always were.
        expect(await listRow()).not.toHaveProperty('promptWait')
        const quiet = await detail()
        expect(quiet.body.session).not.toHaveProperty('promptWait')

        // A prompt is queued for a process that is there: the row says what it waits for, so does the detail, and the
        // validator changes with it — a `304` is a promise about the bytes.
        const row = store.messages.addMessage(session.id, promptContent, 'local-1')
        engine.handleRealtimeEvent({
            type: 'message-received', sessionId: session.id,
            message: { id: row.id, seq: row.seq, localId: row.localId, content: row.content, createdAt: row.createdAt, invokedAt: row.invokedAt }
        } as SyncEvent)
        expect((await listRow()).promptWait).toMatchObject({ reason: 'dispatching', since: row.createdAt })
        const dispatching = await detail()
        expect(dispatching.body.session.promptWait).toMatchObject({ reason: 'dispatching' })
        expect(dispatching.etag).not.toBe(quiet.etag)

        // The agent is in a turn of its own: the prompt waits for the turn.
        engine.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })
        expect((await listRow()).promptWait).toMatchObject({ reason: 'agent_turn' })
        const working = await detail()
        expect(working.body.session.promptWait).toMatchObject({ reason: 'agent_turn' })
        expect(working.etag).not.toBe(dispatching.etag)

        const bootstrap = await app.request('/api/bootstrap')
        expect(bootstrap.status).toBe(200)
        const seeded = (await bootstrap.json() as { sessions: Row[] }).sessions.find((candidate) => candidate.id === session.id)
        expect(seeded?.promptWait).toMatchObject({ reason: 'agent_turn' })

        // Taken: back to no field at all, and a validator that says so.
        const invokedAt = Date.now()
        store.recordMessagesConsumed(session.id, ['local-1'], invokedAt, 'default')
        engine.handleRealtimeEvent({ type: 'messages-consumed', sessionId: session.id, localIds: ['local-1'], invokedAt })
        expect(await listRow()).not.toHaveProperty('promptWait')
        const taken = await detail()
        expect(taken.body.session).not.toHaveProperty('promptWait')
        expect(taken.etag).not.toBe(working.etag)
    } finally {
        engine.stop()
        store.close()
    }
})
