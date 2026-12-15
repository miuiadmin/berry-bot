// bun run --cwd web e2e/unified-weak-network.mjs — loopback only, no runner or external account.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiClient } from '../src/api/client'
import { sendCommandId } from '../src/api/sessionCommands'
import {
    clearMessageWindow, getMessageWindowState, observeTimelineStamp, subscribeMessageWindow, syncTailMessages
} from '../src/lib/message-window-store'

const home = mkdtempSync(join(tmpdir(), 'berry-weak-network-'))
const hub = join(import.meta.dir, '../../hub/src')
const originalFetch = globalThis.fetch
const rounds = Number(process.env.BERRY_WEAK_NETWORK_ROUNDS ?? 6)
assert(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 100, 'rounds must be between 1 and 100')
const calls = [], roundMs = []
let server, store, engine, id, unsubscribe
try {
    Object.assign(process.env, {
        HOME: home, BERRY_HOME: home, DB_PATH: ':memory:', CLI_API_TOKEN: randomBytes(32).toString('hex'),
        BERRY_API_ROLLOUT_PERCENT: '100', BERRY_API_OBSERVE: '1', BERRY_SESSION_COMMANDS: '1',
        BERRY_TIMELINE_READ: '1', BERRY_TIMELINE_PATCH: '1', BERRY_TIMELINE_INDEX: '1',
        BERRY_TIMELINE_RECOVERY: '1', BERRY_TIMELINE_RANGE: '1'
    })
    const { createConfiguration } = await import(`${hub}/configuration.ts`)
    await createConfiguration()
    const { Store } = await import(`${hub}/store/index.ts`)
    const { SyncEngine } = await import(`${hub}/sync/syncEngine.ts`)
    const { RpcRegistry } = await import(`${hub}/socket/rpcRegistry.ts`)
    const { createWebApp } = await import(`${hub}/web/server.ts`)
    const { signWebJwt } = await import(`${hub}/web/authTokens.ts`)
    store = new Store(join(home, 'fixture.db'))
    engine = new SyncEngine(store, {}, new RpcRegistry(), { broadcast() {} })
    engine.stop()
    const session = engine.getOrCreateSession('weak', { path: home, host: 'local', flavor: 'claude' }, null, 'default')
    session.active = true
    id = session.id
    const jwtSecret = randomBytes(32)
    const app = createWebApp({ store, getSyncEngine: () => engine, getSseManager: () => null,
        getVisibilityTracker: () => null, jwtSecret, vapidPublicKey: '', embeddedAssetMap: null })
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req => app.fetch(req) })
    const baseUrl = server.url.origin
    let loseAck = false, failRead = false
    let lostAcks = 0, recoveredReads = 0, repeatedStampReads = 0
    globalThis.fetch = async (input, init) => {
        const req = new Request(input, init)
        const url = new URL(req.url)
        assert.equal(url.origin, baseUrl)
        const route = url.pathname.split(`/sessions/${id}/`).at(-1).replace(/^commands\/.+$/, 'receipt')
        const slowRead = failRead && route === 'timeline/query'
        const response = await originalFetch(req, { redirect: 'error', proxy: null })
        calls.push(`${req.method} ${route} ${response.status}`)
        // Discard only real successful answers, after the Hub has finished processing.
        if (response.ok && route === 'commands' && loseAck) {
            loseAck = false
            lostAcks++
            await response.arrayBuffer()
            await Bun.sleep(8)
            throw new TypeError('fixture: disconnected after commit')
        }
        if (response.ok && slowRead) {
            failRead = false
            await response.arrayBuffer()
            await Bun.sleep(15)
            return Response.json({ code: 'hub_not_connected' }, { status: 503 })
        }
        return response
    }
    const client = async namespace => {
        const api = new ApiClient(await signWebJwt(jwtSecret, 1, namespace), { baseUrl })
        const { clientCapabilities } = await api.getBootstrap()
        for (const feature of ['sessionCommands', 'timelineRead', 'timelineRange']) assert.equal(clientCapabilities[feature], 1)
        return api
    }
    const api = await client('default')
    const other = await client('other')
    const realSend = engine.sendMessage.bind(engine)
    let gate, writes = 0
    engine.sendMessage = async (...args) => {
        writes++
        if (gate) {
            gate.entered.resolve()
            await gate.resume.promise
        }
        return realSend(...args)
    }
    const state = () => getMessageWindowState(id)
    const current = () => true
    const observe = stamp => observeTimelineStamp(api, id, stamp, current)
    const rows = () => store.messages.getAllMessages(id)
    // A non-empty verified base enables reconciliation instead of the cold GET.
    store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'seed' } }, 'seed', null, 1000)
    store.messages.markMessagesInvoked(id, ['seed'], 1000)
    unsubscribe = subscribeMessageWindow(id, () => {})
    await syncTailMessages(api, id)
    const expected = ['seed']
    for (let i = 1; i <= rounds; i++) {
        const start = performance.now()
        const local = `weak-${i}`
        const key = await sendCommandId(local)
        const at = Date.now() + 3600000
        const send = (actor = api, text = local) => actor.sendMessage(id, text, local, [], at, 'queue')
        // Hold the ledger owner before the side effect so the duplicate really overlaps it.
        const begin = calls.length
        gate = { entered: Promise.withResolvers(), resume: Promise.withResolvers() }
        loseAck = true
        const owner = send()
        try {
            await Promise.race([gate.entered.promise, owner.then(() => assert.fail('write skipped engine'))])
            await assert.rejects(send(), e => e.status === 409 && e.code === 'command_pending')
            assert.equal(rows().length, i)
        } finally {
            gate.resume.resolve()
            gate = undefined
            assert.deepEqual(await owner, { ok: true })
        }
        assert.equal(loseAck, false)
        assert.deepEqual(calls.slice(begin), ['POST commands 409', 'GET receipt 200', 'POST commands 200', 'GET receipt 200'])
        assert.equal((await api.getCommandReceipt(id, key)).state, 'completed')
        assert.deepEqual(await send(), { ok: true })
        await assert.rejects(send(api, 'different'), e => e.status === 409 && e.code === 'command_conflict')
        expected.push(local)
        assert.equal(writes, i)
        assert.deepEqual(rows().map(m => m.localId), expected)
        assert.equal(rows().at(-1).scheduledAt, at)

        // Feed the same Hub heartbeat watermark again after a slow failed tail read.
        const stamp = engine.getTimelineStamp(id, 'default')
        const previousHead = state().verifiedThrough
        const beforeRead = calls.length
        failRead = true
        await observe(stamp)
        assert.equal(failRead, false)
        assert.equal(state().pendingGapRecovery, true)
        assert.deepEqual(state().verifiedThrough, previousHead)
        assert.deepEqual(state().messages.map(m => m.localId), expected.slice(0, -1))
        await observe(stamp)
        assert.equal(state().warning, null)
        assert.equal(state().pendingGapRecovery, false)
        assert.equal(state().verifiedThrough.seq, rows().at(-1).seq)
        assert.deepEqual(state().messages.map(m => m.id), rows().map(m => m.id))
        const reads = calls.slice(beforeRead)
        assert(reads.length >= 2 && reads.every(call => call === 'POST timeline/query 200'))
        recoveredReads++
        const settled = calls.length
        for (let repeat = 0; repeat < 4; repeat++) await observe(stamp)
        repeatedStampReads += calls.length - settled
        assert.equal(calls.length, settled, 'confirmed watermark triggered another request')
        roundMs.push(Number((performance.now() - start).toFixed(2)))
    }
    // A real JWT in another namespace must neither read receipts nor downgrade to legacy routes.
    const denied = calls.length
    const forbidden = e => e.status === 403
    await assert.rejects(other.sendMessage(id, 'blocked', 'blocked', [], Date.now() + 3600000, 'queue'), forbidden)
    await assert.rejects(other.getCommandReceipt(id, await sendCommandId(expected[1])), forbidden)
    await assert.rejects(other.getMessages(id, { beforeAt: Date.now(), beforeSeq: 1, limit: 2 }), forbidden)
    assert.deepEqual(calls.slice(denied), ['POST commands 403', 'GET receipt 403', 'POST timeline/query 403'])
    assert(other.sessionCommandsAvailable() && other.timelineRangeAvailable())
    assert.equal(writes, rounds)
    assert.deepEqual(rows().map(m => m.localId), expected)
    console.log(JSON.stringify({ rounds, roundMs, writes, storedCommands: rows().length - 1, seedRows: 1, verifiedThrough: state().verifiedThrough.seq,
        lostAcks, recoveredReads, repeatedStampReads, denied: calls.slice(denied), requests: calls.length }))
} finally {
    globalThis.fetch = originalFetch
    unsubscribe?.()
    if (id) clearMessageWindow(id)
    await server?.stop(true)
    engine?.stop()
    store?.close()
    rmSync(home, { recursive: true, force: true })
}
