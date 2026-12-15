// Offline: node --test deploy/scripts/ota-*.test.mjs
// Repeatable performance comparison for the verified OTA mirror.
//
// Wall-clock timings are noisy on shared machines, so every comparison also asserts
// exact I/O counters (network fetches/bytes, locally re-hashed bytes, receipt fast
// paths, resumed transfers). Those counters are deterministic and repeat the same
// result on every run; timings are asserted only with wide margins and printed as
// a human-readable [perf] line for quick eyeballing.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { mirror } from './ota-mirror.mjs'

const signer = fileURLToPath(new URL('ota-sign.mjs', import.meta.url))
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const secret = privateKey.export({ format: 'pem', type: 'pkcs8' })
const publicPem = publicKey.export({ format: 'pem', type: 'spki' })
const platforms = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64-baseline', 'windows-x64']
const api = 'https://api.github.com/repos/miuiadmin/berry-bot/releases/latest'
const archiveBytes = 4 * 1024 * 1024 // five of these make full re-hashing dominate a pass
const originalFetch = globalThis.fetch

// Deterministic fixture bytes: identical on every run, so comparisons repeat exactly.
function pseudoRandom(total, seed = 0x9e3779b9) {
    const buffer = Buffer.alloc(total)
    let state = seed >>> 0
    for (let index = 0; index < total; index++) {
        state ^= state << 13; state >>>= 0
        state ^= state >>> 17
        state ^= state << 5; state >>>= 0
        buffer[index] = state
    }
    return buffer
}

function fixture(t, { version = '0.2.4', size = archiveBytes } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'berry-perf-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const pem = join(dir, 'public.pem')
    const root = join(dir, 'static')
    const stage = join(dir, 'stage')
    mkdirSync(stage)
    writeFileSync(pem, publicPem)
    const files = new Map()
    for (const platform of platforms) {
        let seed = 0x811c9dc5
        for (const character of platform) seed = ((seed ^ character.charCodeAt(0)) * 0x01000193) >>> 0
        const name = `berry-bot-${platform}-${version}.tar.gz`
        const data = pseudoRandom(size, seed)
        files.set(name, data)
        writeFileSync(join(stage, name), data)
    }
    const result = spawnSync(process.execPath, [signer, version, stage, pem], {
        env: { BERRY_OTA_SIGNING_KEY: secret }, encoding: 'utf8'
    })
    assert.equal(result.status, 0, result.stderr)
    files.set('ota.json', readFileSync(join(stage, 'ota.json'), 'utf8'))
    return { files, pem, root, version, release: { tag_name: `v${version}`, draft: false, prerelease: false } }
}

function mockGithub(t, f, { latencyMs = 0, track = false } = {}) {
    t.after(() => { globalThis.fetch = originalFetch })
    const state = { calls: [], archiveCalls: [], fetchCounts: new Map(), maxInFlight: 0 }
    let inFlight = 0
    globalThis.fetch = async (url, options) => {
        assert.equal(options.redirect, 'manual')
        const target = String(url)
        state.calls.push(target)
        if (target === api) return Response.json(f.release)
        const base = `https://github.com/miuiadmin/berry-bot/releases/download/v${f.version}/`
        assert.ok(target.startsWith(base), target)
        const name = target.slice(base.length)
        const data = f.files.get(name)
        const archive = name.endsWith('.tar.gz')
        if (archive) {
            state.fetchCounts.set(name, (state.fetchCounts.get(name) ?? 0) + 1)
            if (track) {
                state.archiveCalls.push(name)
                inFlight++
                state.maxInFlight = Math.max(state.maxInFlight, inFlight)
            }
        }
        try {
            if (archive && latencyMs) await delay(latencyMs)
            return data instanceof Response ? data : new Response(data, { status: data ? 200 : 404 })
        } finally {
            if (archive && track) inFlight--
        }
    }
    return state
}

function report(label, ...runs) {
    const columns = runs.map(metrics =>
        `${metrics.durationMs}ms net=${(metrics.networkBytes / 1048576).toFixed(2)}MiB ` +
        `hashed=${(metrics.verifyBytes / 1048576).toFixed(2)}MiB staged=${(metrics.stageBytes / 1048576).toFixed(2)}MiB ` +
        `stats=${metrics.statFastPaths} fetches=${metrics.networkFetches}`)
    console.log(`[perf] ${label}: ${columns.join('  ->  ')}`)
}

test('receipt fast path: steady-state passes stop re-reading immutable archives', async t => {
    const f = fixture(t)
    mockGithub(t, f, { latencyMs: 150 })
    const cold = {}
    assert.equal(await mirror(f.pem, f.root, { metrics: cold }), f.version)
    const warm = {}
    assert.equal(await mirror(f.pem, f.root, { metrics: warm }), f.version)
    const warmAgain = {}
    assert.equal(await mirror(f.pem, f.root, { metrics: warmAgain }), f.version)
    // Exact, repeatable evidence: the warm pass only refetches metadata and never
    // re-reads a single archive byte from disk.
    assert.equal(cold.networkFetches, 7)
    assert.equal(warm.networkFetches, 2)
    assert.ok(cold.networkBytes > 5 * archiveBytes)
    assert.ok(warm.networkBytes < 64 * 1024)
    assert.equal(warm.verifyBytes, 0)
    assert.equal(warm.stageBytes, 0)
    assert.equal(warm.statFastPaths, 5)
    assert.deepEqual([warmAgain.verifyBytes, warmAgain.stageBytes, warmAgain.statFastPaths], [0, 0, 5])
    // Wall-clock: five 150ms transfers plus 40MiB of hashing vs a metadata-only pass.
    assert.ok(warm.durationMs < cold.durationMs / 2, `warm ${warm.durationMs}ms vs cold ${cold.durationMs}ms`)
    for (const [name, data] of f.files) {
        if (name === 'ota.json') continue
        assert.deepEqual(readFileSync(join(f.root, f.version, name)), data)
    }
    assert.equal(readFileSync(join(f.root, 'latest', 'ota.json'), 'utf8'), f.files.get('ota.json'))
    report('cold first pass -> steady state', cold, warm)
})

test('bounded parallel transfers fetch darwin-arm64 and linux-x64-baseline first', async t => {
    const latencyMs = 250
    const run = async concurrency => {
        const f = fixture(t, { size: 64 * 1024 })
        const mock = mockGithub(t, f, { latencyMs, track: true })
        const metrics = {}
        assert.equal(await mirror(f.pem, f.root, { concurrency, metrics }), f.version)
        return { f, metrics, mock }
    }
    const serial = await run(1)
    const parallel = await run(3)
    const priorityNames = [`berry-bot-darwin-arm64-0.2.4.tar.gz`, `berry-bot-linux-x64-baseline-0.2.4.tar.gz`]
    for (const { mock: { archiveCalls } } of [serial, parallel]) {
        assert.equal(archiveCalls[0], priorityNames[0])
        assert.equal(archiveCalls[1], priorityNames[1])
    }
    assert.equal(serial.mock.maxInFlight, 1)
    assert.ok(parallel.mock.maxInFlight >= 2 && parallel.mock.maxInFlight <= 3,
        `max in flight ${parallel.mock.maxInFlight}`)
    // The same bytes cross the wire either way; only the schedule changes.
    assert.equal(parallel.metrics.networkBytes, serial.metrics.networkBytes)
    assert.equal(parallel.metrics.stageBytes, serial.metrics.stageBytes)
    assert.ok(parallel.metrics.durationMs < serial.metrics.durationMs * 0.7,
        `parallel ${parallel.metrics.durationMs}ms vs serial ${serial.metrics.durationMs}ms`)
    assert.deepEqual(readFileSync(join(parallel.f.root, '0.2.4', priorityNames[0])),
        serial.f.files.get(priorityNames[0]))
    report('concurrency 1 -> 3 (5x250ms sources)', serial.metrics, parallel.metrics)
})

test('slow sources hit the stall timeout, abort and resume from the checkpoint', async t => {
    const f = fixture(t, { size: 256 * 1024 })
    mockGithub(t, f)
    const github = globalThis.fetch
    const name = `berry-bot-darwin-arm64-${f.version}.tar.gz`
    const data = f.files.get(name)
    const offsets = []
    let stallAborts = 0
    let served = 0
    const stallMs = 120
    globalThis.fetch = async (url, options) => {
        if (!String(url).endsWith(name)) return github(url, options)
        offsets.push(options.headers.Range)
        if (offsets.length > 1) {
            const start = Number(/bytes=(\d+)-/.exec(options.headers.Range)[1])
            served += data.length - start
            return new Response(data.subarray(start), {
                status: 206, headers: { 'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}` }
            })
        }
        const head = data.subarray(0, 64 * 1024)
        served += head.length
        return new Response(new ReadableStream({
            start(controller) {
                controller.enqueue(head)
                // A real server connection is torn down when the client aborts.
                options.signal.addEventListener('abort', () => {
                    stallAborts++
                    controller.error(options.signal.reason)
                }, { once: true })
            }
        }))
    }
    const metrics = {}
    assert.equal(await mirror(f.pem, f.root, { stallMs, retryBaseMs: 25, metrics }), f.version)
    assert.deepEqual(offsets, [undefined, `bytes=${64 * 1024}-`])
    assert.equal(stallAborts, 1)
    assert.equal(metrics.resumedTransfers, 1)
    assert.equal(served, data.length) // the already-downloaded prefix never crossed the wire again
    assert.ok(metrics.durationMs >= stallMs)
    assert.ok(metrics.durationMs < 10_000) // the watchdog cut the hung source short
    assert.deepEqual(readFileSync(join(f.root, f.version, name)), data)
    report('stalled source + range resume', metrics)
})

test('a failing archive never discards its siblings; the retry refetches only the gap', async t => {
    const size = 512 * 1024
    const f = fixture(t, { size })
    const bad = `berry-bot-windows-x64-${f.version}.tar.gz`
    const good = f.files.get(bad)
    const garbage = pseudoRandom(size, 0xdeadbeef)
    const { fetchCounts } = mockGithub(t, f, { latencyMs: 80 })
    const github = globalThis.fetch
    let badFetches = 0
    let broken = true
    globalThis.fetch = async (url, options) => {
        if (String(url).endsWith(bad)) {
            badFetches++
            // Slower than every healthy sibling so the cache state is deterministic.
            if (broken) {
                await delay(500)
                return new Response(garbage)
            }
        }
        return github(url, options)
    }
    await assert.rejects(mirror(f.pem, f.root), /digest/)
    assert.ok(!existsSync(join(f.root, f.version)))
    assert.ok(!existsSync(join(f.root, 'latest', 'ota.json')))
    const siblings = [...f.files.keys()].filter(name => name !== 'ota.json' && name !== bad)
    assert.deepEqual(readdirSync(join(f.root, '.incoming-' + f.version)).sort(), [...siblings].sort())
    for (const name of siblings) {
        assert.deepEqual(readFileSync(join(f.root, '.incoming-' + f.version, name)), f.files.get(name))
    }
    broken = false
    const metrics = {}
    assert.equal(await mirror(f.pem, f.root, { metrics }), f.version)
    // The four verified siblings were neither refetched nor re-hashed.
    assert.equal(metrics.statFastPaths, 4)
    assert.equal(badFetches, 2)
    assert.equal(metrics.verifyBytes, size)
    for (const name of siblings) assert.equal(fetchCounts.get(name), 1)
    assert.deepEqual(readFileSync(join(f.root, f.version, bad)), good)
    report('partial failure -> independent-cache retry', metrics)
})

test('a missing, corrupt or mismatched receipt falls back to full verification', async t => {
    const f = fixture(t, { size: 256 * 1024 })
    mockGithub(t, f)
    await mirror(f.pem, f.root)
    const receipt = join(f.root, '.ota-verified.json')
    const warm = {}
    await mirror(f.pem, f.root, { metrics: warm })
    assert.equal(warm.verifyBytes, 0)
    writeFileSync(receipt, 'not json')
    const garbage = {}
    assert.equal(await mirror(f.pem, f.root, { metrics: garbage }), f.version)
    assert.equal(garbage.statFastPaths, 0)
    assert.equal(garbage.verifyFiles, 5)
    writeFileSync(receipt, JSON.stringify({ payload: '0'.repeat(64), files: {} }))
    const mismatched = {}
    assert.equal(await mirror(f.pem, f.root, { metrics: mismatched }), f.version)
    assert.equal(mismatched.statFastPaths, 0)
    assert.equal(mismatched.verifyFiles, 5)
    const parsed = JSON.parse(readFileSync(receipt, 'utf8'))
    const key = Object.keys(parsed.files)[0]
    parsed.files[key].mtimeNs = (BigInt(parsed.files[key].mtimeNs) + 1n).toString()
    writeFileSync(receipt, JSON.stringify(parsed))
    const tampered = {}
    assert.equal(await mirror(f.pem, f.root, { metrics: tampered }), f.version)
    assert.equal(tampered.statFastPaths, 4)
    assert.equal(tampered.verifyFiles, 1)
    assert.equal(readFileSync(join(f.root, 'latest', 'ota.json'), 'utf8'), f.files.get('ota.json'))
    report('receipt fallback (garbage -> mismatch -> tampered)', warm, garbage, mismatched, tampered)
})

test('a permanently stalled source fails the pass closed instead of hanging it', async t => {
    const f = fixture(t, { size: 128 * 1024 })
    mockGithub(t, f)
    const github = globalThis.fetch
    const name = `berry-bot-darwin-arm64-${f.version}.tar.gz`
    const data = f.files.get(name)
    const attempts = []
    globalThis.fetch = async (url, options) => {
        if (!String(url).endsWith(name)) return github(url, options)
        attempts.push(options.headers.Range)
        const start = options.headers.Range ? Number(/bytes=(\d+)-/.exec(options.headers.Range)[1]) : 0
        // A range-honoring source that only ever drips 1KiB before going silent.
        return new Response(new ReadableStream({
            start(controller) {
                controller.enqueue(data.subarray(start, start + 1024))
                options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true })
            }
        }), start ? { status: 206, headers: { 'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}` } } : {})
    }
    const startedAt = Date.now()
    await assert.rejects(mirror(f.pem, f.root, { stallMs: 60, retryBaseMs: 5 }), /Stalled/)
    // One initial attempt plus five retries, each resuming from the checkpoint, then fail closed.
    assert.equal(attempts.length, 6)
    assert.deepEqual(attempts, [undefined, 'bytes=1024-', 'bytes=2048-', 'bytes=3072-', 'bytes=4096-', 'bytes=5120-'])
    assert.ok(Date.now() - startedAt < 10_000)
    assert.ok(!existsSync(join(f.root, f.version)))
    assert.ok(!existsSync(join(f.root, 'latest', 'ota.json')))
    // The healthy siblings stay cached for the next pass; the stalled one keeps its checkpoint.
    const siblings = [...f.files.keys()].filter(n => n !== 'ota.json' && n !== name).sort()
    const leftover = readdirSync(join(f.root, '.incoming-' + f.version))
    assert.deepEqual(leftover.filter(n => !n.startsWith('.')).sort(), siblings)
    assert.ok(leftover.find(n => n.startsWith(`.${name}.`) && n.endsWith('.part')))
})

test('fast-path passes still detect corrupted immutable files before publication', async t => {
    const f = fixture(t, { size: 128 * 1024 })
    mockGithub(t, f)
    await mirror(f.pem, f.root)
    const file = join(f.root, f.version, `berry-bot-linux-x64-baseline-${f.version}.tar.gz`)
    const original = readFileSync(file)
    const latest = join(f.root, 'latest', 'ota.json')
    const published = f.files.get('ota.json')
    for (const corruption of [
        original.subarray(0, 1000),                              // truncated
        Buffer.concat([original, Buffer.alloc(1)]),              // extended
        Buffer.concat([Buffer.alloc(64), original.subarray(64)]) // same-size rewrite
    ]) {
        writeFileSync(file, corruption)
        await assert.rejects(mirror(f.pem, f.root), /Invalid archive/)
        assert.equal(readFileSync(latest, 'utf8'), published) // the previous good pointer stays live
    }
    // Restoring the signed bytes re-verifies that one file and re-arms the fast path.
    writeFileSync(file, original)
    const healed = {}
    assert.equal(await mirror(f.pem, f.root, { metrics: healed }), f.version)
    assert.equal(healed.verifyFiles, 1)
    assert.equal(healed.statFastPaths, 4)
    const warm = {}
    await mirror(f.pem, f.root, { metrics: warm })
    assert.equal(warm.verifyBytes, 0)
    assert.equal(warm.statFastPaths, 5)
    assert.deepEqual(readFileSync(file), original)
    report('corruption detected -> healed -> warm', healed, warm)
})

test('a completed transport archive overtakes a hung full download and is verified before promotion', async t => {
    const f = fixture(t, { size: 2048 })
    mockGithub(t, f)
    const get = globalThis.fetch
    let cancelled = false
    globalThis.fetch = async (url, options) => {
        if (!String(url).includes('darwin-arm64-')) return get(url, options)
        const name = String(url).split('/').pop()
        writeFileSync(join(f.root, '.incoming-' + f.version, name), f.files.get(name))
        return new Promise((_, reject) => options.signal.addEventListener('abort', () => {
            cancelled = true
            reject(options.signal.reason)
        }, {once:true}))
    }
    await mirror(f.pem, f.root)
    assert.equal(cancelled,true)
    assert.equal(readFileSync(join(f.root,'latest','ota.json'),'utf8'),f.files.get('ota.json'))
})
