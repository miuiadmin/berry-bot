// Run with `bun run --cwd web e2e/agent-directory.mjs`. No external Hub, account, or runner.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiClient } from '../src/api/client'
import { decodeToolCatalog, projectToolCall } from '@berry/protocol/toolSemantics'

const home = mkdtempSync(join(tmpdir(), 'berry-directory-'))
const hub = join(import.meta.dir, '../../hub/src')
let server, store, engine
try {
    Object.assign(process.env, {
        HOME: home, BERRY_HOME: home, DB_PATH: ':memory:', CLI_API_TOKEN: randomBytes(32).toString('hex'),
        BERRY_AGENT_DIRECTORY: '1', BERRY_TOOL_SEMANTICS: '1', BERRY_SESSION_COMMANDS: '1'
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
    let probes = 0
    store = new Store(join(home, 'session.db'))
    engine = new SyncEngine(store, {}, new RpcRegistry(), { broadcast() {} })
    engine.stop()
    const session = engine.getOrCreateSession('fixture', { path: '/fixture', host: 'local', flavor: 'dsh' }, null, 'default')
    session.active = true
    const id = session.id
    // Stub the runner boundary only: real JWT, HTTP, Hub routing, projection, Web adapter and model write.
    const machine = engine.getOrCreateMachine('test-machine', { host: 'local', platform: 'linux', happyCliVersion: '1' }, null, 'default')
    const modelId = '["provider", "模型-α"]'
    const listing = { success: true, catalogRevision: 7, currentModelId: null, currentEffortId: null,
        availableModels: [{ modelId, name: 'A', available: true, reasoningEfforts: [{ value: 'deep' }] },
            { modelId: 'disabled', name: 'B', available: false, unavailableReason: 'offline' }] }
    const applied = []
    const concurrent = Promise.withResolvers()
    let arriving = 0
    const canRead = engine.canReadTimeline.bind(engine)
    engine.applySessionConfig = async (sessionId, config) => { applied.push([sessionId, config]) }
    engine.listDshModelsForSession = async sid => {
        assert.equal(sid, id)
        probes++
        if (probes === 1) await concurrent.promise
        return listing
    }
    const variants = { success: true, variants: { 'alpha/beta': ['x', 'y'] } }
    engine.listOpencodeModelVariantsForMachine = async (mid, cwd) => {
        assert.equal(mid, machine.id)
        assert.equal(cwd, '/tmp/项目 ?#')
        return variants
    }
    const app = createWebApp({ store, getSyncEngine: () => engine, getSseManager: () => null,
        getVisibilityTracker: () => null, jwtSecret, vapidPublicKey: '', embeddedAssetMap: null })
    server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
        const path = new URL(req.url).pathname
        const pending = app.fetch(req)
        const response = await pending
        calls.push([path.split('/').pop(), response.status])
        return response
    } })
    const api = new ApiClient(await signWebJwt(jwtSecret, 1, 'default'), { baseUrl: server.url.origin })
    const bootstrap = await api.getBootstrap()
    assert.equal(bootstrap.clientCapabilities.agentDirectory, 1)
    const profile = await api.getAgentProfile(id, 'dsh')
    assert.equal(profile.capabilities.modelChange, true)
    assert.equal(probes, 0)
    const catalog = decodeToolCatalog(bootstrap.features.toolSemantics)
    assert.deepEqual(projectToolCall(catalog, 'call-1', 'functions.read_file'), {
        callId: 'call-1', rawName: 'functions.read_file', canonicalName: 'Read', category: 'file-read'
    })
    assert.equal(projectToolCall(catalog, 'call-2', 'custom'), null)
    assert.deepEqual((await api.getFeatures()).toolSemantics, bootstrap.features.toolSemantics)
    // Release the runner after both HTTP handlers enter their guarded RPC path,
    // not merely when TCP accepts the second request (auth is asynchronous).
    engine.canReadTimeline = (...args) => {
        if (++arriving === 2) queueMicrotask(() => concurrent.resolve())
        return canRead(...args)
    }
    const deadline = setTimeout(() => concurrent.reject(new Error('second request never arrived')), 5000)
    const [original, projected] = await Promise.all([
        api.getSessionDshModels(id), api.getAgentDirectory({ scope: 'session', id, flavor: 'dsh', section: 'models' })
    ]).finally(() => { clearTimeout(deadline); engine.canReadTimeline = canRead })
    assert.equal(probes, 1)
    assert.deepEqual(original, listing)
    assert.equal(projected.items[0].id, modelId)
    assert.equal(projected.items[1].extra.available, false)
    assert.equal(projected.meta.catalogRevision, 7)
    await api.setModel(id, original.availableModels[0].modelId)
    assert.deepEqual(applied, [[id, { model: modelId }]])
    assert.deepEqual(await api.getMachineOpencodeModelVariants(machine.id, '/tmp/项目 ?#'), variants)
    const foreign = new ApiClient(await signWebJwt(jwtSecret, 2, 'other'), { baseUrl: server.url.origin })
    await foreign.getBootstrap()
    await assert.rejects(foreign.getSessionDshModels(id), e => e.status === 403)
    assert.equal(probes, 1)
    process.env.BERRY_AGENT_DIRECTORY = '0'
    process.env.BERRY_TOOL_SEMANTICS = '0'
    assert.deepEqual(await api.getSessionDshModels(id), listing)
    assert.deepEqual(calls.slice(-2), [['agent-directory', 409], ['dsh-models', 200]])
    const disabled = await api.getBootstrap()
    assert.equal(disabled.clientCapabilities?.agentDirectory, undefined)
    assert.equal(disabled.features.toolSemantics, undefined)
    assert.equal(await api.getAgentProfile(id, 'dsh'), null)
    console.log(JSON.stringify({ calls, probes, preservedModelId: true, applied: applied.length, toolRules: catalog.size }))
} finally {
    await server?.stop(true)
    engine?.stop()
    store?.close()
    rmSync(home, { recursive: true, force: true })
}
