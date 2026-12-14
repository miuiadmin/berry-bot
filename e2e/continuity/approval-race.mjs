// Run from the repository root with Bun. The transport drops a committed response;
// only the real CLI handler decides which competing answer reaches the adapter.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const home = mkdtempSync(join(tmpdir(), 'berry-approval-'))
process.on('exit', () => rmSync(home, { recursive: true, force: true }))
process.env.BERRY_HOME = process.env.HOME = home
process.env.CLI_API_TOKEN = randomBytes(32).toString('hex')
process.env.DB_PATH = join(home, 'store.db')
const hub = '../../hub/src/'
const { Store } = await import(hub+'store/index.ts')
const { SyncEngine } = await import(hub+'sync/syncEngine.ts')
const { RpcRegistry } = await import(hub+'socket/rpcRegistry.ts')
const { RpcTimeoutError } = await import(hub+'sync/rpcGateway.ts')
const { createWebApp } = await import(hub+'web/server.ts')
const { createConfiguration } = await import(hub+'configuration.ts')
const { signWebJwt } = await import(hub+'web/authTokens.ts')
const { PERMISSION_REQUEST_NOT_FOUND_MESSAGE, RPC_METHODS } = await import('../../shared/src/rpcMethods.ts')
const { BasePermissionHandler } = await import('../../cli/src/modules/common/permission/BasePermissionHandler.ts')
await createConfiguration()
const secret = randomBytes(32)
const headers = async uid => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${await signWebJwt(secret, uid, 'test')}` })
const clients = [await headers(1), await headers(2)]
for (const first of ['approve', 'deny']) {
    let state = { requests: {}, completedRequests: {} }
    let receive
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    const outcomes = []
    class Adapter extends BasePermissionHandler {
        ask() { this.addPendingRequest('r', 'fixture', {}, {resolve: answer => outcomes.push(answer), reject: assert.fail}) }
        async handlePermissionResponse(response, pending) {
            started.resolve()
            await release.promise
            const answer = response.approved ? 'approved' : 'denied'
            pending.resolve(answer)
            return { status: answer, decision: answer }
        }
        handleMissingPendingResponse() { throw new Error(PERMISSION_REQUEST_NOT_FOUND_MESSAGE) }
    }
    const handler = new Adapter({rpcHandlerManager: {registerHandler: (_, fn) => { receive = fn }}, updateAgentState: fn => {state = fn(state)}})
    handler.ask()
    let store, engine, app, session, calls = 0
    function open(existing) {
        store = new Store(process.env.DB_PATH)
        engine = new SyncEngine(store, {}, new RpcRegistry(), {broadcast() {}})
        session = existing ? engine.getSessionByNamespace(existing, 'test')
            : engine.getOrCreateSession('fixture-'+first, {path: home, host:'fixture',flavor:'claude'}, state,'test')
        session.active = true
        // The transport exposes the same error envelope as the real socket manager.
        engine.rpcGateway.sessionRpc = async (id, method, payload) => {
            assert.equal(id, session.id)
            assert.equal(method, RPC_METHODS.Permission)
            calls++
            try { await receive(payload) } catch (e) { return {error: e.message} }
            throw new RpcTimeoutError(`${id}:${method}`, 30000)
        }
        app = createWebApp({store, getSyncEngine:()=>engine, getSseManager:()=>null, getVisibilityTracker:()=>null,
            jwtSecret:secret, vapidPublicKey:'', embeddedAssetMap:null})
    }
    const submit = (index, action) => app.request(`/api/sessions/${session.id}/permissions/r/${action}`,
        {method:'POST', headers:clients[index], body:'{}'})
    const other = first === 'approve' ? 'deny' : 'approve'
    try {
        open()
        const id = session.id
        const winner = submit(0, first)
        await Promise.race([started.promise, winner.then(r=>{throw Error(`first request did not reach adapter: ${r.status}`)})])
        const conflict = await submit(1, other)
        assert.equal(conflict.status, 409, await conflict.text())
        assert.ok(state.requests.r)
        assert.deepEqual(outcomes, [])
        release.resolve()
        assert.equal((await winner).status, 503)
        assert.equal(state.requests.r, undefined)
        assert.equal(state.completedRequests.r.status, first === 'approve' ? 'approved' : 'denied')
        // Lose the RPC acknowledgement, not the independent agent-state channel. Write through
        // the production versioned store and check what *both* clients actually read after restart.
        const old = store.sessions.getSession(session.id)
        store.sessions.updateSessionAgentState(id, state, old.agentStateVersion, 'test')
        assert.equal(store.sessions.getSession(id).agentStateVersion, old.agentStateVersion + 1)
        engine.stop(); store.close(); open(id)
        for (const headers of clients) {
            const response = await app.request(`/api/sessions/${id}`, { headers })
            assert.equal(response.status, 200)
            const { session: snapshot } = await response.json()
            assert.equal(snapshot.agentState.requests?.r, undefined)
            assert.equal(snapshot.agentState.completedRequests.r.status, first === 'approve' ? 'approved' : 'denied')
        }
        assert.equal(session.id, id)
        assert.equal(calls, 2, 'restarting Core must not submit an answer')
        const stale = await submit(1, other)
        assert.equal(stale.status, 404)
        assert.equal(calls, 2, 'a settled decision cannot be dispatched again after restart')
        assert.deepEqual(outcomes, [first === 'approve' ? 'approved' : 'denied'])
        console.log('PASS',first,'first: concurrent conflict, lost ACK, Core reopened, one adapter resolution')
    } finally { release.resolve(); engine?.stop(); store?.close() }
}
