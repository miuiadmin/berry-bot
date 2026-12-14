// Real authenticated routes, not example DTOs. Normalize opaque ids, hashes and tokens only.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { randomBytes } from 'node:crypto'
import { ChangeCheckResponseSchema, PreviewBatchResponseSchema, TimelineRangeResponseSchema } from '@berry/protocol/timeline'
import { Store } from '../src/store'
import { SyncEngine } from '../src/sync/syncEngine'
import { RpcRegistry } from '../src/socket/rpcRegistry'
import { createMessagesRoutes } from '../src/web/routes/messages'
import { createAuthMiddleware, type WebAppEnv } from '../src/web/middleware/auth'

const path = resolve(import.meta.dir, '../../shared/src/range.fixtures.json')
Object.assign(process.env, {
    BERRY_TIMELINE_READ: '1', BERRY_TIMELINE_RANGE: '1', BERRY_PREVIEW_BATCH: '1', BERRY_CHANGE_CHECK: '1'
})
const secret = randomBytes(32)
const auth = await new SignJWT({ uid: 1, ns: 'trace' }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
const store = new Store(':memory:')
const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
engine.stop()
try {
    const sessionId = engine.getOrCreateSession('trace', { path: '/fixture', host: 'local' }, null, 'trace').id
    const aliases = new Map([[sessionId, 's']])
    const app = new Hono<WebAppEnv>()
    app.use('/api/*', createAuthMiddleware(secret))
    app.route('/api', createMessagesRoutes(() => engine))
    for (let i = 1; i <= 3; ++i) {
        const local = `entry-${i}`
        const row = store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: `消息 ${i}` } }, local, null, 1000)
        store.messages.markMessagesInvoked(sessionId, [local], 1000)
        aliases.set(row.id, `m${i}`)
    }
    const records: unknown[] = []
    async function post(endpoint: string, request: object) {
        const response = await app.request(`/api/${endpoint}`, {
            method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
            body: JSON.stringify(request)
        })
        if (response.status !== 200) throw new Error(`${endpoint}: ${response.status}`)
        return await response.json()
    }
    const timeline = `sessions/${sessionId}/timeline/query`
    const cursor = { at: 1000, seq: 2 }
    const target = engine.getMessagesPage(sessionId, { limit: 3 }).messages[1]!.id
    for (const intent of [
        { kind: 'before', limit: 2, cursor }, { kind: 'after', limit: 2, cursor, until: { at: 1000, seq: 3 }, epoch: 0 },
        { kind: 'around', messageId: target }, { kind: 'around', messageId: 'missing' },
        { kind: 'after', limit: 2, cursor, epoch: 1 }
    ]) {
        const request = { contract: 1, projection: 'messages.v1', intent }
        const response = await post(timeline, request)
        TimelineRangeResponseSchema.parse(response)
        records.push({ kind: 'range', request, response })
    }
    let key: string | undefined
    for (const base of [false, true]) {
        const request = { contract: 1, items: [{ sessionId, ...(base ? { base: key } : {}) }, { sessionId: 'missing' }] }
        const response = await post('sessions/previews', request)
        const item = PreviewBatchResponseSchema.parse(response).items[0]!
        if (item.status !== (base ? 'hit' : 'changed') || !('next' in item)) throw new Error('Unexpected preview')
        key = item.next
        aliases.set(key, 'preview')
        records.push({ kind: 'preview', request, response })
    }
    const { next } = await post(timeline, { contract: 1, projection: 'messages.v1', intent: { kind: 'tail', limit: 200 } }) as { next: string }
    aliases.set(next, 'view')
    for (const status of ['unchanged', 'changed', 'reset']) {
        if (status === 'changed') store.messages.syncNativeQueuedMessage(sessionId, 'queued', 'new')
        if (status === 'reset') store.messages.bumpMessageEpoch(sessionId)
        const request = { contract: 1, items: [{ sessionId, base: next }] }
        const response = await post('sync/check', request)
        if (ChangeCheckResponseSchema.parse(response).items[0]?.status !== status) throw new Error(`Expected ${status}`)
        records.push({ kind: 'check', request, response })
    }
    const text = records.map(record => JSON.stringify(record, (k, v) => {
        if (typeof v !== 'string') return v
        if (k === 'rowHash' && !aliases.has(v)) aliases.set(v, `hash-${aliases.size}`)
        return aliases.get(v) ?? v
    })).join(',\n')
    const serialized = `[\n${text}\n]\n`
    if (process.argv.includes('--check')) {
        if (readFileSync(path, 'utf8') !== serialized) throw new Error('Run bun hub/scripts/generate-range-fixture.ts')
    } else writeFileSync(path, serialized)
} finally {
    store.close()
}
