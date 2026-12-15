// From repo root after :app:assembleDebug :app:assembleDebugAndroidTest:
// ANDROID_SERIAL=emulator-PORT bun <this file>  (fresh disposable emulator only)
import assert from 'node:assert/strict'
import { randomBytes, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

assert.ok(!process.env.ADB_SERVER_SOCKET && !process.env.ANDROID_ADB_SERVER_ADDRESS, 'local emulator only')
const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ANDROID_SERIAL', 'LANG']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]))
assert.match(env.ANDROID_SERIAL ?? '', /^emulator-\d+$/)
async function run(...cmd) {
    const child = Bun.spawn(cmd, { env, stdout: 'pipe', stderr: 'pipe' })
    const timer = setTimeout(() => child.kill(), 120_000)
    try {
        const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
        assert.equal(exit, 0, err)
        return out.trim()
    } finally { clearTimeout(timer) }
}
const adb = (...args) => run('adb', '-s', env.ANDROID_SERIAL, ...args)
assert.equal(await adb('shell', 'getprop', 'ro.kernel.qemu'), '1')
assert.equal(await adb('shell', 'getprop', 'sys.boot_completed'), '1')
const pkg = 'com.berry.bot'
assert.equal(await adb('shell', 'pm', 'list', 'packages', '-u', pkg), '', 'use a fresh emulator')
const installed = []
const home = mkdtempSync(resolve(tmpdir(), 'berry-device-'))
let server, store, engine
try {
    for (const [name, apk] of [[pkg, 'debug/app-debug.apk'], [`${pkg}.test`, 'androidTest/debug/app-debug-androidTest.apk']]) {
        assert.match(await adb('install', '-t', resolve('android/app/build/outputs/apk', apk)), /Success/)
        installed.push(name)
    }
    const key = `${home}/key`, cert = `${home}/cert`
    await run('openssl', 'req', '-newkey', 'rsa:2048', '-x509', '-nodes', '-days', '1', '-keyout', key,
        '-out', cert, '-subj', '/CN=10.0.2.2', '-addext', 'subjectAltName=IP:10.0.2.2')
    Object.assign(process.env, { HOME: home, BERRY_HOME: home, DB_PATH: ':memory:', CLI_API_TOKEN: randomBytes(32).toString('hex'),
        BERRY_API_ROLLOUT_PERCENT: '100', BERRY_COMMAND_LEDGER: '1', BERRY_SESSION_COMMANDS: '1' })
    const hub = resolve('hub/src')
    const { createConfiguration } = await import(`${hub}/configuration.ts`)
    await createConfiguration()
    const { Store } = await import(`${hub}/store/index.ts`)
    const { SyncEngine } = await import(`${hub}/sync/syncEngine.ts`)
    const { RpcRegistry } = await import(`${hub}/socket/rpcRegistry.ts`)
    const { createWebApp } = await import(`${hub}/web/server.ts`)
    const { signWebJwt } = await import(`${hub}/web/authTokens.ts`)
    store = new Store(':memory:')
    const deliveries = []
    const rooms = new Map()
    const io = { of(namespace) {
        assert.equal(namespace, '/cli')
        return { adapter: { rooms }, to(room) {
            return { emit(event, update) {
                if (event === 'update' && update.body.t === 'new-message') {
                    deliveries.push([room, update.body.message.id])
                }
            } }
        } }
    } }
    engine = new SyncEngine(store, io, new RpcRegistry(), { broadcast() {} })
    engine.stop()
    engine.getOrCreateMachine('headless', { host: 'test', platform: 'linux', happyCliVersion: '1', capabilities: ['agent-availability', 'reserved-spawn-v1'] }, null, 'device')
    engine.handleMachineAlive({ machineId: 'headless', time: Date.now() })
    const modelId = '["fixture","model"]'
    engine.listDshModelsForMachine = async () => ({ success: true, availableModels: [{ modelId, name: 'Fixture' }] })
    let launches = 0, writes = 0, id
    // Only the device RPC is simulated. Core reserves the session and owns both receipts.
    engine.rpcGateway.spawnSession = async (...args) => {
        launches++
        assert.deepEqual(args.slice(0, 4), ['headless', '/work', 'dsh', modelId])
        id = args[17] ?? args[12]
        assert.ok(id)
        const session = engine.adoptPreallocatedSession(id, 'fixture-agent', {
            machineId: args[0], host: 'test', path: args[1], flavor: args[2]
        }, null, 'device', modelId)
        assert.equal(session.id, id)
        return { type: 'success', sessionId: id }
    }
    const send = engine.sendMessage.bind(engine)
    engine.sendMessage = (...args) => { writes++; return send(...args) }
    const jwtSecret = randomBytes(32)
    const token = await signWebJwt(jwtSecret, 1, 'device')
    const app = createWebApp({ store, getSyncEngine: () => engine, getSseManager: () => null,
        getVisibilityTracker: () => null, jwtSecret, vapidPublicKey: '', embeddedAssetMap: null })
    const calls = []
    let receipts = 0
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: { cert: Bun.file(cert), key: Bun.file(key) }, async fetch(req) {
        const path = new URL(req.url).pathname
        if (path.endsWith('/spawn')) req.headers.delete('accept-encoding')
        const res = path.includes('/commands/') && ++receipts === 1
            ? Response.json({ code: 'fixture_offline' }, { status: 503 }) : await app.fetch(req)
        if (path.endsWith('/spawn')) console.log('spawn result', await res.clone().json())
        calls.push(`${req.method} ${path} ${res.status}`)
        console.log(calls.at(-1))
        return res
    } })
    const port = String(server.port)
    assert.match(port, /^\d+$/)
    async function phase(name) {
        const output = await adb('shell', 'am', 'instrument', '-w', '-e', 'class', 'app.berry.companion.UnifiedApiDeviceTest#coldStartAcrossClients',
            '-e', 'fixturePort', port, '-e', 'fixtureToken', token, '-e', 'continuityPhase', name, '-e', 'targetSession', id ?? 'none',
            '-e', 'fixtureCert', new X509Certificate(readFileSync(cert)).raw.toString('base64url'),
            `${pkg}.test/androidx.test.runner.AndroidJUnitRunner`)
        assert.match(output.replaceAll(token, '[fixture]').slice(0, 1200), name === 'verify' ? /OK \(1 test\)/ : /Process crashed|Process died|shortMsg=Process/i)
        console.log(name, name === 'verify' ? 'verified' : 'process interrupted')
    }
    await phase('create')
    assert.equal(launches, 1)
    assert.equal(calls.at(-1), 'POST /api/machines/headless/spawn 200')
    rooms.set(`session:${id}`, new Set(['fixture-agent']))
    engine.getSession(id).active = true
    await phase('send')
    assert.equal(calls.at(-1), `POST /api/sessions/${id}/commands 200`)
    assert.equal(writes, 1)
    // Independent Web API client reads the original session, then follows up there.
    const peer = async body => {
        const response = await app.request(`/api/sessions/${id}/messages`, {
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            ...(body ? { method: 'POST', body: JSON.stringify(body) } : {})
        })
        assert.equal(response.status, 200)
        return response.json()
    }
    const first = (await peer()).messages
    assert.equal(first.length, 1)
    assert.equal(first[0].content.content.text, 'Android 首发 🍓')
    await peer({ text: 'Web 追问', localId: 'peer-followup' })
    await phase('verify')
    assert.equal(launches, 1)
    assert.equal(writes, 2)
    assert.equal(receipts, 2)
    assert.equal(calls.filter(c => c.startsWith('POST ')).length, 2)
    assert.deepEqual(store.messages.getAllMessages(id).map(m => m.localId), [first[0].localId, 'peer-followup'])
    assert.deepEqual(deliveries, store.messages.getAllMessages(id).map(m => [`session:${id}`, m.id]))
    console.log('PASS', { simulatedLaunches: launches, coreWrites: writes, simulatedDeliveries: deliveries.length, lostAcks: 2, processDeaths: 2, verifiedMessages: 2 })
} finally {
    server?.stop(true)
    store?.close?.()
    rmSync(home, { recursive: true, force: true })
    for (const name of installed.reverse()) assert.match(await adb('uninstall', name), /Success/)
}
