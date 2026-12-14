// Run after :app:assembleDebug :app:assembleDebugAndroidTest. Never replace an existing package.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
const host = { ...process.env }
const rounds = Number(host.BERRY_DEVICE_ROUNDS ?? 1)
const interval = Number(host.BERRY_DEVICE_INTERVAL_MS ?? 0)
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 3600)
assert(Number.isInteger(interval) && interval >= 0 && interval <= 60_000)
const cycleEvery = Number(host.BERRY_DEVICE_CYCLE_EVERY ?? 0)
const dwell = Number(host.BERRY_DEVICE_BACKGROUND_MS ?? 0)
const handoff = host.BERRY_DEVICE_EMULATOR_HANDOFF === '1'
assert(Number.isInteger(cycleEvery) && cycleEvery >= 0 && cycleEvery <= rounds)
assert(Number.isInteger(dwell) && dwell >= 0 && dwell <= 300_000)
const cycles = cycleEvery ? Math.floor(rounds / cycleEvery) : 0
const deadline = 150_000 + rounds * (interval + 5000) + cycles * (dwell + 70_000)
const samples = []
const report = host.BERRY_DEVICE_REPORT
if (report) writeFileSync(report, '', { flag: 'wx', mode: 0o600 })
function record(value) {
    const line = JSON.stringify(value)
    console.log(line)
    if (report) appendFileSync(report, line + '\n')
}
const root = join(import.meta.dir, '..')
const run = async (...args) => {
    const proc = Bun.spawn(args, { env: host, stdout: 'pipe', stderr: 'pipe' })
    const timer = setTimeout(() => proc.kill(), args.includes('instrument') ? deadline : 150000)
    try {
        const [exit, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
        if (exit) throw new Error(`${args[0]} ${args[0] === 'adb' ? args[3] : args[1]}: ${stderr.slice(-300)} ${stdout.slice(-300)}`)
        return stdout.trim()
    } finally { clearTimeout(timer) }
}
const serial = await run('adb', 'get-serialno')
assert.ok(serial && serial !== 'unknown')
const adb = (...args) => run('adb', '-s', serial, ...args)
const pkg = 'com.berry.bot'
const installed = []
assert.equal(await adb('get-state'), 'device')
if (handoff) {
    assert(cycles > 0 && host.ANDROID_SERIAL === serial, 'Explicit disposable emulator required')
    assert.equal(await adb('shell', 'getprop', 'ro.kernel.qemu'), '1')
    assert.match(await adb('shell', 'cmd wifi status'), /Wifi is connected to "AndroidWifi"/)
}
for (const name of [pkg, `${pkg}.test`]) {
    const existing = await adb('shell', 'pm', 'list', 'packages', '-u', name)
    if (existing.split(/\s+/).includes(`package:${name}`)) throw Error(`Existing package ${name}: stopped without replacing it`)
}
const home = mkdtempSync(join(tmpdir(), 'berry-android-device-'))
let port, server, store, engine
try {
    Object.assign(process.env, { HOME: home, BERRY_HOME: home, DB_PATH: ':memory:', CLI_API_TOKEN: randomBytes(32).toString('hex'),
        BERRY_API_ROLLOUT_PERCENT: '100', BERRY_AGENT_DIRECTORY: '1', BERRY_TOOL_SEMANTICS: '1', BERRY_TIMELINE_READ: '1',
        BERRY_COMMAND_LEDGER: '1', BERRY_SESSION_COMMANDS: '1', BERRY_TIMELINE_INDEX: '1', BERRY_TIMELINE_PATCH: '1' })
    const key = join(home, 'fixture.key'), cert = join(home, 'fixture.crt')
    await run('openssl', 'req', '-newkey', 'rsa:2048', '-x509', '-nodes', '-days', '1', '-keyout', key,
        '-out', cert, '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1')
    const hub = join(root, '../hub/src')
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
    const session = engine.getOrCreateSession('usb', { path: home, host: 'localhost', flavor: 'dsh' }, null, 'device')
    session.active = true
    const id = session.id
    engine.listDshModelsForSession = async () => ({ success: true, availableModels: [{ modelId: '["provider", "模型-α"]', name: 'A' }] })
    const jwtSecret = randomBytes(32)
    const token = await signWebJwt(jwtSecret, 1, 'device')
    const app = createWebApp({ store, getSyncEngine: () => engine, getSseManager: () => null,
        getVisibilityTracker: () => null, jwtSecret, vapidPublicKey: '', embeddedAssetMap: null })
    const restart = host.BERRY_DEVICE_PROCESS_DEATH === '1'
    const offlineRestart = host.BERRY_DEVICE_OFFLINE_RESTART === '1'
    assert(!offlineRestart || (restart && cycles > 0), 'Offline restart requires process death and an Activity cycle')
    const coldId = restart ? engine.getOrCreateSession('cold', { path: home, host: 'localhost', flavor: 'dsh' }, null, 'device').id : null
    if (coldId) engine.getSession(coldId).active = true
    const coldCalls = []
    const calls = [], latency = []
    let tails = 0, writes = 0, withdrawn = false
    const send = engine.sendMessage.bind(engine)
    engine.sendMessage = async (...args) => { writes++; return send(...args) }
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: { cert: Bun.file(cert), key: Bun.file(key) }, async fetch(req) {
        const pathname = new URL(req.url).pathname
        if (coldId && pathname.startsWith(`/api/sessions/${coldId}/`)) {
            const route = pathname.split(`/api/sessions/${coldId}/`)[1].replace(/^commands\/.+$/, 'receipt')
            if (!['commands', 'receipt', 'messages'].includes(route)) return new Response(null, {status:404})
            if (offlineRestart && route === 'receipt' && coldCalls.length === 1) {
                coldCalls.push(`${req.method} receipt 503`)
                return Response.json({ code: 'fixture_offline' }, { status: 503 })
            }
            const response = await app.fetch(req)
            coldCalls.push(`${req.method} ${route} ${response.status}`)
            return response
        }
        const sample = req.headers.get('X-Fixture-Sample')
        if (sample && req.headers.get('authorization') === `Bearer ${token}`) {
            assert.match(sample, /^\d+(,\d+){6}$/)
            const [done, elapsedMs, pssKiB, javaKiB, nativeKiB, backgroundCycles, routeChanges] = sample.split(',').map(Number)
            assert(done > (samples.at(-1)?.done ?? 0) && done <= rounds && pssKiB > 0)
            const point = { done, rounds, elapsedMs, pssKiB, javaKiB, nativeKiB, backgroundCycles, routeChanges }
            samples.push(point)
            record(point)
        }
        const path = new URL(req.url).pathname.replace(`/api/sessions/${id}/`, '').replace(/^commands\/.+$/, 'receipt')
        if (!['/health', '/api/features', 'agent-profile', 'agent-directory', 'commands', 'receipt', 'timeline/query'].includes(path)) return new Response(null, { status: 404 })
        // Stand in for the consumer after each send except the first one.
        // Once the tail rolls, that scheduled row must remain pinned outside it.
        if (path === 'timeline/query' && tails % 3 === 0 && !withdrawn && writes > 1) {
            store.messages.markMessagesInvoked(id, [`device-local-${writes - 1}`], Date.now())
        }
        const begin = performance.now()
        const res = await app.fetch(req)
        if (path === 'timeline/query') {
            tails++
            if (tails === 3 * rounds) {
                process.env.BERRY_API_ROLLOUT_PERCENT = '0'
                withdrawn = true
            }
        }
        if (path === 'receipt' && withdrawn) process.env.BERRY_API_ROLLOUT_PERCENT = '100'
        if (rounds > 1 && path === 'receipt') await Bun.sleep(10 + writes % 5 * 15)
        latency.push(performance.now() - begin)
        calls.push([req.method, path, res.status])
        return res
    } })
    const allocated = await adb('reverse', '--no-rebind', 'tcp:0', `tcp:${server.port}`)
    assert.match(allocated, /^[1-9]\d{0,4}$/)
    port = allocated
    const digests = {}
    for (const [name, apk] of [[pkg, 'debug/app-debug.apk'], [`${pkg}.test`, 'androidTest/debug/app-debug-androidTest.apk']]) {
        // Install exactly the bytes reported, even if another Gradle build starts.
        const bytes = readFileSync(join(root, 'app/build/outputs/apk', apk))
        const localApk = join(home, `${name}.apk`)
        writeFileSync(localApk, bytes, { mode: 0o600, flag: 'wx' })
        digests[name === pkg ? 'apkSha256' : 'testApkSha256'] = createHash('sha256').update(bytes).digest('hex')
        const result = await adb('install', '-t', localApk)
        assert.ok(result.includes('Success'), result)
        installed.push(name)
    }
    const instrument = async (test, extras = []) => {
        const output = await adb('shell', 'am', 'instrument', '-w', '-e', 'class', `app.berry.companion.${test}`,
            ...extras, `${pkg}.test/androidx.test.runner.AndroidJUnitRunner`)
        if (!/OK \([1-9]\d* tests?\)/.test(output)) throw Error(output.replaceAll(token, '[fixture]').slice(0, 1500))
        console.log(output.slice(-100))
    }
    const fixture = ['-e', 'fixturePort', port, '-e', 'fixtureToken', token,
        '-e', 'cycleEvery', String(cycleEvery), '-e', 'backgroundMs', String(dwell), '-e', 'handoff', handoff ? '1' : '0',
        '-e', 'rounds', String(rounds), '-e', 'intervalMs', String(interval),
        '-e', 'fixtureCert', new X509Certificate(readFileSync(cert)).raw.toString('base64url')]
    const started = performance.now()
    await instrument('UnifiedApiDeviceTest', [...fixture, '-e', 'fixtureId', id])
    const expected = ['/health', 'agent-profile', 'agent-directory', '/api/features']
    if (cycles > 0) expected.push('/health')
    for (let i = 0; i < rounds; i++) {
        expected.push('commands', 'receipt', 'commands', 'commands', 'commands', 'timeline/query', 'timeline/query')
        if (handoff && (i + 1) % cycleEvery === 0) expected.push('receipt')
        if (cycles > 0 && (i + 1) % cycleEvery === 0) expected.push('/health')
        expected.push('timeline/query')
    }
    assert.equal(samples.at(-1)?.done, rounds)
    assert.equal(samples.at(-1)?.backgroundCycles, cycles)
    assert.equal(samples.at(-1)?.routeChanges, handoff ? cycles * 2 : 0)
    expected.push('timeline/query', '/health', 'receipt', '/health')
    assert.deepEqual(calls.map(c => c[1]), expected)
    assert.equal(calls.filter(c => c[1] === 'commands' && c[2] === 409).length, rounds)
    assert.equal(calls.filter(c => c[1] === 'timeline/query' && c[2] === 409).length, 1)
    assert.equal(calls.filter(c => c[2] !== 200).length, rounds + 1)
    const rows = store.messages.getAllMessages(id)
    assert.equal(writes, rounds)
    assert.deepEqual(rows.map(r => r.localId), Array.from({ length: rounds }, (_, i) => `device-local-${i}`))
    latency.sort((a, b) => a - b)
    const memory = Object.fromEntries(['pssKiB', 'javaKiB', 'nativeKiB'].map(key => {
        const values = samples.map(s => s[key])
        return [key, { first: values[0], peak: Math.max(...values), last: values.at(-1), delta: values.at(-1) - values[0] }]
    }))
    record({ ...digests, memory, rounds, interval, lifecycleDiscoveries: cycles ? cycles + 1 : 0, elapsedMs: Math.round(performance.now() - started),
        requests: calls.length, writes, stored: rows.length, conflicts: rounds, lostAcksRecovered: rounds,
        interruptedReadsRecovered: rounds, replayed: 2 * rounds, withdrawalAndRegrant: true,
        fixtureHandlerP95Ms: Math.ceil(latency[Math.ceil(latency.length * 0.95) - 1]) })
    if (coldId) {
        const cold = [...fixture, '-e', 'fixtureId', coldId, '-e', 'offlineRestart', offlineRestart ? '1' : '0']
        const output = await adb('shell', 'am', 'instrument', '-w', '-e', 'class', 'app.berry.companion.UnifiedApiDeviceTest',
            ...cold, '-e', 'deathPhase', 'commit', `${pkg}.test/androidx.test.runner.AndroidJUnitRunner`)
        assert.match(output, /Process crashed|Process died|INSTRUMENTATION_FAILED|shortMsg=Process/i, 'missing process death evidence')
        assert.deepEqual(coldCalls, ['POST commands 200'])
        process.env.BERRY_API_ROLLOUT_PERCENT = '0'
        await instrument('UnifiedApiDeviceTest', [...cold, '-e', 'deathPhase', 'recover'])
        assert.deepEqual(coldCalls, ['POST commands 200', ...(offlineRestart ? ['GET receipt 503'] : []), 'GET receipt 200', 'GET messages 200'])
        assert.equal(writes, rounds + 1)
        assert.deepEqual(store.messages.getAllMessages(coldId).map(m => m.localId), ['death-once'])
        record({ processDeath: true, offlineRestart, coldCalls, storedAfterRestart: 1, commandsRevoked: true })
    }
    await instrument('feature.chat.ChatTranscriptTest#firstPublishedContentViewportIsAlreadyAtTheTail')
    await instrument('feature.chat.ChatTranscriptTest#coldFirstDrawShowsReadableTailBeforeMarkdownWorkersFinish')
} finally {
    await server?.stop(true)
    engine?.stop()
    store?.close()
    rmSync(home, { recursive: true, force: true })
    const cleanup = []
    if (handoff) cleanup.push(['shell', 'svc wifi enable'])
    if (port) cleanup.push(['reverse', '--remove', `tcp:${port}`])
    for (const name of installed.reverse()) cleanup.push(['uninstall', name])
    let failed = false
    for (const cmd of cleanup) {
        for (let attempt = 0; attempt < 5; attempt++) {
            try {
                if (attempt) {
                    await Bun.sleep(1500 * (2 ** attempt))
                    assert.equal(await adb('get-state'), 'device')
                    if (cmd[0] === 'reverse' && !(await adb('reverse', '--list')).split(/\s+/).includes(cmd[2])) break
                    if (cmd[0] === 'uninstall' && !(await adb('shell', 'pm', 'list', 'packages', cmd[1])).split(/\s+/).includes(`package:${cmd[1]}`)) break
                }
                await adb(...cmd)
                break
            } catch (e) {
                if (attempt === 4) { console.error(e.message); failed = true }
            }
        }
    }
    if (failed) throw Error('Device cleanup failed; check adb reverse --list and temporary packages')
}
record({ status: 'passed', cleanup: true })
