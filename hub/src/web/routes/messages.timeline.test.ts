import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { TimelineRangeResponseSchema, PreviewBatchResponseSchema, ChangeCheckResponseSchema, TimelineQueryResponseSchema, validateTimelineRows, type TimelineQuery } from '@berry/protocol/timeline'
import { Store } from '../../store'
import { RpcRegistry } from '../../socket/rpcRegistry'
import { SyncEngine } from '../../sync/syncEngine'
import { createAuthMiddleware, type WebAppEnv } from '../middleware/auth'
import { TimelineViews } from '../timelineViews'
import { createMessagesRoutes } from './messages'

const secret = new Uint8Array(32).fill(1)
const query: TimelineQuery = { contract: 1, intent: { kind: 'tail', limit: 200 }, projection: 'messages.v1' }

function harness(path = ':memory:') {
    const store = new Store(path, { timelineIndex: true })
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.stop()
    const create = (tag: string) => engine.getOrCreateSession(tag, { path: '/fixture', host: 'local' }, null, 'test').id
    const sessionId = create('sample')
    const app = new Hono<WebAppEnv>()
    app.use('/api/*', createAuthMiddleware(secret))
    app.route('/api', createMessagesRoutes(() => engine))
    async function send(body: unknown, uid = 1, ns = 'test', id = sessionId) {
        const token = await new SignJWT({ uid, ns }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
        return app.request(`/api/sessions/${id}/timeline/query`, {
            method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: typeof body === 'string' ? body : JSON.stringify(body)
        })
    }
    async function read(body = query, uid = 1, id = sessionId) {
        const res = await send(body, uid, 'test', id)
        expect(res.status).toBe(200)
        expect(res.headers.get('cache-control')).toContain('no-store')
        return TimelineQueryResponseSchema.parse(await res.json())
    }
    function add(start: number, end: number, at = 1000) {
        for (let i = start; i <= end; i++) {
            const key = `m-${i}`
            store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: key + 'x'.repeat(1024) } }, key, null, at + i)
            store.messages.markMessagesInvoked(sessionId, [key], at + i)
        }
    }
    return { app, store, engine, create, add, send, read, sessionId }
}

describe('POST /api/sessions/:id/timeline/query', () => {
    let h: ReturnType<typeof harness>
    const env = ['BERRY_TIMELINE_READ', 'BERRY_TIMELINE_PATCH', 'BERRY_TIMELINE_RANGE', 'BERRY_PREVIEW_BATCH', 'BERRY_CHANGE_CHECK', 'BERRY_TIMELINE_INDEX']
    let before: Array<string | undefined>
    beforeEach(() => {
        before = env.map(k => process.env[k])
        for (const k of env) process.env[k] = '1'
        h = harness()
    })
    afterEach(() => {
        h.store.close()
        env.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i] })
    })
    async function batch(path: string, body: unknown, uid = 1, ns = 'test') {
        const token = await new SignJWT({ uid, ns }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
        return h.app.request(`/api/${path}`, {
            method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(body)
        })
    }
    async function range(intent: unknown, projection = 'messages.v1') {
        const res = await h.send({ contract: 1, intent, projection })
        expect(res.status).toBe(200)
        return TimelineRangeResponseSchema.parse(await res.json())
    }
    it('reads history, fixes the catch-up bound, and returns the original search target', async () => {
        h.add(1, 9)
        const cursor = { at: 1005, seq: 5 }
        const before = await range({ kind: 'before', cursor, limit: 2 })
        expect(before.data?.messages.map(m => m.seq)).toEqual([3, 4])
        expect(before.data?.page.nextBeforeSeq).toBe(3)
        expect(before.data?.page.hasMore).toBe(true)
        const after = await range({ kind: 'after', cursor, limit: 2, until: { at: 1008, seq: 8 }, epoch: 0 })
        expect(after.data?.messages.map(m => m.seq)).toEqual([6, 7])
        expect(after.data?.page.snapshotHeadSeq).toBe(8)
        expect(after.data?.page.hasMore).toBe(true)
        const target = before.data!.messages[0]!.id
        const around = await range({ kind: 'around', messageId: target })
        expect(around.data).toEqual(h.engine.getMessageContext(h.sessionId, target))
        expect((await range({ kind: 'around', messageId: 'missing' })).data).toBeNull()
        h.store.messages.bumpMessageEpoch(h.sessionId)
        const stale = await range({ kind: 'after', cursor, limit: 2, epoch: 0 }, 'messages.preview.v1')
        expect(stale.data?.page).toMatchObject({ direction: 'latest', epoch: 1, reset: true })
        expect(stale.data?.page).not.toHaveProperty('readThroughRevision')
        expect(stale.data?.messages.map(m => m.seq)).toEqual([8, 9])
    })
    it('resolves the most recent matching tool call without loading the entire transcript', async () => {
        const tool = (text: string) => h.store.messages.addMessage(h.sessionId, {
            role: 'agent', content: { type: 'output', data: { type: 'assistant', message: {
                content: [{ type: 'tool_use', id: 'call-42', name: 'Write', input: { content: text } }]
            } } }
        })
        tool('old')
        h.add(1, 50)
        const newest = tool('large'.repeat(5000))
        h.store.messages.getAllMessages = () => { throw new Error('unexpected unbounded allocation') }
        const response = await range({ kind: 'around', messageId: 'tool-call:call-42' })
        expect(response.data).toMatchObject({ targetMessageId: newest.id })
        expect((await range({ kind: 'around', messageId: 'tool-call:missing' })).data).toBeNull()
        let count = 0
        const latest = h.store.messages.findNewestMessage(h.sessionId, () => { count++; return true })
        expect(count).toBe(1)
        expect(latest?.id).toBe(newest.id)
        expect(() => h.store.messages.findNewestMessage(h.sessionId, () => { throw new Error('stop') })).toThrow('stop')
        expect(h.store.messages.findNewestMessage(h.sessionId, () => true)?.id).toBe(newest.id)
    })

    it('validates independent capability gates, rejects a tail handle on history and duplicate batches', async () => {
        const intent = { kind: 'before', cursor: { at: 5, seq: 1 }, limit: 1 }
        expect((await h.send({ ...query, intent, base: 'tail' })).status).toBe(400)
        expect((await h.send({ ...query, intent: { ...intent, until: intent.cursor } })).status).toBe(400)
        process.env.BERRY_TIMELINE_RANGE = '0'
        expect((await h.send({ ...query, intent })).status).toBe(409)
        expect((await h.send(query)).status).toBe(200)
        const item = { sessionId: h.sessionId, base: 'token' }
        for (const path of ['sessions/previews', 'sync/check']) {
            expect((await batch(path, { contract: 1, items: [item, item] })).status).toBe(400)
            expect((await batch(path, { contract: 1, items: Array.from({ length: 9 }, (_, i) => ({ ...item, sessionId: `s${i}` })) })).status).toBe(400)
            expect((await h.app.request(`/api/${path}`, { method: 'POST' })).status).toBe(401)
            process.env.BERRY_PREVIEW_BATCH = '0'
            process.env.BERRY_CHANGE_CHECK = '0'
            expect((await batch(path, { contract: 1, items: [item] })).status).toBe(409)
        }
    })
    it('compares authorized full tails, never advances a handle, catches same-head edits', async () => {
        h.store.messages.syncNativeQueuedMessage(h.sessionId, 'q', 'first')
        const first = await h.read()
        const item = { sessionId: h.sessionId, base: first.next }
        const foreign = h.engine.getOrCreateSession('outside', { path: '/sample', host: 'test' }, null, 'foreign')
        const items = [item, { ...item, sessionId: foreign.id }, { ...item, sessionId: 'missing' }]
        const check = async (uid = 1) => {
            const res = await batch('sync/check', { contract: 1, items }, uid)
            expect(res.status).toBe(200)
            expect(res.headers.get('cache-control')).toContain('no-store')
            const parsed = ChangeCheckResponseSchema.parse(await res.json())
            expect(parsed.items.slice(1).map(x => x.status)).toEqual(['unavailable', 'unavailable'])
            return parsed.items[0]!.status
        }
        expect(await check()).toBe('unchanged')
        expect(await check(2)).toBe('reset')
        h.store.messages.syncNativeQueuedMessage(h.sessionId, 'q', 'updated')
        expect(await check()).toBe('changed')
        expect(await check()).toBe('changed')
        h.store.messages.bumpMessageEpoch(h.sessionId)
        expect(await check()).toBe('reset')
    })
    it('budgets the whole preview envelope and isolates validation by actor and projection', async () => {
        h.add(1, 9)
        const second = h.create('second')
        const foreign = h.engine.getOrCreateSession('outside', { path: '/sample', host: 'test' }, null, 'foreign')
        const items = [h.sessionId, second, 'missing', foreign.id].map(sessionId => ({ sessionId }))
        const preview = async (maxBytes: number, base?: string, uid = 1) => {
            const res = await batch('sessions/previews', { contract: 1, maxBytes, items: [{ ...items[0], base }, ...items.slice(1)] }, uid)
            expect(res.status).toBe(200)
            const text = await res.text()
            expect(Buffer.byteLength(text)).toBeLessThanOrEqual(maxBytes)
            const parsed = PreviewBatchResponseSchema.parse(JSON.parse(text))
            expect(parsed.items.map(v => v.sessionId)).toEqual(items.map(v => v.sessionId))
            expect(parsed.items.slice(1).map(v => v.status)).toEqual(['changed', 'unavailable', 'unavailable'])
            return parsed.items[0]!
        }
        expect((await preview(4096)).status).toBe('deferred')
        const first = await preview(65536)
        if (first.status !== 'changed') throw new Error('preview missing')
        expect(first.data.page).not.toHaveProperty('readThroughRevision')
        expect(first.data.messages).toHaveLength(9)
        expect((await preview(4096, first.next)).status).toBe('hit')
        expect((await preview(65536, first.next, 2)).status).toBe('changed')
        expect((await h.read({ ...query, base: first.next })).result).toBe('reset')
        h.add(10, 10)
        expect((await preview(65536, first.next)).status).toBe('changed')
        h.store.messages.syncNativeQueuedMessage(h.sessionId, 'huge', '🍓'.repeat(10000))
        expect((await preview(262144)).status).toBe('deferred')
    })
    it('drops already rendered data if the session disappears during a later item', async () => {
        h.add(1, 3)
        const second = h.create('later')
        const read = h.engine.readStampedTail.bind(h.engine)
        h.engine.readStampedTail = (sessionId, namespace, limit, background) => {
            if (sessionId === second) expect(h.store.sessions.deleteSession(h.sessionId, namespace)).toBe(true)
            return read(sessionId, namespace, limit, background)
        }
        const res = await batch('sessions/previews', {
            contract: 1, items: [{ sessionId: h.sessionId }, { sessionId: second }]
        })
        const parsed = PreviewBatchResponseSchema.parse(await res.json())
        expect(parsed.items[0]).toEqual({ sessionId: h.sessionId, status: 'unavailable' })
        expect(parsed.items[1]?.status).toBe('changed')
    })

    it('defers oversized queues without silently certifying a partial scan', async () => {
        const sessionId = h.sessionId
        for (let n = 0; n < 201; n++) h.store.messages.syncNativeQueuedMessage(sessionId, `q-${n}`, `queued-${n}`)
        const full = await h.read()
        expect(full.messages).toHaveLength(201)
        const preview = await batch('sessions/previews', { contract: 1, items: [{ sessionId }] })
        expect(await preview.json()).toEqual({ contract: 1, items: [{ sessionId, status: 'deferred' }] })
        const clean = await batch('sync/check', { contract: 1, items: [{ sessionId, base: full.next }] })
        // Equality from the persistent index requires no queue materialization. A dirty
        // queue must still defer instead of declaring a partial scan clean.
        expect(await clean.json()).toEqual({ contract: 1, items: [{ sessionId, status: 'unchanged' }] })
        h.store.messages.syncNativeQueuedMessage(sessionId, 'q-1', 'modified')
        const check = await batch('sync/check', { contract: 1, items: [{ sessionId, base: full.next }] })
        expect(await check.json()).toEqual({ contract: 1, items: [{ sessionId, status: 'deferred' }] })
    })

    it('honors exact UTF-8 total budget across eight sessions and still admits a later small item', async () => {
        const items = Array.from({ length: 8 }, (_, i) => {
            const sessionId = h.create(`batch-${i}`)
            if (i !== 7) h.store.messages.syncNativeQueuedMessage(sessionId, `q-${i}`, '🍓'.repeat(530))
            return { sessionId }
        })
        const res = await batch('sessions/previews', { contract: 1, items, maxBytes: 4096 })
        const text = await res.text()
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096)
        const result = PreviewBatchResponseSchema.parse(JSON.parse(text))
        expect(result.items.map(i => i.status)).toEqual(['changed', ...Array(6).fill('deferred'), 'changed'])
        expect((await batch('sessions/previews', { contract: 1, items, maxBytes: 4095 })).status).toBe(400)
        expect((await batch('sync/check', { contract: 1, items })).status).toBe(400)
    })

    it('serves a verified unchanged page, preview and batch verdict without selecting or decoding any rows', async () => {
        h.add(1, 200)
        const sessionId = h.sessionId
        const first = await h.read()
        expect(first.stamp).toMatch(/^[0-9a-f]{32}$/)
        const preview = async (base?: string) => {
            const res = await batch('sessions/previews', { contract: 1, items: [{ sessionId, base }] })
            return PreviewBatchResponseSchema.parse(await res.json()).items[0]!
        }
        const cold = await preview()
        if (cold.status !== 'changed') throw new Error('Missing cold preview')
        const store = h.store.messages
        const forbid = (): never => { throw new Error('materialized on an indexed hit') }
        store.getMessagesByPosition = forbid
        store.getUninvokedLocalMessages = forbid
        store.getNewestMessagePosition = forbid
        store.getMessageEpoch = forbid
        const hot = await h.read({ ...query, base: first.next })
        expect(hot).toEqual({ ...first, base: first.next, messages: [], result: 'unchanged' })
        expect((await preview(cold.next)).status).toBe('hit')
        const check = await batch('sync/check', { contract: 1, items: [{ sessionId, base: first.next }] })
        expect(await check.json()).toEqual({ contract: 1, items: [{ sessionId, status: 'unchanged' }] })
    })

    it('rotates a dirty stamp, never trusts another actor, and allows full-only and unindexed rollback', async () => {
        const id = h.sessionId
        h.store.messages.syncNativeQueuedMessage(id, 'q', 'first')
        const first = await h.read()
        const hot = { ...query, base: first.next }
        const other = await h.read(hot, 2)
        expect(other.result).toBe('reset')
        expect((await h.read({ ...query, base: other.next }, 2)).page.reset).toBe(false)
        h.store.messages.syncNativeQueuedMessage(id, 'q', 'replacement')
        const updated = await h.read(hot)
        expect(updated.stamp).not.toBe(first.stamp)
        expect(updated.result).not.toBe('unchanged')
        expect(updated.page.snapshotHeadSeq).toBe(first.page.snapshotHeadSeq)
        const fresh = { ...query, base: updated.next }
        process.env.BERRY_TIMELINE_PATCH = '0'
        expect((await h.read(fresh)).result).toBe('replace')
        process.env.BERRY_TIMELINE_PATCH = '1'
        process.env.BERRY_TIMELINE_INDEX = '0'
        h.engine.getTimelineStamp = () => { throw new Error('disabled index must not be read') }
        const result = await h.read(fresh)
        expect(result.result).toBe('unchanged')
        expect(result.stamp).toBeUndefined()
        h.store.messages.syncNativeQueuedMessage(id, 'q', 'unindexed change')
        expect((await h.read(fresh)).result).not.toBe('unchanged')
    })

    it('rechecks data instead of treating missing stamps as equal', async () => {
        h.engine.getTimelineStamp = () => null
        h.add(1, 5)
        const first = await h.read()
        expect(first.stamp).toBeUndefined()
        h.add(6, 6)
        const hot = await h.read({ ...query, base: first.next })
        expect(hot.result).not.toBe('unchanged')
        expect(hot.page.snapshotHeadSeq).toBe(6)
    })

    it('201st append: one patch reconstructs the exact latest page; history still owns row one', async () => {
        h.add(1, 200)
        const cold = await h.read()
        expect(cold.result).toBe('replace')
        expect(cold.messages).toHaveLength(200)
        const known = new Map(cold.messages.map(m => [m.id, m.rowHash]))
        const hot = { ...query, base: cold.next }
        const unchanged = await h.read(hot)
        expect(unchanged.result).toBe('unchanged')
        expect(unchanged.messages).toHaveLength(0)
        expect(validateTimelineRows(unchanged, known)).toBe(true)
        h.add(201, 201)
        const next = await h.read(hot)
        expect(next.result).toBe('patch')
        expect(next.base).toBe(cold.next)
        expect(next.page.epoch).toBe(cold.page.epoch)
        expect(next.page.snapshotHeadSeq).toBe(201)
        expect(next.page.nextBeforeSeq).toBe(2)
        expect(next.messages.map(r => r.seq)).toEqual([201])
        expect(validateTimelineRows(next, known)).toBe(true)
        const all = new Map([...cold.messages, ...next.messages].map(m => [m.id, m]))
        const expected = await h.read()
        expect(next.page.rowHashes.map(r => all.get(r.id))).toEqual(expected.messages)
        expect(h.store.messages.getMessageById(h.sessionId, cold.messages[0]!.id)?.seq).toBe(1)
        expect((await h.read(hot)).messages).toEqual(next.messages)
    })
    it('queue changes with equal head and epoch must never return unchanged', async () => {
        const q = h.store.messages.syncNativeQueuedMessage(h.sessionId, 'queued', 'old')
        h.add(2, 4, q.createdAt)
        const small = { ...query, intent: { ...query.intent, limit: 2 } }
        const first = await h.read(small)
        expect(first.messages.map(m => m.seq)).toEqual([1, 3, 4])
        expect(first.page.nextBeforeSeq).toBe(3)
        h.store.messages.syncNativeQueuedMessage(h.sessionId, 'queued', 'new')
        const second = await h.read({ ...small, base: first.next })
        expect(second.page.snapshotHeadSeq).toBe(first.page.snapshotHeadSeq)
        expect(second.page.epoch).toBe(first.page.epoch)
        expect(second.result).toBe('patch')
        expect(second.messages.map(m => m.id)).toEqual([q.id])
        expect(second.messages[0]?.content).toMatchObject({ content: { text: 'new' } })
    })
    it('separates caller, projection, page size, session, and epoch; unknown baselines reset', async () => {
        h.add(1, 3)
        const first = await h.read()
        const hot = { ...query, base: first.next }
        const preview = await h.read({ ...hot, projection: 'messages.preview.v1' })
        expect(preview.page.readThroughRevision).toBeUndefined()
        for (const response of [preview, await h.read(hot, 2), await h.read(hot, 1, h.create('other')),
            await h.read({ ...hot, intent: { ...query.intent, limit: 1 } }), await h.read({ ...hot, base: 'not-a-real-view' })]) {
            expect(response.result).toBe('reset')
            expect(response.page.reset).toBe(true)
            expect(validateTimelineRows(response, new Map())).toBe(true)
        }
        h.store.messages.bumpMessageEpoch(h.sessionId)
        expect((await h.read(hot)).result).toBe('reset')
    })
    it('matches the existing preview projection without certifying read state or leaking a full tool body', async () => {
        const large = 'x'.repeat(1800) + 'hidden-middle' + 'y'.repeat(1800)
        h.store.messages.addMessage(h.sessionId, {
            role: 'agent', content: { type: 'output', data: { type: 'assistant', message: {
                content: [{ type: 'tool_use', id: 'tool', name: 'Write', input: { content: large } }]
            } } }
        })
        const full = await h.read()
        const preview = await h.read({ ...query, projection: 'messages.preview.v1' })
        expect(JSON.stringify(full.messages)).toContain('hidden-middle')
        expect(JSON.stringify(preview.messages)).not.toContain('hidden-middle')
        expect(preview.messages[0]?.truncatedContent?.fields).toContain('tool_use.input')
        expect(preview.page.readThroughRevision).toBeUndefined()
        const token = await new SignJWT({ uid: 1, ns: 'test' }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
        const original = await h.app.request(`/api/sessions/${h.sessionId}/messages?limit=200&withRowHashes=1&previewMode=1`, {
            headers: { authorization: `Bearer ${token}` }
        })
        expect((await original.json() as { messages: unknown[] }).messages).toEqual(preview.messages)
    })

    it('returns a whole target instead of an expensive patch when all members change', async () => {
        h.add(1, 2)
        const small = { ...query, intent: { ...query.intent, limit: 2 } }
        const first = await h.read(small)
        h.add(3, 4)
        const next = await h.read({ ...small, base: first.next })
        expect(next.result).toBe('replace')
        expect(next.messages.map(m => m.seq)).toEqual([3, 4])
    })

    it('does not accept missing auth, cross-namespace or malformed bodies; supports two kill switches', async () => {
        const url = `/api/sessions/${h.sessionId}/timeline/query`
        expect((await h.app.request(url, { method: 'POST' })).status).toBe(401)
        expect([403, 404]).toContain((await h.send(query, 1, 'other')).status)
        expect(h.engine.readTimelineTail(h.sessionId, 'other', 20)).toBeNull()
        expect((await h.send('{')).status).toBe(400)
        expect((await h.send({ ...query, namespace: 'other' })).status).toBe(400)
        expect((await h.send('x'.repeat(4097))).status).toBe(413)
        const initial = await h.read()
        process.env.BERRY_TIMELINE_PATCH = '0'
        expect((await h.read({ ...query, base: initial.next })).result).toBe('replace')
        process.env.BERRY_TIMELINE_READ = '0'
        const disabled = await h.send(query)
        expect(disabled.status).toBe(409)
        expect(await disabled.json()).toMatchObject({ code: 'timeline_unavailable' })
    })
    it('invalidates timed-out or evicted handles, even when a client retains them', () => {
        let now = 0
        const views = new TimelineViews(500, 100, () => now)
        const snapshot = h.engine.readTimelineTail(h.sessionId, 'test', 200)!
        const call = (base?: string) => views.respond({ namespace: 'test', userId: 1 }, h.sessionId, { ...query, base }, snapshot, true)
        const one = call()
        expect(call(one.next).result).toBe('unchanged')
        now = 100
        const two = call(one.next)
        expect(two.result).toBe('reset')
        call()
        expect(call(two.next).result).toBe('reset')
    })
})

// A second WAL connection commits *between* head and member selection. Without
// the encompassing read transaction, the first response has head 200 but row 201.
it('holds one SQLite snapshot across a real concurrent WAL commit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-timeline-wal-'))
    const path = join(dir, 'test.db')
    const reader = harness(path)
    const writer = new Store(path)
    try {
        reader.add(1, 200)
        const { sessionId, engine } = reader
        const messages = reader.store.messages
        const getHead = messages.getNewestMessagePosition.bind(messages)
        let inserted = false
        messages.getNewestMessagePosition = id => {
            const head = getHead(id)
            if (!inserted) {
                inserted = true
                writer.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'later' } }, 'later', null, 1201)
                writer.messages.markMessagesInvoked(id, ['later'], 1201)
            }
            return head
        }
        const expected = engine.getTimelineStamp(sessionId, 'test')
        const stamped = engine.readStampedTail(sessionId, 'test', 200, false)!
        expect(stamped.stamp).toBe(expected)
        expect(stamped.stamp).not.toBe(engine.getTimelineStamp(sessionId, 'test'))
        const first = stamped.snapshot
        if (first === 'deferred') throw new Error('foreground read deferred')
        expect(inserted).toBe(true)
        expect(first.page.snapshotHeadSeq).toBe(200)
        expect(first.messages.map(m => m.seq)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1))
        const second = engine.readTimelineTail(sessionId, 'test', 200)!
        expect(second.page.snapshotHeadSeq).toBe(201)
        expect(second.messages.map(m => m.seq)).toEqual(Array.from({ length: 200 }, (_, i) => i + 2))
    } finally {
        writer.close()
        reader.store.close()
        rmSync(dir, { recursive: true, force: true })
    }
})
