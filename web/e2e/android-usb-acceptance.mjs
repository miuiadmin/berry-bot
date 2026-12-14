// Opt-in hardware smoke test. Uses only a temporary USB reverse and toybox nc.
// No APK installation, real credentials, device files or persistent settings.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hostEnv = { ...process.env }
const adb = async (args, input = '') => {
    const proc = Bun.spawn(['adb', ...args], { env: hostEnv, stdin: input ? 'pipe' : 'ignore', stdout: 'pipe', stderr: 'pipe' })
    if (input) {
        proc.stdin.write(input)
        await proc.stdin.flush()
    }
    const timer = setTimeout(() => proc.kill(), 15000)
    try {
        const read = async () => {
            if (!input) return new Response(proc.stdout).text()
            // Close stdin only after receiving the complete response. Closing it at
            // request dispatch can drop the USB tunnel before the response arrives.
            const chunks = []
            let bytes = 0, end = null
            for await (const chunk of proc.stdout) {
                chunks.push(chunk)
                bytes += chunk.byteLength
                if (end === null) {
                    const head = Buffer.concat(chunks).toString('latin1')
                    const split = head.indexOf('\r\n\r\n')
                    if (split >= 0) {
                        const length = head.slice(0, split).match(/\r\ncontent-length: *([0-9]+)/i)
                        if (length) end = split + 4 + Number(length[1])
                    }
                }
                if (end !== null && bytes >= end) { proc.stdin.end(); end = Infinity }
            }
            return Buffer.concat(chunks).toString('utf8')
        }
        const [status, stdout, stderr] = await Promise.all([proc.exited, read(), new Response(proc.stderr).text()])
        if (status !== 0) throw new Error(`adb ${args[0]} failed: ${stderr.slice(0, 160)}`)
        return stdout.trim()
    } finally { clearTimeout(timer) }
}
assert.equal(await adb(['get-state']), 'device')
const sdk = Number(await adb(['shell', 'getprop ro.build.version.sdk']))
const home = mkdtempSync(join(tmpdir(), 'berry-usb-'))
let port, server, store, engine
try {
    Object.assign(process.env, {
        HOME: home, BERRY_HOME: home, DB_PATH: ':memory:', CLI_API_TOKEN: randomBytes(32).toString('hex'),
        BERRY_API_ROLLOUT_PERCENT: '100', BERRY_API_OBSERVE: '1', BERRY_TIMELINE_READ: '1',
        BERRY_SESSION_COMMANDS: '1', BERRY_COMMAND_LEDGER: '1', BERRY_TIMELINE_INDEX: '1', BERRY_TIMELINE_PATCH: '1'
    })
    const hub = join(import.meta.dir, '../../hub/src')
    const { createConfiguration } = await import(`${hub}/configuration.ts`)
    await createConfiguration()
    const { Store } = await import(`${hub}/store/index.ts`)
    const { SyncEngine } = await import(`${hub}/sync/syncEngine.ts`)
    const { RpcRegistry } = await import(`${hub}/socket/rpcRegistry.ts`)
    const { createWebApp } = await import(`${hub}/web/server.ts`)
    const { signWebJwt } = await import(`${hub}/web/authTokens.ts`)
    store = new Store(':memory:')
    engine = new SyncEngine(store, {}, new RpcRegistry(), { broadcast() {} })
    engine.stop()
    const session = engine.getOrCreateSession('fixture', { path: home, host: 'test', flavor: 'claude' }, null, 'usb')
    session.active = true
    const jwtSecret = randomBytes(32)
    const token = await signWebJwt(jwtSecret, 1, 'usb')
    const app = createWebApp({ store, getSyncEngine: () => engine, getSseManager: () => null,
        getVisibilityTracker: () => null, jwtSecret, vapidPublicKey: '', embeddedAssetMap: null })
    const base = `/api/sessions/${session.id}`
    const key = randomBytes(16).toString('hex')
    const paths = new Set(['/health', `${base}/commands`, `${base}/commands/${key}`, `${base}/timeline/query`])
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
        if (!paths.has(new URL(req.url).pathname)) return new Response(null, { status: 404 })
        const result = await app.fetch(req)
        return new Response(await result.arrayBuffer(), { status: result.status, headers: { 'Content-Type': 'application/json', Connection: 'close' } })
    } })
    const allocated = await adb(['reverse', '--no-rebind', 'tcp:0', `tcp:${server.port}`])
    assert.match(allocated, /^[1-9][0-9]{0,4}$/)
    port = allocated
    const times = []
    async function device(path, data, expected = 200) {
        const payload = data ? JSON.stringify(data) : ''
        const raw = [`${data ? 'POST' : 'GET'} ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Connection: close',
            `Authorization: Bearer ${token}`, 'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(payload)}`, '', payload].join('\r\n')
        const start = performance.now()
        const answer = await adb(['shell', '-T', 'nc', '-w', '4', '-W', '5', '127.0.0.1', port], raw)
        times.push(Math.round(performance.now() - start))
        assert.equal(Number(answer.split(' ')[1]), expected, 'unexpected device HTTP status')
        return JSON.parse(answer.slice(answer.indexOf('\r\n\r\n') + 4))
    }
    assert.equal((await device('/health')).capabilities.sessionCommands, 1)
    const cmd = { contract: 1, kind: 'send', commandId: key, payload: { localId: key, text: 'USB 🍓', scheduledAt: Date.now() + 3600000 } }
    const original = await device(`${base}/commands`, cmd)
    assert.equal(original.state, 'completed')
    assert.deepEqual(await device(`${base}/commands/${key}`), original)
    assert.deepEqual(await device(`${base}/commands`, cmd), original)
    assert.equal((await device(`${base}/commands`, { ...cmd, payload: { text: 'different' } }, 409)).code, 'command_conflict')
    const query = { contract: 1, intent: { kind: 'tail', limit: 200 }, projection: 'messages.v1' }
    const first = await device(`${base}/timeline/query`, query)
    assert.equal(first.messages.length, 1)
    assert.equal(first.messages[0].content.content.text, cmd.payload.text)
    const hit = await device(`${base}/timeline/query`, { ...query, base: first.next })
    assert.equal(hit.result, 'unchanged')
    assert.equal(hit.messages.length, 0)
    assert.equal(store.messages.getAllMessages(session.id).length, 1)
    console.log(JSON.stringify({ sdk, transport: 'adb reverse + toybox nc', requests: times.length, adbCommandMs: times,
        storedRows: 1, replay: true, conflict: 409, unchangedRows: 0 }))
} finally {
    try { if (port) await adb(['reverse', '--remove', `tcp:${port}`]) }
    finally {
        await server?.stop(true)
        engine?.stop()
        store?.close()
        rmSync(home, { recursive: true, force: true })
    }
}
