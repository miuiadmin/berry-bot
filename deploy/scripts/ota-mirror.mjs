// Node 18+: node deploy/scripts/ota-mirror.mjs PUBLIC_KEY.pem STATIC_ROOT
// Serve STATIC_ROOT read-only. Keep dotfiles private. Only one writer per root;
// after SIGKILL remove .ota-lock only after confirming that writer has stopped.
import { createHash, createPublicKey } from 'node:crypto'
import { chmodSync, createReadStream, createWriteStream, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { archives, authenticate, digest, localDigest } from './ota-format.mjs'

const repo = 'miuiadmin/berry-bot'
const latestAPI = `https://api.github.com/repos/${repo}/releases/latest`

async function request(url, asset = false) {
    const options = { redirect: 'manual', signal: AbortSignal.timeout(600_000) }
    let result = await fetch(url, options)
    if (asset && result.status === 302) {
        const target = new URL(result.headers.get('location'))
        if (target.origin !== 'https://release-assets.githubusercontent.com' || target.username || target.password) {
            throw new Error('Unexpected release redirect')
        }
        result = await fetch(target, options)
    }
    if (result.status !== 200 || !result.body) throw new Error(`Release download failed: HTTP ${result.status}`)
    return Readable.fromWeb(result.body)
}

async function readText(url, asset = false) {
    const chunks = []
    let size = 0
    for await (const chunk of await request(url, asset)) {
        size += chunk.length
        if (size > 1024 * 1024) throw new Error('Oversized metadata')
        chunks.push(chunk)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}

function directory(path) {
    if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { recursive: true })
    const stat = lstatSync(path)
    if (!stat.isDirectory()) throw new Error('Expected a directory')
    if ((stat.mode & 0o755) !== 0o755) chmodSync(path, (stat.mode & 0o7777) | 0o755)
}

function rejectDowngrade(previous, version) {
    const parts = version.split('.')
    for (const [index, value] of previous.split('.').entries()) {
        const delta = BigInt(value) - BigInt(parts[index])
        if (delta > 0n) throw new Error('OTA downgrade')
        if (delta < 0n) return
    }
}

function checkPrevious(file, trusted, next, exact = false) {
    if (!lstatSync(file).isFile()) throw new Error('Expected a regular manifest')
    const old = authenticate(readFileSync(file, 'utf8'), trusted)
    if (!exact && old.version !== next.version) {
        return rejectDowngrade(old.version, next.version)
    }
    if (old.payload !== next.payload) throw new Error('Conflicting OTA payload for immutable version')
}

async function syncRelease(root, lock, trusted) {
    const release = JSON.parse(await readText(latestAPI))
    const tag = release.tag_name
    if (release.draft !== false || release.prerelease !== false || typeof tag !== 'string' || !tag.startsWith('v')) {
        throw new Error('Expected an official stable release')
    }
    const version = tag.slice(1)
    const names = archives(version)
    // Never use repository names, URLs or paths supplied by the manifest or release metadata.
    const base = `https://github.com/${repo}/releases/download/${tag}/`
    // A relay can deliver identical bytes when the GitHub CDN is unreachable.
    // Bind the local copy to the exact asset on the stable release, then still verify Ed25519.
    const incoming = join(root, '.incoming-' + version)
    const stamp = release.assets?.find(asset => asset.name === 'ota.json' && asset.state === 'uploaded')?.digest
    let text
    for (const dir of [join(root, version), incoming]) {
        const candidate = join(dir, 'ota.json')
        const stat = lstatSync(candidate, { throwIfNoEntry: false })
        if (!stamp || !stat?.isFile() || stat.size > 16384) continue
        const bytes = readFileSync(candidate)
        if ('sha256:' + createHash('sha256').update(bytes).digest('hex') === stamp) {
            text = bytes.toString('utf8')
            break
        }
    }
    text ??= await readText(base + 'ota.json', true)
    const next = authenticate(text, trusted)
    if (next.version !== version) throw new Error('Release tag mismatch')
    const latestDir = join(root, 'latest')
    directory(latestDir)
    const latest = join(latestDir, 'ota.json')
    if (lstatSync(latest, { throwIfNoEntry: false })) checkPrevious(latest, trusted, next)

    // A completed version rename can survive an interruption before latest is updated.
    for (const item of readdirSync(root, { withFileTypes: true })) {
        if (item.isDirectory() && /^\d+\.\d+\.\d+$/.test(item.name)) rejectDowngrade(item.name, version)
    }
    const dest = join(root, version)
    const existing = lstatSync(dest, { throwIfNoEntry: false })
    const staging = join(lock, version)
    if (existing) {
        if (!existing.isDirectory()) throw new Error('Invalid version directory')
        checkPrevious(join(dest, 'ota.json'), trusted, next, true)
    } else {
        directory(staging)
    }
    for (const name of names) {
        const { size, sha256 } = next.assets[name]
        const file = join(existing ? dest : staging, name)
        let actual
        if (existing) {
            actual = await localDigest(file)
        } else {
            const cached = join(incoming, name)
            const candidate = lstatSync(cached, { throwIfNoEntry: false })
            if (candidate?.isFile() && candidate.size === size && (await localDigest(cached)).sha256 === sha256) {
                actual = await digest(createReadStream(cached), createWriteStream(file, { flags: 'wx' }), size)
            } else {
                // A timed-out CDN edge must not discard the other four successful downloads.
                mkdirSync(incoming, { recursive: true, mode: 0o700 })
                for (let attempt = 0; ; attempt++) {
                    try {
                        actual = await digest(await request(base + name, true), createWriteStream(file, { flags: 'wx' }), size)
                        break
                    } catch (error) {
                        rmSync(file, { force: true })
                        if (attempt === 2 || !error.cause?.code?.match(/^(UND_ERR_|ECONN|ETIMEDOUT)/)) throw error
                    }
                }
                if (actual.size === size && actual.sha256 === sha256) {
                    const saved = join(lock, name + '.cached')
                    await digest(createReadStream(file), createWriteStream(saved, { flags: 'wx' }), size)
                    renameSync(saved, cached)
                }
            }
        }
        if (actual.size !== size || actual.sha256 !== sha256) throw new Error(`Invalid archive: ${name}`)
        if (!existing) chmodSync(file, 0o644)
    }
    // The entire version appears first. A retry after interruption verifies it before promotion.
    if (!existing) {
        const manifest = join(staging, 'ota.json')
        writeFileSync(manifest, text)
        chmodSync(manifest, 0o644)
        renameSync(staging, dest)
    }
    const pending = join(lock, 'ota.json')
    writeFileSync(pending, text)
    chmodSync(pending, 0o644)
    renameSync(pending, latest)
    // No partial data is served; only remove known cache files on success.
    for (const name of [...names, 'ota.json']) rmSync(join(incoming, name), { force: true })
    return version
}

export async function mirror(publicFile, root) {
    const pem = readFileSync(publicFile, 'utf8')
    if (!pem.trim().startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('Expected public PEM')
    const trusted = createPublicKey(pem)
    directory(root)
    const lock = join(root, '.ota-lock')
    mkdirSync(lock, { mode: 0o700 })
    try {
        return await syncRelease(root, lock, trusted)
    } finally {
        rmSync(lock, { recursive: true, force: true })
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    if (process.argv.length !== 4) throw new Error('Usage: ota-mirror.mjs PUBLIC_KEY.pem STATIC_ROOT')
    console.log(`Verified OTA mirror: ${await mirror(process.argv[2], process.argv[3])}`)
}
