import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { CommandReceiptSchema } from '@berry/protocol/commands'
import { Store } from '../../store'
import { RpcRegistry } from '../../socket/rpcRegistry'
import { SyncEngine } from '../../sync/syncEngine'
import { createAuthMiddleware, type WebAppEnv } from '../middleware/auth'
import { signWebJwt } from '../authTokens'
import { createCommandRoutes } from './commands'

const secret = randomBytes(32)
const commandId = 'test-command-0001'
const send = { contract: 1, commandId, kind: 'send', payload: { text: '🍓', localId: 'local' } }
const stores: Store[] = []
let dir: string, previous: string | undefined
function harness() {
    const store = new Store(join(dir, 'test.db'))
    stores.push(store)
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.stop()
    const session = engine.getOrCreateSession('cmd', { path: '/test', host: 'local', flavor: 'claude' }, null, 'test')
    session.active = true
    const app = new Hono<WebAppEnv>()
    app.use('/api/*', createAuthMiddleware(secret))
    app.route('/api', createCommandRoutes(() => engine, store))
    const path = `/api/sessions/${session.id}/commands`
    const request = async (body?: unknown, uid = 1, ns = 'test', id = commandId) => {
        const token = await signWebJwt(secret, uid, ns)
        return app.request(body === undefined ? `${path}/${id}` : path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body)
        })
    }
    return { app, path, store, engine, session, request }
}
const parse = async (r: Response) => {
    expect(r.status).toBe(200)
    expect(r.headers.get('cache-control')).toContain('no-store')
    return CommandReceiptSchema.parse(await r.json())
}
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'berry-commands-'))
    previous = process.env.BERRY_SESSION_COMMANDS
    process.env.BERRY_SESSION_COMMANDS = '1'
})
afterEach(() => {
    for (const store of stores.splice(0)) store.close()
    rmSync(dir, { recursive: true, force: true })
    if (previous === undefined) delete process.env.BERRY_SESSION_COMMANDS
    else process.env.BERRY_SESSION_COMMANDS = previous
})

describe('session commands', () => {
    it('reserves before side effects across two SQLite connections, then replays after restart', async () => {
        const a = harness(), b = harness()
        expect(a.session.id).toBe(b.session.id)
        let writes = 0
        const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>()
        a.engine.sendMessage = b.engine.sendMessage = async () => {
            writes++
            started.resolve()
            await gate.promise
            return { cancelledBeforeArrival: true }
        }
        const first = a.request(send)
        await Promise.race([started.promise, first.then(() => { throw new Error('No dispatch') })])
        try {
            const concurrent = await b.request(send)
            expect(concurrent.status).toBe(409)
            expect(await concurrent.json()).toMatchObject({ code: 'command_pending' })
            expect((await parse(await b.request())).state).toBe('pending')
            const collision = await b.request({ ...send, payload: { ...send.payload, text: 'different' } })
            expect(collision.status).toBe(409)
            expect(await collision.json()).toMatchObject({ code: 'command_conflict' })
        } finally { gate.resolve() }
        const answer = await parse(await first)
        expect(answer).toMatchObject({ state: 'completed', result: { ok: true, cancelledBeforeArrival: true } })
        expect(await parse(await b.request({ ...send, payload: { localId: 'local', text: '🍓', attachments: [] } }))).toEqual(answer)
        a.store.close(); b.store.close()
        const restart = harness()
        restart.engine.sendMessage = async () => { writes++ }
        restart.session.active = false
        expect(await parse(await restart.request(send))).toEqual(answer)
        expect(await parse(await restart.request())).toEqual(answer)
        expect(writes).toBe(1)
    })
    it('authenticates, isolates receipts, rejects bad inputs and never downgrades a known write', async () => {
        const h = harness()
        let count = 0
        h.engine.sendMessage = async () => { count++ }
        expect((await h.app.request(h.path, { method: 'POST' })).status).toBe(401)
        expect((await h.request(send, 1, 'foreign')).status).toBe(403)
        expect((await h.request({ ...send, namespace: 'foreign' })).status).toBe(400)
        expect((await h.request({ ...send, payload: { text: '' } })).status).toBe(400)
        expect((await h.request()).status).toBe(404)
        await parse(await h.request(send))
        expect((await h.request(undefined, 2)).status).toBe(404)
        expect((await h.request(undefined, 1, 'foreign')).status).toBe(403)
        process.env.BERRY_SESSION_COMMANDS = '0'
        expect((await parse(await h.request(send))).state).toBe('completed')
        expect((await h.request({ ...send, payload: { text: 'changed' } })).status).toBe(409)
        expect((await parse(await h.request())).state).toBe('completed')
        const off = await h.request({ ...send, commandId: 'other-command-0002', payload: { ...send.payload, localId: 'new' } })
        expect(off.status).toBe(409)
        expect(await off.json()).toMatchObject({ code: 'commands_unavailable' })
        expect(count).toBe(1)
    })
    it('releases only known pre-dispatch refusals and never retries an uncertain RPC', async () => {
        const h = harness()
        h.session.active = false
        expect((await h.request(send)).status).toBe(409)
        h.session.active = true
        let count = 0
        h.engine.sendMessage = async () => {
            if (++count === 1) throw new Error('Conversation history action already in progress')
            throw new Error('lost acknowledgement')
        }
        expect(await (await h.request(send)).json()).toMatchObject({ code: 'transcript_busy' })
        expect((await h.request()).status).toBe(404)
        for (let i = 0; i < 2; i++) expect((await h.request(send)).status).toBe(503)
        expect((await parse(await h.request())).state).toBe('unknown')
        expect(count).toBe(2)
    })
    it('recovers only the original handoff after restart, read-only until an enabled replay', async () => {
        const a = harness()
        const key = { namespace: 'test', userId: 1, sessionId: a.session.id, commandId }
        let attempts = 0
        a.engine.sendMessage = async id => {
            attempts++
            expect(a.store.commandLedger.dispatch.reference(key)).toBe('local')
            a.store.messages.addMessage(id, {
                role: 'user', content: { type: 'text', text: 'strawberry' },
                meta: { sentFrom: 'webapp', translatedFrom: '🍓' }
            }, 'local')
            throw new Error('lost acknowledgement')
        }
        expect((await a.request(send)).status).toBe(503)
        a.store.close()
        const b = harness()
        b.engine.sendMessage = async () => { attempts++ }
        expect((await b.request(undefined, 2)).status).toBe(404)
        const db = (b.store as unknown as { db: Database }).db
        db.exec('PRAGMA query_only = ON')
        try {
            expect(await parse(await b.request())).toMatchObject({ state: 'completed', result: { ok: true } })
            process.env.BERRY_SESSION_COMMANDS = '0'
            expect((await parse(await b.request(send))).state).toBe('completed')
            expect(b.store.commandLedger.get(key)?.state).toBe('unknown')
        } finally {
            db.exec('PRAGMA query_only = OFF')
            process.env.BERRY_SESSION_COMMANDS = '1'
        }
        expect((await parse(await b.request(send))).state).toBe('completed')
        expect(b.store.commandLedger.get(key)?.state).toBe('completed')
        expect(attempts).toBe(1)
    })

    it('keeps mismatched evidence unknown and blocks another command for the same local id', async () => {
        const h = harness()
        let attempts = 0
        h.engine.sendMessage = async () => { attempts++; throw new Error('lost') }
        expect((await h.request(send)).status).toBe(503)
        const other = { ...send, commandId: 'test-command-0002' }
        expect((await h.request(other)).status).toBe(409)
        h.store.messages.addMessage(h.session.id, {
            role: 'user', content: { type: 'text', text: 'different' }, meta: { sentFrom: 'webapp' }
        }, 'local')
        expect((await parse(await h.request())).state).toBe('unknown')
        expect((await h.request(send)).status).toBe(503)
        process.env.BERRY_SESSION_COMMANDS = '0'
        expect(await (await h.request(other)).json()).toMatchObject({ code: 'command_conflict' })
        expect(attempts).toBe(1)
    })

    it('rolls back the claim when recording the reference fails, before calling the engine', async () => {
        const h = harness()
        let attempts = 0
        h.engine.sendMessage = async () => { attempts++ }
        h.store.commandLedger.ensureInstalled()
        const db = (h.store as unknown as { db: Database }).db
        db.exec(`CREATE TRIGGER fail_record BEFORE INSERT ON command_dispatch BEGIN SELECT RAISE(ABORT, 'disk error'); END`)
        expect((await h.request(send)).status).toBe(503)
        expect((await h.request()).status).toBe(404)
        expect(attempts).toBe(0)
        db.exec('DROP TRIGGER fail_record')
        expect((await parse(await h.request(send))).state).toBe('completed')
        expect(attempts).toBe(1)
    })

    it('dispatches queue operations to their original methods exactly once, including automatic cancellation', async () => {
        const h = harness()
        const called: string[] = []
        h.engine.cancelQueuedMessage = async (_s, id, options) => {
            called.push(`cancel:${options?.automatic}`)
            return { status: 'cancelled', localId: id, unconfirmed: true }
        }
        h.engine.retryIndeterminateMessage = async (_s, id) => { called.push('retry'); return { status: 'retried', localId: id } }
        h.engine.deliverQueuedMessageNow = async (_s, id) => { called.push('deliver'); return { status: 'delivered', localId: id } }
        h.engine.steerQueuedMessage = async (_s, id) => { called.push('steer'); return { status: 'steered', localId: id } }
        for (const kind of ['cancel', 'retry', 'deliver-now', 'steer']) {
            const payload = { messageId: 'm', ...(kind === 'cancel' ? { automatic: true } : {}) }
            const cmd = { ...send, kind, payload, commandId: `${commandId}-${kind}` }
            const receipt = await parse(await h.request(cmd))
            expect(await parse(await h.request(cmd))).toEqual(receipt)
            if (kind === 'cancel') expect(receipt).toMatchObject({ result: { unconfirmed: true } })
        }
        expect(called).toEqual(['cancel:true', 'retry', 'deliver', 'steer'])
    })
    it('revalidates invoked message references and never resurrects a pruned body', async () => {
        const { engine, request, store, session } = harness()
        const row = store.messages.syncNativeQueuedMessage(session.id, 'q', 'private-body')
        let attempts = 0
        engine.retryIndeterminateMessage = async () => {
            attempts++
            return { status: 'invoked', message: engine.getMessage(session.id, row.id)! }
        }
        const command = { ...send, kind: 'retry', payload: { messageId: row.id } }
        const receipt = await parse(await request(command))
        const key = { sessionId: session.id, namespace: 'test', userId: 1, commandId }
        expect(store.commandLedger.get(key)?.body).toEqual({ status: 'invoked', messageId: row.id })
        expect(await parse(await request())).toEqual(receipt)
        store.messages.cancelQueuedMessage(session.id, row.id)
        expect((await parse(await request())).state).toBe('unknown')
        expect((await request(command)).status).toBe(503)
        expect(attempts).toBe(1)
    })

    it('never hands out a late response after session deletion', async () => {
        const { engine, request, store, session } = harness()
        engine.sendMessage = async () => { store.sessions.deleteSession(session.id, 'test') }
        expect((await request(send)).status).toBe(503)
        expect((await request()).status).toBe(404)
    })

    it('shares model restrictions, preserves effort and replays deterministic errors', async () => {
        const h = harness()
        const inputs: unknown[] = []
        h.engine.applySessionConfig = async (_s, input) => { inputs.push(input) }
        const cmd = { ...send, kind: 'model', payload: { model: 'example', effort: null } }
        await parse(await h.request(cmd)); await parse(await h.request(cmd))
        expect(inputs).toEqual([cmd.payload])
        h.session.metadata!.flavor = 'codex'
        const denied = { ...cmd, commandId: 'model-command-002' }
        expect((await h.request(denied)).status).toBe(400)
        expect(await parse(await h.request(undefined, 1, 'test', denied.commandId))).toMatchObject({ state: 'failed', status: 400 })
        expect(inputs).toHaveLength(1)
    })
})


it('commits a real queued message and its completed receipt in one transaction before delivery', async () => {
    const h = harness()
    const db = (h.store as unknown as { db: Database }).db
    const finish = h.store.commandLedger.finish.bind(h.store.commandLedger)
    let atomic = false
    h.store.commandLedger.finish = (...args) => {
        atomic = db.inTransaction
        return finish(...args)
    }
    const result = await h.request({ ...send, payload: { ...send.payload, scheduledAt: Date.now() + 60_000 } })
    expect(result.status).toBe(200)
    expect(atomic).toBe(true)
    expect((await parse(await h.request())).state).toBe('completed')
    expect(db.query('SELECT COUNT(*) AS n FROM messages WHERE local_id=?').get('local')).toEqual({ n: 1 })
})

it('rolls the message back when a receipt update is rejected and does not retry on reconnect', async () => {
    const h = harness()
    const db = (h.store as unknown as { db: Database }).db
    const finish = h.store.commandLedger.finish.bind(h.store.commandLedger)
    h.store.commandLedger.finish = (...args) => args[2].state === 'completed' ? false : finish(...args)
    expect((await h.request(send)).status).toBe(503)
    expect(db.query('SELECT COUNT(*) AS n FROM messages WHERE local_id=?').get('local')).toEqual({ n: 0 })
    expect((await parse(await h.request())).state).toBe('unknown')
    h.store.commandLedger.finish = finish
    expect((await h.request(send)).status).toBe(503)
    expect(db.query('SELECT COUNT(*) AS n FROM messages WHERE local_id=?').get('local')).toEqual({ n: 0 })
})
