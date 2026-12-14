// Run from web/: bun e2e/timeline-query.mjs. Real Hub router, JWT, SQLite and Web store.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiClient } from '../src/api/client'
import { markReconcilePage } from '../src/api/reconcilePage'
import { clearMessageWindow, fetchOlderMessages, observeTimelineStamp, setMessageWindowTargetLock, subscribeMessageWindow, getMessageWindowState, getTimelineView, recoverWindowAfterGapResume, setMessageViewMode, syncTailMessages } from '../src/lib/message-window-store'

const home = mkdtempSync(join(tmpdir(), 'berry-timeline-'))
const hub = join(import.meta.dir, '../../hub/src')
const calls = []
let server, store, engine, id, manager
let failTailOnce = false
try {
    Object.assign(process.env, {
        HOME: home, BERRY_HOME: home, DB_PATH: ':memory:', BERRY_TIMELINE_READ: '1', BERRY_TIMELINE_PATCH: '1',
        BERRY_TIMELINE_INDEX: '1', BERRY_TIMELINE_RECOVERY: '1', BERRY_TIMELINE_RANGE: '0', BERRY_PREVIEW_BATCH: '0', BERRY_CHANGE_CHECK: '0',
        CLI_API_TOKEN: randomBytes(32).toString('hex')
    })
    const { createConfiguration } = await import(`${hub}/configuration.ts`)
    await createConfiguration()
    const { Store } = await import(`${hub}/store/index.ts`)
    const { RpcRegistry } = await import(`${hub}/socket/rpcRegistry.ts`)
    const { SyncEngine } = await import(`${hub}/sync/syncEngine.ts`)
    const { signWebJwt } = await import(`${hub}/web/authTokens.ts`)
    const { createWebApp } = await import(`${hub}/web/server.ts`)
    store = new Store(':memory:')
    engine = new SyncEngine(store, {}, new RpcRegistry(), { broadcast() {} })
    engine.stop()
    id = engine.getOrCreateSession('integration', { path: '/fixture', host: 'local' }, null, 'default').id
    const add = n => {
        const key = `entry-${n}`
        store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: key + 'x'.repeat(800) } }, key, null, n + 1000)
        store.messages.markMessagesInvoked(id, [key], 1000 + n)
    }
    for (let i = 1; i <= 200; i++) add(i)
    const { SSEManager } = await import(`${hub}/sse/sseManager.ts`)
    const { VisibilityTracker } = await import(`${hub}/visibility/visibilityTracker.ts`)
    const tracker = new VisibilityTracker()
    manager = new SSEManager(25, tracker)
    const jwtSecret = randomBytes(32)
    const app = createWebApp({ store, getSyncEngine: () => engine, getSseManager: () => manager,
        getVisibilityTracker: () => tracker, jwtSecret, vapidPublicKey: '', embeddedAssetMap: null })
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
        const path = new URL(req.url).pathname
        if (failTailOnce && path.endsWith('/timeline/query') && (await req.clone().json()).intent.kind === 'tail') {
            failTailOnce = false
            calls.push(['service-unavailable', 503])
            return Response.json({ code: 'hub_not_connected' }, { status: 503 })
        }
        const response = await app.fetch(req)
        if (path.endsWith('/timeline/query')) {
            const copy = response.clone()
            const decoded = copy.headers.get('content-encoding') === 'gzip'
                ? new Response(copy.body.pipeThrough(new DecompressionStream('gzip'))) : copy
            const value = await decoded.json()
            calls.push([value.result ?? value.kind ?? value.code, value.messages?.length ?? value.data?.messages?.length ?? 0])
        } else if (path.endsWith('/messages')) calls.push(['GET', response.status])
        return response
    } })
    const token = await signWebJwt(jwtSecret, 1, 'default')
    const api = new ApiClient(token, { baseUrl: server.url.origin })
    const bootstrap = await api.getBootstrap()
    assert.equal(bootstrap.clientCapabilities.timelineRead, 1)
    const known = new Map()
    const read = async () => {
        markReconcilePage(id, { epoch: 0, rows: new Map(known) })
        const result = await api.getMessages(id, { limit: 200 })
        for (const m of result.messages) known.set(m.id, m.rowHash)
        return result
    }
    assert.equal((await read()).messages.length, 200)
    assert.equal((await read()).messages.length, 0)
    add(201)
    const patch = await read()
    assert.deepEqual(patch.messages.map(m => m.seq), [201])
    assert.equal(patch.page.rowHashes.length, 200)
    process.env.BERRY_TIMELINE_PATCH = '0'
    assert.equal((await read()).messages.length, 200)
    process.env.BERRY_TIMELINE_READ = '0'
    assert.equal((await read()).messages.length, 200)
    assert.deepEqual(calls, [['replace', 200], ['unchanged', 0], ['patch', 1], ['replace', 200], ['timeline_unavailable', 0], ['GET', 200]])
    process.env.BERRY_TIMELINE_READ = '1'
    process.env.BERRY_TIMELINE_PATCH = '1'
    await api.getBootstrap()
    const count = calls.length
    await syncTailMessages(api, id)
    await recoverWindowAfterGapResume(api, id)
    add(202)
    await recoverWindowAfterGapResume(api, id)
    await recoverWindowAfterGapResume(api, id)
    const state = getMessageWindowState(id)
    assert.equal(state.warning, null)
    assert.equal(state.messages.at(-1).seq, 202)
    assert.equal(state.verifiedThrough.seq, 202)
    assert.deepEqual(calls.slice(count).filter(([kind]) => kind !== 'GET'), [['replace', 200], ['patch', 1], ['unchanged', 0]])
    // Turn on the second-stage capabilities without rebuilding the client.
    process.env.BERRY_TIMELINE_RANGE = '1'
    process.env.BERRY_CHANGE_CHECK = '1'
    process.env.BERRY_PREVIEW_BATCH = '1'
    const { clientCapabilities } = await api.getBootstrap()
    for (const name of ['timelineRange', 'changeCheck', 'previewBatch']) assert.equal(clientCapabilities[name], 1)
    const startRange = calls.length
    const historyOptions = { beforeAt: 1004, beforeSeq: 4, limit: 2 }
    const before = await api.getMessages(id, historyOptions)
    assert.deepEqual(before.messages.map(row => row.seq), [2, 3])
    const around = await api.getMessageContext(id, before.messages[1].id)
    assert.equal(around.targetMessageId, before.messages[1].id)
    const check = () => api.checkSessions([{ sessionId: id }])
    assert.equal((await check()).items[0].status, 'unchanged')
    const preview = base => api.fetchSessionPreviews([{ sessionId: id, base }, { sessionId: 'missing' }])
    const first = await preview()
    assert.deepEqual(first.items.map(i => i.status), ['changed', 'unavailable'])
    assert.equal(first.items[0].data.page.readThroughRevision, undefined)
    assert.equal((await preview(first.items[0].next)).items[0].status, 'hit')
    add(203)
    assert.equal((await check()).items[0].status, 'changed')
    assert.equal((await preview(first.items[0].next)).items[0].status, 'changed')
    const after = await api.getMessages(id, { afterAt: 1200, afterSeq: 200, epoch: 0, limit: 5, untilAt: 1202, untilSeq: 202 })
    assert.deepEqual(after.messages.map(row => row.seq), [201, 202])
    assert.equal(after.page.readThroughRevision, undefined)
    assert.equal(getMessageWindowState(id).verifiedThrough.seq, 202)
    assert.deepEqual(calls.slice(startRange).map(c => c[0]), ['before', 'around', 'after'])
    setMessageViewMode(id, 'history')
    const previousView = getTimelineView(id).messages.map(m => m.id)
    const beforeHistory = calls.length
    assert.equal((await fetchOlderMessages(api, id)).kind, 'applied')
    assert.equal(calls[beforeHistory][0], 'before')
    assert.equal(getMessageWindowState(id).messages[0].seq, 1)
    const loaded = getTimelineView(id).messages.map(m => m.id)
    assert.deepEqual(loaded.slice(-previousView.length), previousView)
    const anchor = loaded[12]
    await syncTailMessages(api, id)
    const history = getMessageWindowState(id)
    assert.equal(history.warning, null)
    assert.equal(history.verifiedThrough.seq, 203)
    assert.equal(history.viewMode, 'history')
    assert.deepEqual(history.messages.map(m => m.seq), Array.from({ length: 203 }, (_, i) => i + 1))
    assert.equal(getTimelineView(id).messages[12].id, anchor)
    assert.equal(calls.at(-1)[0], 'after')
    process.env.BERRY_TIMELINE_RANGE = '0'
    const viaFallback = await api.getMessages(id, historyOptions)
    assert.deepEqual(viaFallback.messages.map(m => m.id), before.messages.map(m => m.id))
    assert.deepEqual(calls.slice(-2), [['timeline_unavailable', 0], ['GET', 200]])
    assert.equal(api.timelineRangeAvailable(), false)
    assert.equal(api.previewBatchAvailable(), true)
    assert.equal(api.changeCheckAvailable(), true)
    // Keep the SSE connection healthy but never publish the SQLite writes to it.
    // Drive the same observer the hook dispatches to, on actual session heartbeats.
    process.env.BERRY_TIMELINE_RANGE = '1'
    await api.getBootstrap()
    const unsubscribe = subscribeMessageWindow(id, () => {})
    const current = () => true
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    const stream = await fetch(`${server.url.origin}/api/events?sessionId=${id}`, {
        headers: { authorization: `Bearer ${token}`, 'accept-encoding': 'identity' }, signal: controller.signal
    })
    assert.equal(stream.status, 200)
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    async function beat(expected) {
        for (;;) {
            const at = buffer.indexOf('\n\n')
            if (at < 0) {
                const { value, done } = await reader.read()
                assert(!done)
                buffer += value
                continue
            }
            const frame = buffer.slice(0, at)
            buffer = buffer.slice(at + 2)
            const line = frame.split('\n').find(v => v.startsWith('data:'))
            if (!line) continue
            const event = JSON.parse(line.slice(5))
            if (event.type === 'connection-changed') continue
            assert.equal(event.type, 'heartbeat')
            assert.equal(event.data.timeline.sessionId, id)
            if (event.data.timeline.stamp !== expected) continue
            assert(!frame.includes('id:'))
            return observeTimelineStamp(api, id, event.data.timeline.stamp, current)
        }
    }
    const stamp = () => engine.getTimelineStamp(id, 'default')
    try {
        await beat(stamp())
        const quiet = calls.length
        await beat(stamp())
        assert.equal(calls.length, quiet, 'equal heartbeats should not trigger a network read')
        add(204)
        await beat(stamp())
        assert.equal(getMessageWindowState(id).verifiedThrough.seq, 204)
        const queued = store.messages.syncNativeQueuedMessage(id, 'silent', 'first')
        await beat(stamp())
        const shown = () => getMessageWindowState(id).messages.find(m => m.id === queued.id)
        assert.match(JSON.stringify(shown()), /first/)
        const head = getMessageWindowState(id).verifiedThrough.seq
        store.messages.syncNativeQueuedMessage(id, 'silent', 'edited silently')
        failTailOnce = true
        const changed = stamp()
        await beat(changed)
        assert.equal(failTailOnce, false)
        assert.match(JSON.stringify(shown()), /first/)
        assert.equal(getMessageWindowState(id).pendingGapRecovery, true)
        await beat(changed)
        assert.match(JSON.stringify(shown()), /edited silently/)
        assert.equal(getMessageWindowState(id).verifiedThrough.seq, head)
        const beforeLock = calls.length
        setMessageWindowTargetLock(id, true)
        store.messages.cancelQueuedMessage(id, queued.id)
        await beat(stamp())
        assert.equal(calls.length, beforeLock, 'search target owns the locked window')
        setMessageWindowTargetLock(id, false)
        await beat(stamp())
        assert.equal(shown(), undefined)
        assert.equal(getMessageWindowState(id).epoch, store.messages.getMessageEpoch(id))
        const settled = calls.length
        await beat(stamp())
        assert.equal(calls.length, settled)
        console.log(JSON.stringify({ calls, fixedHead: state.verifiedThrough.seq, historyHead: history.verifiedThrough.seq,
            silentAppend: 204, silentEdit: head, recoveredDeletion: true, retriedSameStamp: true, repeatedBeatReads: calls.length - settled }))
    } finally {
        clearTimeout(timer)
        controller.abort()
        await reader.cancel().catch(() => {})
        unsubscribe()
    }
} finally {
    if (id) clearMessageWindow(id)
    manager?.stop()
    await server?.stop(true)
    store?.close()
    rmSync(home, { recursive: true, force: true })
}
