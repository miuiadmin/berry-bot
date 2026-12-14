/** Local response-body comparison, not a production latency or SQL benchmark.
 * `bun hub/scripts/measure-timeline-batches.ts` (uses only in-memory SQLite). */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { Store } from '../src/store'
import { SyncEngine } from '../src/sync/syncEngine'
import { RpcRegistry } from '../src/socket/rpcRegistry'
import { createMessagesRoutes } from '../src/web/routes/messages'
import { createAuthMiddleware, type WebAppEnv } from '../src/web/middleware/auth'
import { PreviewBatchResponseSchema } from '@berry/protocol/timeline'

process.env.BERRY_PREVIEW_BATCH = '1'
const secret = randomBytes(32)
const token = await new SignJWT({ uid: 1, ns: 'test' }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
const store = new Store(':memory:')
const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
engine.stop()
const app = new Hono<WebAppEnv>()
app.use('/api/*', createAuthMiddleware(secret))
app.route('/api', createMessagesRoutes(() => engine))
async function request(path: string, body?: unknown) {
    const r = await app.request('/api/' + path, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
    })
    assert.equal(r.status, 200)
    return Buffer.from(await r.arrayBuffer())
}
function summary(bodies: Buffer[]) {
    return { requests: bodies.length, bodyBytes: bodies.reduce((n, body) => n + body.byteLength, 0),
        gzipBodyBytes: bodies.reduce((n, body) => n + gzipSync(body).byteLength, 0) }
}
try {
    function append(sessionId: string, n: number) {
        const key = `row-${n}`
        store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: `本地测试消息 ${n}` } }, key, null, 1000 + n)
        store.messages.markMessagesInvoked(sessionId, [key], 1000 + n)
    }
    const items = Array.from({ length: 8 }, (_, i) => {
        const sessionId = engine.getOrCreateSession(`preview-${i}`, { path: '/test', host: 'local' }, null, 'test').id
        for (let n = 1; n <= 20; n++) append(sessionId, n)
        return { sessionId }
    })
    const pages = await Promise.all(items.map(({ sessionId }) =>
        request(`sessions/${sessionId}/messages?limit=20&withRowHashes=1&previewMode=1`)))
    const cold = await request('sessions/previews', { contract: 1, items })
    const bases = PreviewBatchResponseSchema.parse(JSON.parse(cold.toString())).items.map((item, i) => {
        assert(item.status === 'changed')
        assert.equal(item.sessionId, items[i]!.sessionId)
        assert.deepEqual(item.data.messages, JSON.parse(pages[i]!.toString()).messages)
        return { sessionId: item.sessionId, base: item.next }
    })
    const warm = await request('sessions/previews', { contract: 1, items: bases })
    assert(PreviewBatchResponseSchema.parse(JSON.parse(warm.toString())).items.every(i => i.status === 'hit'))
    append(items[3]!.sessionId, 21)
    const mixed = await request('sessions/previews', { contract: 1, items: bases })
    const results = PreviewBatchResponseSchema.parse(JSON.parse(mixed.toString())).items
    assert(results.every((r, i) => r.status === (i === 3 ? 'changed' : 'hit')))
    console.log(JSON.stringify({ individualPreviewGETs: summary(pages), batchCold: summary([cold]),
        batchHits: summary([warm]), batchOneChanged: summary([mixed]) }))
} finally {
    store.close()
}
