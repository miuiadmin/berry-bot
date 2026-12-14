/** Identical in-memory data + authenticated Hono reads. Counts are regression gates;
 * milliseconds are local measurements only, not a production latency forecast. */
import { Database } from 'bun:sqlite'
import { ensureTimelineIndex } from '../src/store/timelineStamp'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { Store } from '../src/store'
import { SyncEngine } from '../src/sync/syncEngine'
import { RpcRegistry } from '../src/socket/rpcRegistry'
import { createMessagesRoutes } from '../src/web/routes/messages'
import { createAuthMiddleware, type WebAppEnv } from '../src/web/middleware/auth'
import { PreviewBatchResponseSchema, TimelineQueryResponseSchema } from '@berry/protocol/timeline'

Object.assign(process.env, { BERRY_TIMELINE_READ: '1', BERRY_TIMELINE_PATCH: '1', BERRY_CHANGE_CHECK: '1', BERRY_PREVIEW_BATCH: '1' })
const key = randomBytes(32)
const bearer = await new SignJWT({ uid: 1, ns: 'test' }).setProtectedHeader({ alg: 'HS256' }).sign(key)
const store = new Store(':memory:', { timelineIndex: true })
const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
engine.stop()
const app = new Hono<WebAppEnv>()
app.use('/api/*', createAuthMiddleware(key))
app.route('/api', createMessagesRoutes(() => engine))
async function post(path: string, body: object) {
    const r = await app.request(`/api/${path}`, { method: 'POST', headers: {
        authorization: `Bearer ${bearer}`, 'content-type': 'application/json'
    }, body: JSON.stringify({ contract: 1, ...body }) })
    assert.equal(r.status, 200)
    return await r.json() as Record<string, unknown>
}
try {
    const sessionId = engine.getOrCreateSession('benchmark', { path: '/fixture', host: 'local' }, null, 'test').id
    store.runInTransaction(() => {
        for (let i = 1; i <= 200; i++) {
            store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: `test-${i}` + 'x'.repeat(800) } }, null, null, i)
        }
    })
    const messages = store.messages
    const read = messages.getMessagesByPosition.bind(messages)
    let rows = 0
    messages.getMessagesByPosition = (...args) => {
        const result = read(...args)
        rows += result.length
        return result
    }
    const tail = (base?: string) => post(`sessions/${sessionId}/timeline/query`, {
        intent: { kind: 'tail', limit: 200 }, projection: 'messages.v1', base
    })
    const previews = (base?: string) => post('sessions/previews', { items: [{ sessionId, base }] })
    for (const indexed of [false, true]) {
        process.env.BERRY_TIMELINE_INDEX = indexed ? '1' : '0'
        const first = TimelineQueryResponseSchema.parse(await tail())
        const item = PreviewBatchResponseSchema.parse(await previews()).items[0]!
        assert(item.status === 'changed')
        const check = () => post('sync/check', { items: [{ sessionId, base: first.next }] })
        for (const [name, work] of Object.entries({
            tail: async () => assert.equal((await tail(first.next)).result, 'unchanged'),
            check: async () => assert.deepEqual((await check()).items, [{ sessionId, status: 'unchanged' }]),
            preview: async () => assert.deepEqual((await previews(item.next)).items, [{ sessionId, status: 'hit', next: item.next }])
        })) {
            for (let n = 0; n < 5; n++) await work()
            rows = 0
            const times = []
            for (let n = 0; n < 100; n++) {
                const start = performance.now()
                await work()
                times.push(performance.now() - start)
            }
            times.sort((a, b) => a - b)
            assert(indexed ? rows === 0 : rows >= 2000)
            console.log(JSON.stringify({ indexed, name, requests: times.length, positionRows: rows,
                p50ms: +times[49]!.toFixed(3), p95ms: +times[94]!.toFixed(3) }))
        }
    }
} finally { store.close() }

// Isolate the cost of SQLite triggers from HTTP, FTS and content encoding.
// Use independent databases, keep the same prepared SQL and batch size.
function writeTrial(indexed: boolean) {
    const db = new Database(':memory:')
    try {
        db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, namespace TEXT, content_revision INTEGER);
            CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, content TEXT);
            CREATE TABLE message_epochs(session_id TEXT PRIMARY KEY, epoch INTEGER);
            INSERT INTO sessions VALUES ('s','test',0)`)
        if (indexed) ensureTimelineIndex(db)
        const insert = db.prepare("INSERT INTO messages VALUES (?, 's', '{}')")
        const write = db.transaction((n: number) => {
            for (let i = 0; i < n; ++i) insert.run(String(i))
        })
        const n = 10000
        const start = performance.now()
        write(n)
        return (performance.now() - start) * 1000 / n
    } finally { db.close() }
}
for (const indexed of [false, true]) {
    const samples = Array.from({ length: 5 }, () => writeTrial(indexed)).sort((a, b) => a - b)
    console.log(JSON.stringify({ indexed, operation: 'minimal insert', medianUsPerRow: +samples[2]!.toFixed(3) }))
}
