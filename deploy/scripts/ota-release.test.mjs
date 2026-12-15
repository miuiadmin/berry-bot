// Offline: node --test deploy/scripts/ota-*.test.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { mirror } from './ota-mirror.mjs'

const signer = fileURLToPath(new URL('ota-sign.mjs', import.meta.url))
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const secret = privateKey.export({ format: 'pem', type: 'pkcs8' })
const publicPem = publicKey.export({ format: 'pem', type: 'spki' })
const platforms = ['linux-arm64', 'linux-x64-baseline', 'windows-x64', 'darwin-x64', 'darwin-arm64']
const api = 'https://api.github.com/repos/miuiadmin/berry-bot/releases/latest'

function fixture(t, version = '0.2.2') {
    const dir = mkdtempSync(join(tmpdir(), 'berry-ota-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const pem = join(dir, 'public.pem')
    const root = join(dir, 'static')
    const stage = join(dir, 'stage')
    mkdirSync(stage)
    writeFileSync(pem, publicPem)
    const names = platforms.map(p => `berry-bot-${p}-${version}.tar.gz`)
    const files = new Map([...names, `berry-bot-web-${version}.tar.gz`, 'berry.apk', 'checksums.sha256']
        .map(name => [name, Buffer.from(`binary\x00${name}`)]))
    for (const [name, data] of files) writeFileSync(join(stage, name), data)
    const run = (key = secret) => spawnSync(process.execPath, [signer, version, stage, pem], {
        env: { BERRY_OTA_SIGNING_KEY: key }, encoding: 'utf8'
    })
    const manifest = join(stage, 'ota.json')
    const publish = () => {
        const result = run()
        assert.equal(result.status, 0, result.stderr)
        files.set('ota.json', readFileSync(manifest, 'utf8'))
    }
    return { names, files, run, publish, pem, root, manifest, stage, version }
}

const originalFetch = globalThis.fetch
function mockGithub(t, f) {
    t.after(() => { globalThis.fetch = originalFetch })
    const calls = []
    const release = { tag_name: `v${f.version}`, prerelease: false, draft: false }
    globalThis.fetch = async (url, options) => {
        assert.equal(options.redirect, 'manual')
        calls.push(url)
        if (url === api) return Response.json(release)
        const base = `https://github.com/miuiadmin/berry-bot/releases/download/v${f.version}/`
        assert.ok(url.startsWith(base))
        const data = f.files.get(url.slice(base.length))
        return data instanceof Response ? data : new Response(data, { status: data ? 200 : 404 })
    }
    return { release, calls }
}

function resign(f, change) {
    const value = JSON.parse(JSON.parse(f.files.get('ota.json')).payload)
    change(value)
    const payload = JSON.stringify(value)
    const signature = sign(null, Buffer.from(payload), privateKey).toString('base64')
    f.files.set('ota.json', JSON.stringify({ payload, signature }))
}

test('sign exactly five compressed byte streams; preserve all eight originals', t => {
    const f = fixture(t)
    f.publish()
    const { payload, signature } = JSON.parse(f.files.get('ota.json'))
    assert.ok(verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, 'base64')))
    const assets = {}
    for (const [name, data] of f.files) {
        if (name === 'ota.json') continue
        assert.deepEqual(readFileSync(join(f.stage, name)), data)
        if (f.names.includes(name)) assets[name] = { size: data.length, sha256: createHash('sha256').update(data).digest('hex') }
    }
    assert.deepEqual(JSON.parse(payload), { version: '0.2.2', assets })
})

test('no output with missing, malformed or unpinned key, empty or missing archive', t => {
    const f = fixture(t)
    for (const key of ['', 'never-print-this', generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })]) {
        const result = f.run(key)
        assert.notEqual(result.status, 0)
        assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE KEY|never-print-this/)
        assert.ok(!existsSync(f.manifest))
    }
    const file = join(f.stage, f.names[0])
    writeFileSync(file, '')
    assert.notEqual(f.run().status, 0)
    rmSync(file)
    assert.notEqual(f.run().status, 0)
    assert.ok(!existsSync(f.manifest))
})

test('promote complete versions, retry offline archives, compare numeric versions and block rollback/conflicts', async t => {
    const f = fixture(t, '0.2.9')
    f.publish()
    const { calls } = mockGithub(t, f)
    const sync = () => mirror(f.pem, f.root)
    const latest = join(f.root, 'latest', 'ota.json')
    assert.equal(await sync(), f.version)
    assert.equal(calls.length, 7)
    for (const name of [...f.names, 'ota.json']) {
        const path = join(f.root, f.version, name)
        assert.deepEqual(readFileSync(path), Buffer.from(f.files.get(name)))
        assert.equal(statSync(path).mode & 0o004, 4)
    }
    rmSync(latest)
    await sync()
    assert.equal(calls.length, 9)
    assert.equal(readFileSync(latest, 'utf8'), f.files.get('ota.json'))
    const newer = fixture(t, '0.2.10')
    newer.publish()
    mockGithub(t, newer)
    const first = newer.names[0]
    const data = newer.files.get(first)
    for (const bad of [Buffer.alloc(data.length), data.subarray(1), Buffer.alloc(data.length + 1), null]) {
        newer.files.set(first, bad)
        await assert.rejects(sync(), /archive|HTTP/)
        assert.equal(readFileSync(latest, 'utf8'), f.files.get('ota.json'))
        assert.ok(!existsSync(join(f.root, newer.version)))
    }
    newer.files.set(first, data)
    assert.equal(await sync(), newer.version)
    const original = readFileSync(latest, 'utf8')
    resign(newer, value => { value.assets[first].sha256 = '0'.repeat(64) })
    await assert.rejects(sync(), /Conflicting/)
    mockGithub(t, f)
    await assert.rejects(sync(), /downgrade/)
    assert.equal(readFileSync(latest, 'utf8'), original)
    rmSync(latest)
    await assert.rejects(sync(), /downgrade/)
    assert.ok(!existsSync(latest))
})

test('reject prereleases, drafts, external redirects, changed payload and invalid signed metadata before fetching archives', async t => {
    const f = fixture(t)
    f.publish()
    const { calls, release } = mockGithub(t, f)
    const sync = () => mirror(f.pem, f.root)
    for (const field of ['draft', 'prerelease']) {
        release[field] = true
        await assert.rejects(sync(), /stable/)
        release[field] = false
    }
    const original = f.files.get('ota.json')
    f.files.set('ota.json', Response.redirect('https://example.org/ota.json'))
    await assert.rejects(sync(), /redirect/)
    const envelope = JSON.parse(original)
    f.files.set('ota.json', JSON.stringify({ ...envelope, payload: envelope.payload + ' ' }))
    await assert.rejects(sync(), /signature/)
    for (const change of [v => { v.assets['../evil'] = {} }, v => { delete v.assets[f.names[0]] },
        v => { v.assets[f.names[0]].size = 0 }, v => { v.version = '../other' }]) {
        f.files.set('ota.json', original)
        resign(f, change)
        await assert.rejects(sync(), /Invalid|stable/)
    }
    const other = fixture(t, '0.2.3')
    other.publish()
    f.files.set('ota.json', other.files.get('ota.json'))
    await assert.rejects(sync(), /tag mismatch/)
    assert.ok(calls.every(url => url === api || url.endsWith('/ota.json')))
    assert.ok(!existsSync(join(f.root, 'latest', 'ota.json')))
})

test('writer exclusion and fail-closed recovery of corrupt on-disk state', async t => {
    const f = fixture(t)
    f.publish()
    mockGithub(t, f)
    const sync = () => mirror(f.pem, f.root)
    const lock = join(f.root, '.ota-lock')
    mkdirSync(lock, { recursive: true })
    await assert.rejects(sync(), { code: 'EEXIST' })
    assert.ok(existsSync(lock))
    rmSync(lock, { recursive: true })
    await sync()
    const latest = join(f.root, 'latest', 'ota.json')
    writeFileSync(latest, '{}')
    await assert.rejects(sync(), /signature/)
    assert.equal(readFileSync(latest, 'utf8'), '{}')
    rmSync(latest)
    writeFileSync(join(f.root, f.version, f.names[0]), 'corrupt')
    await assert.rejects(sync(), /Invalid archive/)
    assert.ok(!existsSync(latest))
})

function ranged(bytes, start) {
    return new Response(bytes.subarray(start), {
        status: 206, headers: { 'Content-Range': `bytes ${start}-${bytes.length - 1}/${bytes.length}` }
    })
}

test('timeouts resume at persisted offsets through fresh pinned redirects', async t => {
    const f = fixture(t)
    f.publish()
    mockGithub(t, f)
    const github = globalThis.fetch
    const name = f.names.find(n => n.includes('darwin-arm64'))
    const data = f.files.get(name)
    const offsets = []
    const cdn = 'https://release-assets.githubusercontent.com/archive'
    globalThis.fetch = async (url, options) => {
        if (url instanceof URL) {
            assert.equal(url.href, cdn)
            assert.equal(options.headers.Range, offsets.at(-1))
            const start = (offsets.length - 1) * 6
            if (start === 12) return ranged(data, start)
            return new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(data.subarray(start, start + 6))
                    setTimeout(() => controller.error(new DOMException('deadline', 'TimeoutError')), 20)
                }
            }), start ? { status: 206, headers: ranged(data, start).headers } : {})
        }
        if (!url.endsWith(name)) return github(url, options)
        assert.equal(options.headers['Accept-Encoding'], 'identity')
        offsets.push(options.headers.Range)
        return Response.redirect(cdn)
    }
    assert.equal(await mirror(f.pem, f.root), f.version)
    assert.deepEqual(offsets, [undefined, 'bytes=6-', 'bytes=12-'])
    assert.deepEqual(readFileSync(join(f.root, f.version, name)), data)
})

test('SIGKILL releases writer lock; validate resumed range and digest, restart on 200', async t => {
    const f = fixture(t)
    f.publish()
    mockGithub(t, f)
    const name = f.names.find(n => n.includes('darwin-arm64'))
    const bytes = f.files.get(name)
    const incoming = join(f.root, '.incoming-' + f.version)
    const sync = () => mirror(f.pem, f.root)
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import { mirror } from '${new URL('ota-mirror.mjs', import.meta.url)}'
        globalThis.fetch = async url => {
            if (url === '${api}') return Response.json({ tag_name: 'v0.2.2', draft: false, prerelease: false })
            if (url.endsWith('ota.json')) return new Response(${JSON.stringify(f.files.get('ota.json'))})
            return new Response(new ReadableStream({ start(controller) {
                controller.enqueue(Buffer.from('binary'))
                setInterval(() => {}, 1000)
            }}))
        }
        await mirror(process.argv[1], process.argv[2])
    `, f.pem, f.root], { stdio: 'inherit' })
    const exit = once(child, 'exit')
    try {
        for (let i = 0; i < 200 && !readdirSyncIfReady(); i++) await new Promise(resolve => setTimeout(resolve, 25))
        function readdirSyncIfReady() {
            return existsSync(incoming) && readdirSync(incoming).some(n => statSync(join(incoming, n)).size === 6)
        }
        assert.ok(readdirSyncIfReady())
        assert.match(readdirSync(incoming)[0], /^\..+\.part$/)
        await assert.rejects(sync(), /writer lock/)
    } finally {
        child.kill('SIGKILL')
        await exit
    }
    const github = globalThis.fetch
    globalThis.fetch = async (url, options) => {
        if (url.endsWith(name)) assert.equal(options.headers.Range, 'bytes=6-')
        return github(url, options)
    }
    f.files.set(name, ranged(bytes, 5))
    await assert.rejects(sync(), /range/)
    f.files.set(name, ranged(Buffer.alloc(bytes.length), 6))
    await assert.rejects(sync(), /digest/)
    assert.ok(!existsSync(join(f.root, f.version)))
    assert.ok(!existsSync(join(f.root, 'latest', 'ota.json')))
    // Transfers run with bounded concurrency and independent caches: only the failed
    // archive's checkpoint is discarded. Sibling entries must still be either verified
    // cache files or resumable .part checkpoints, never the bad darwin-arm64 bytes.
    const remaining = readdirSync(incoming)
    assert.ok(remaining.every(entry => f.names.includes(entry) || /^\..+\.part$/.test(entry)))
    assert.ok(remaining.every(entry => !entry.includes('darwin-arm64')))
    const hash = createHash('sha256').update(bytes).digest('hex')
    writeFileSync(join(incoming, `.${name}.${hash}.part`), 'binary')
    f.files.set(name, bytes)
    assert.equal(await sync(), f.version)
    assert.deepEqual(readFileSync(join(f.root, f.version, name)), bytes)
})

test('signed relay cache works without the release CDN, but a corrupted bundle never goes live', async t => {
    const f = fixture(t)
    f.publish()
    const { calls, release } = mockGithub(t, f)
    const incoming = join(f.root, '.incoming-' + f.version)
    mkdirSync(incoming, { recursive: true })
    const meta = f.files.get('ota.json')
    release.assets = [{ name: 'ota.json', state: 'uploaded', digest: 'sha256:' + createHash('sha256').update(meta).digest('hex') }]
    for (const name of [...f.names, 'ota.json']) writeFileSync(join(incoming, name), f.files.get(name))
    const first = f.names[0]
    const saved = f.files.get(first)
    f.files.clear()
    writeFileSync(join(incoming, first), Buffer.alloc(saved.length))
    await assert.rejects(mirror(f.pem, f.root), /HTTP/)
    assert.equal(existsSync(join(f.root, 'latest', 'ota.json')), false)
    writeFileSync(join(incoming, first), saved)
    calls.length = 0
    assert.equal(await mirror(f.pem, f.root), f.version)
    assert.deepEqual(calls, [api])
    assert.equal(readFileSync(join(f.root, 'latest', 'ota.json'), 'utf8'), meta)
    assert.equal(await mirror(f.pem, f.root), f.version)
    assert.deepEqual(calls, [api, api])
})
