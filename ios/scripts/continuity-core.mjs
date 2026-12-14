import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '..', '..')
const hub = resolve(root, 'hub/src')
const { createConfiguration } = await import(`${hub}/configuration.ts`)
const { Store } = await import(`${hub}/store/index.ts`)
const { SyncEngine } = await import(`${hub}/sync/syncEngine.ts`)
const { RpcRegistry } = await import(`${hub}/socket/rpcRegistry.ts`)
const { createWebApp } = await import(`${hub}/web/server.ts`)
const { signWebJwt } = await import(`${hub}/web/authTokens.ts`)

await createConfiguration()
const store = new Store(':memory:')
const rooms = new Map()
const io = {
    of(namespace) {
        if (namespace !== '/cli') throw new Error(`unexpected namespace ${namespace}`)
        return {
            adapter: { rooms },
            to(room) {
                return { emit() {} }
            },
        }
    },
}
const engine = new SyncEngine(store, io, new RpcRegistry(), { broadcast() {} })
engine.stop()
engine.getOrCreateMachine('headless', {
    host: 'test', platform: 'linux', happyCliVersion: '1', capabilities: ['agent-availability', 'reserved-spawn-v1'],
}, null, 'device')
engine.handleMachineAlive({ machineId: 'headless', time: Date.now() })
const modelId = '["fixture","model"]'
engine.listDshModelsForMachine = async () => ({
    success: true,
    availableModels: [{ modelId, name: 'Fixture' }],
})
let launches = 0
let writes = 0
let sessionId
engine.rpcGateway.spawnSession = async (...args) => {
    launches++
    if (args[0] !== 'headless' || args[1] !== '/work' || args[2] !== 'dsh' || args[3] !== modelId) {
        throw new Error(`unexpected spawn args: ${JSON.stringify(args.slice(0, 4))}`)
    }
    const requestId = args[17] ?? args[12]
    if (!requestId) throw new Error('spawn requestId missing')
    sessionId = requestId
    const session = engine.adoptPreallocatedSession(requestId, 'fixture-agent', {
        machineId: args[0], host: 'test', path: args[1], flavor: args[2],
    }, null, 'device', modelId)
    session.active = true
    rooms.set(`session:${requestId}`, new Set(['fixture-agent']))
    return { type: 'success', sessionId: session.id }
}
const sendMessage = engine.sendMessage.bind(engine)
engine.sendMessage = (...args) => { writes++; return sendMessage(...args) }
const jwtSecret = randomBytes(32)
const token = await signWebJwt(jwtSecret, 1, 'device')
const app = createWebApp({
    store,
    getSyncEngine: () => engine,
    getSseManager: () => null,
    getVisibilityTracker: () => null,
    jwtSecret,
    vapidPublicKey: '',
    embeddedAssetMap: null,
})
let spawnReplies = 0
let messageReplies = 0
let queries = 0
let committed = 0
const server = Bun.serve({
    hostname: '127.0.0.1',
    port: Number(process.env.BERRY_CORE_PORT ?? 0),
    async fetch(request) {
        const path = new URL(request.url).pathname
        const response = await app.fetch(request)
        if (response.ok && request.method === 'GET' && path.startsWith('/api/machines/headless/spawn/')) queries++
        if (request.method === 'POST' && path === '/api/machines/headless/spawn') {
            spawnReplies++
            if (response.ok && spawnReplies === 1) return Response.json({ error: 'fixture lost spawn reply' }, { status: 504 })
        }
        if (request.method === 'POST' && path.endsWith('/messages')) {
            messageReplies++
            if (response.ok) committed++
            if (response.ok && messageReplies === 1) return Response.json({ error: 'fixture lost first-send reply' }, { status: 504 })
        }
        return response
    },
})
console.log(JSON.stringify({ port: server.port, token, sessionId: sessionId ?? null }))
process.on('SIGTERM', () => {
    server.stop(true)
    store.close()
    console.log(JSON.stringify({ launches, writes, spawnReplies, messageReplies, queries, committed }))
    process.exit(launches === 1 && spawnReplies === 1 && writes === 2 && messageReplies === 2 && queries === 1 && committed === 2 ? 0 : 1)
})
await new Promise(() => {})
