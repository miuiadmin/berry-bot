import { afterEach, beforeEach, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { PreviewBatchResponseSchema } from '@berry/protocol/timeline'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from '../sync/syncEngine'
import type { WebAppEnv } from './middleware/auth'
import { createMessagesRoutes } from './routes/messages'

function harness() {
    const store = new Store(':memory:', { timelineIndex: true })
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.stop()
    const ids = ['old', 'new', 'active', 'pin'].map((tag, i) => {
        const session = engine.getOrCreateSession(tag, { path: '/fixture', host: 'local' }, null, 'test')
        Object.assign(engine.peekTimelineSession(session.id, 'test')!, {
            active: tag === 'active', pinned: tag === 'pin', lastUserMessageAt: [30, 40, 20, 10][i]
        })
        return session.id
    })
    const reads: string[] = []
    const read = engine.readStampedTail.bind(engine)
    engine.readStampedTail = (...args) => {
        reads.push(args[0])
        return read(...args)
    }
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'test')
        c.set('userId', Number(c.req.header('user')))
        await next()
    })
    app.route('/', createMessagesRoutes(() => engine))
    async function batch(keys = ids, bases: Record<string, string> = {}, user = 1) {
        const items = keys.map(sessionId => ({ sessionId, base: bases[sessionId] }))
        const res = await app.request('/sessions/previews', {
            method: 'POST', headers: { user: String(user) }, body: JSON.stringify({ contract: 1, items, maxBytes: 4096 })
        })
        expect(res.status).toBe(200)
        const text = await res.text()
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096)
        const parsed = PreviewBatchResponseSchema.parse(JSON.parse(text))
        expect(parsed.items.map(i => i.sessionId)).toEqual(keys)
        return parsed.items
    }
    return { store, engine, ids, reads, batch }
}

const flags = ['BERRY_PREVIEW_BATCH', 'BERRY_PREVIEW_PLANNER', 'BERRY_TIMELINE_INDEX']
let before: (string | undefined)[]
let h: ReturnType<typeof harness>
beforeEach(() => {
    before = flags.map(k => process.env[k])
    for (const k of flags) process.env[k] = '1'
    h = harness()
})
afterEach(() => {
    h.store.close()
    flags.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i] })
})

it('orders actual reads by pin, active and recent; disabled planner keeps request order', async () => {
    const { ids, reads, batch } = h
    await batch()
    expect(reads).toEqual([...ids].reverse())
    reads.length = 0
    process.env.BERRY_PREVIEW_PLANNER = '0'
    await batch()
    expect(reads).toEqual(ids)
})

it('ages budget misses within a principal and respects the UTF-8 envelope', async () => {
    const ids = [h.ids[0]!, h.ids[3]!]
    for (const id of ids) h.store.messages.syncNativeQueuedMessage(id, 'q', '🍓'.repeat(570))
    const statuses = async (uid: number) => (await h.batch(ids, {}, uid)).map(i => i.status)
    expect(await statuses(1)).toEqual(['deferred', 'changed'])
    expect(await statuses(1)).toEqual(['deferred', 'changed'])
    expect(await statuses(2)).toEqual(['deferred', 'changed'])
    expect(await statuses(1)).toEqual(['changed', 'deferred'])
})

it('prioritizes verified hits without reading bodies and rechecks access after yielding', async () => {
    const { batch, reads, ids, engine, store } = h
    const old = ids[0]!, pin = ids[3]!
    const [cold] = await batch([old])
    if (cold?.status !== 'changed') throw new Error('expected preview')
    const bases = { [old]: cold.next }
    reads.length = 0
    engine.isTimelineWriteBusy = () => true
    expect((await batch([pin, old, 'missing'], bases)).map(i => i.status)).toEqual(['deferred', 'hit', 'unavailable'])
    expect(reads).toEqual([])
    engine.isTimelineWriteBusy = () => false
    let checks = 0
    const stamp = engine.getTimelineStamp.bind(engine)
    engine.getTimelineStamp = (id, namespace) => {
        if (id === old) checks++
        return stamp(id, namespace)
    }
    const read = engine.readStampedTail.bind(engine)
    engine.readStampedTail = (...args) => {
        expect(checks).toBe(2) // planned, then validated before the pinned read
        store.sessions.deleteSession(old, 'test')
        return read(...args)
    }
    expect((await batch([pin, old], bases)).map(i => i.status)).toEqual(['changed', 'unavailable'])
    expect(reads).toEqual([pin])
})

it('defers excess concurrent batches and releases slots', async () => {
    const batches = await Promise.all([h.batch(), h.batch(), h.batch([...h.ids, 'missing'])])
    expect(batches[2]!.map(i => i.status)).toEqual([...Array(4).fill('deferred'), 'unavailable'])
    expect(h.reads.length).toBe(8)
    expect((await h.batch()).every(i => i.status === 'changed')).toBe(true)
})
