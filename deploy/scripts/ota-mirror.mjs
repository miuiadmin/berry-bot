// Node 18+: node deploy/scripts/ota-mirror.mjs PUBLIC_KEY.pem STATIC_ROOT
// Serve STATIC_ROOT read-only. Keep dotfiles private. Requires util-linux flock (macOS: Python 3).
// Legacy .ota-lock directories require manual removal after confirming the old writer stopped.
import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey } from 'node:crypto'
import { chmodSync, closeSync, constants, createReadStream, createWriteStream, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { archives, authenticate, digest, localDigest } from './ota-format.mjs'

const repo = 'miuiadmin/berry-bot'
const latestAPI = `https://api.github.com/repos/${repo}/releases/latest`

async function retry(operation) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await operation()
        } catch (error) {
            const transient = error.retryable || ['TimeoutError', 'AbortError'].includes(error.name) ||
                /^(UND_ERR_|ECONN|ETIMEDOUT|EAI_AGAIN)/.test(error.cause?.code ?? error.code)
            if (!transient || attempt >= 5) throw error
            await delay(500 * 2 ** attempt)
        }
    }
}

async function request(url, asset = false, offset = 0, size) {
    const headers = { 'Accept-Encoding': 'identity' }
    if (offset) headers.Range = `bytes=${offset}-`
    // Each attempt gets a fresh GitHub redirect and its own deadline.
    const options = { redirect: 'manual', headers, signal: AbortSignal.timeout(size ? 240_000 : 60_000) }
    let result = await fetch(url, options)
    if (asset && result.status === 302) {
        await result.body?.cancel()
        const target = new URL(result.headers.get('location'))
        if (target.origin !== 'https://release-assets.githubusercontent.com' || target.username || target.password) {
            throw new Error('Unexpected release redirect')
        }
        result = await fetch(target, options)
    }
    const { status, body } = result
    const partial = status === 206 && offset > 0
    if (!body || (status !== 200 && !partial)) {
        await body?.cancel()
        throw Object.assign(new Error(`Release download failed: HTTP ${status}`), {
            retryable: status === 408 || status === 429 || status >= 500
        })
    }
    if (size && ((result.headers.get('content-encoding') ?? 'identity') !== 'identity' ||
        result.headers.get('content-range') !== (partial ? `bytes ${offset}-${size - 1}/${size}` : null))) {
        await body.cancel()
        throw new Error('Invalid archive range or encoding')
    }
    return { stream: Readable.fromWeb(body), partial }
}

async function readText(url, asset = false) {
    const chunks = []
    let size = 0
    for await (const chunk of (await request(url, asset)).stream) {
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

function checkpoint(incoming, name, sha256) {
    return join(incoming, `.${name}.${sha256}.part`)
}

async function download(url, cached, part, { size, sha256 }) {
    await retry(async () => {
        const stat = lstatSync(part, { throwIfNoEntry: false })
        if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid archive checkpoint')
        const offset = stat?.size ?? 0
        if (offset < size) {
            const { stream, partial } = await request(url, true, offset, size)
            // A server ignoring Range returns 200: replace the prefix, never append it.
            const fd = openSync(part, constants.O_NOFOLLOW | constants.O_CREAT | constants.O_WRONLY |
                (partial ? constants.O_APPEND : constants.O_TRUNC), 0o600)
            let received = partial ? offset : 0
            try {
                for await (const chunk of stream) {
                    received += chunk.length
                    if (received > size) throw new Error('Oversized archive')
                    writeFileSync(fd, chunk)
                }
            } finally {
                closeSync(fd)
            }
            if (received < size) throw Object.assign(new Error('Incomplete archive'), { retryable: received > offset })
        }
        // Includes the last write before a timeout or SIGKILL, even if no response completed.
        if (offset > size || (await localDigest(part)).sha256 !== sha256) {
            rmSync(part)
            throw new Error('Invalid archive digest')
        }
        renameSync(part, cached)
    })
}

async function syncRelease(root, lock, trusted) {
    const release = JSON.parse(await retry(() => readText(latestAPI)))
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
    if (!lstatSync(incoming, { throwIfNoEntry: false })) mkdirSync(incoming, { mode: 0o700 })
    if (!lstatSync(incoming).isDirectory()) throw new Error('Invalid OTA cache directory')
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
    text ??= await retry(() => readText(base + 'ota.json', true))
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
            if (!candidate?.isFile() || candidate.size !== size || (await localDigest(cached)).sha256 !== sha256) {
                await download(base + name, cached, checkpoint(incoming, name, sha256), next.assets[name])
            }
            actual = await digest(createReadStream(cached), createWriteStream(file, { flags: 'wx' }), size)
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
    if (lstatSync(lock, { throwIfNoEntry: false })?.isDirectory()) {
        throw Object.assign(new Error('Legacy .ota-lock: confirm old writer stopped before removal'), { code: 'EEXIST' })
    }
    // Never unlink this inode. The helper locks the shared open file description;
    // Node retains it after the helper exits, and the kernel releases it on death.
    const fd = openSync(lock, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
    try {
        const [command, ...args] = process.platform === 'darwin'
            ? ['python3', '-I', '-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)']
            : ['flock', '-n', '3']
        const result = spawnSync(command, args, { stdio: ['ignore', 'ignore', 'pipe', fd] })
        if (result.error) throw result.error
        if (result.status !== 0) throw new Error('OTA writer lock unavailable')
        const work = join(root, '.ota-stage')
        rmSync(work, { recursive: true, force: true })
        mkdirSync(work, { mode: 0o700 })
        try {
            return await syncRelease(root, work, trusted)
        } finally {
            rmSync(work, { recursive: true, force: true })
        }
    } finally {
        closeSync(fd)
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    if (process.argv.length !== 4) throw new Error('Usage: ota-mirror.mjs PUBLIC_KEY.pem STATIC_ROOT')
    console.log(`Verified OTA mirror: ${await mirror(process.argv[2], process.argv[3])}`)
}
