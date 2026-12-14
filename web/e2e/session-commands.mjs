// Run with `bun run --cwd web e2e/session-commands.mjs`. No external Hub, account, or runner.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiClient } from '../src/api/client'
import { sendCommandId } from '../src/api/sessionCommands'

const home = mkdtempSync(join(tmpdir(), 'berry-command-'))
const hub = join(import.meta.dir, '../../hub/src')
let server, store, engine
try {
    Object.assign(process.env, {
        HOME: home, BERRY_HOME: home, DB_PATH: ':memory:', CLI_API_TOKEN: randomBytes(32).toString('hex'),
        BERRY_SESSION_COMMANDS: '1', BERRY_PREVIEW_BATCH: '1', BERRY_PREVIEW_PLANNER: '1', BERRY_TIMELINE_INDEX: '1'
    })
    const { createConfiguration } = await import(`${hub}/configuration.ts`)
    await createConfiguration()
    const { Store } = await import(`${hub}/store/index.ts`)
    const { SyncEngine } = await import(`${hub}/sync/syncEngine.ts`)
    const { RpcRegistry } = await import(`${hub}/socket/rpcRegistry.ts`)
    const { createWebApp } = await import(`${hub}/web/server.ts`)
    const { signWebJwt } = await import(`${hub}/web/authTokens.ts`)
    const jwtSecret = randomBytes(32)
    const calls = []
    let sends = 0, lost = true
    store = new Store(join(home, 'session.db'))
    engine = new SyncEngine(store, {}, new RpcRegistry(), { broadcast() {} })
    engine.stop()
    const session = engine.getOrCreateSession('fixture', { path: '/fixture', host: 'local', flavor: 'claude' }, null, 'default')
    session.active = true
    const id = session.id
    const realSend = engine.sendMessage.bind(engine)
    engine.sendMessage = async (...args) => { sends++; return realSend(...args) }
    const app = createWebApp({ store, getSyncEngine: () => engine, getSseManager: () => null,
        getVisibilityTracker: () => null, jwtSecret, vapidPublicKey: '', embeddedAssetMap: null })
    server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
        const response = await app.fetch(req)
        const path = new URL(req.url).pathname
        if (path.includes('/commands')) {
            calls.push([req.method, response.status])
            // The actual Hub commits. Replace the first acknowledgment at the transport boundary.
            if (lost && req.method === 'POST' && response.status === 200) {
                lost = false
                await response.arrayBuffer()
                return Response.json({ code: 'command_unknown' }, { status: 503 })
            }
        }
        return response
    } })
    const api = new ApiClient(await signWebJwt(jwtSecret, 1, 'default'), { baseUrl: server.url.origin })
    assert.equal((await api.getBootstrap()).clientCapabilities.sessionCommands, 1)
    const local = '重发-🍓'
    const key = await sendCommandId(local)
    const at = Date.now() + 3600000
    const send = (text = 'scheduled') => api.sendMessage(id, text, local, [], at, 'queue')
    assert.deepEqual(await send(), { ok: true })
    assert.deepEqual(calls, [['POST', 200], ['GET', 200]])
    assert.deepEqual(await send(), { ok: true })
    await assert.rejects(send('different'), e => e.status === 409 && e.code === 'command_conflict')
    assert.equal(sends, 1)
    const rows = store.messages.getAllMessages(id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].localId, local)
    assert.equal(rows[0].scheduledAt, at)
    const preview = await api.fetchSessionPreviews([{ sessionId: id }])
    assert.equal(preview.items[0].status, 'changed')
    assert.equal(preview.items[0].data.messages[0].localId, local)
    process.env.BERRY_SESSION_COMMANDS = '0'
    assert.equal((await api.getCommandReceipt(id, key)).state, 'completed')
    assert.deepEqual(await send(), { ok: true })
    assert.equal(sends, 1)
    await api.getBootstrap()
    assert.equal(api.sessionCommandsAvailable(), false)
    assert.equal((await api.getCommandReceipt(id, key)).state, 'completed')
    console.log(JSON.stringify({ calls, sends, stored: rows.length, conflictingWrite: 'rejected', readAfterDisable: true }))
} finally {
    await server?.stop(true)
    engine?.stop()
    store?.close()
    rmSync(home, { recursive: true, force: true })
}
