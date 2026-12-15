// Node 18+: node deploy/scripts/ota-mirror.mjs PUBLIC_KEY.pem STATIC_ROOT
// Serve STATIC_ROOT read-only. Keep dotfiles private. Requires util-linux flock (macOS: Python 3).
// Legacy .ota-lock directories require manual removal after confirming the old writer stopped.
//
// Pass tuning (all optional): BERRY_OTA_CONCURRENCY (default 3) bounds parallel archive
// transfers, BERRY_OTA_STALL_MS (default 20000) aborts a source that stops sending bytes;
// retries resume from the persisted .part checkpoint of that archive only. mirror(key,
// root, { concurrency, stallMs, retryBaseMs, metrics }) exposes the same knobs to tests.
// darwin-arm64 and linux-x64-baseline are always transferred first. Files verified in an
// earlier pass are skipped while size, mtime, ctime, inode and mode are unchanged
// (.ota-verified.json, bound to the signed payload); any change falls back to a full
// digest check, so corruption that touches the file is still rejected before publication.
// Only bit rot that leaves every stat field intact can slip past the mirror; clients
// verify the signed sha256 independently on every download.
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

const receiptFile = '.ota-verified.json'
// Hub rollouts and desktop installs wait on these platforms; fetch them first.
const priorityPlatforms = ['darwin-arm64', 'linux-x64-baseline']

function boundedInt(value, fallback, limit) {
    const parsed = Number.parseInt(value ?? '', 10)
    return Number.isSafeInteger(parsed) && parsed >= 1 ? Math.min(parsed, limit) : fallback
}

function resolveTuning(tuning) {
    const source = tuning ?? {}
    const metrics = source.metrics
    if (metrics) {
        for (const field of ['networkFetches', 'networkBytes', 'verifyFiles', 'verifyBytes', 'stageBytes', 'statFastPaths', 'resumedTransfers', 'durationMs']) {
            metrics[field] ??= 0
        }
    }
    return {
        concurrency: boundedInt(source.concurrency ?? process.env.BERRY_OTA_CONCURRENCY, 3, 8),
        stallMs: boundedInt(source.stallMs ?? process.env.BERRY_OTA_STALL_MS, 20_000, 600_000),
        retryBaseMs: typeof source.retryBaseMs === 'number' && Number.isFinite(source.retryBaseMs) && source.retryBaseMs >= 0
            ? Math.min(source.retryBaseMs, 60_000) : 500,
        metrics
    }
}

async function retry(operation, { signal, baseMs = 500 } = {}) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await operation()
        } catch (error) {
            // A sibling archive already failed this pass: propagate that failure, do not retry.
            if (signal?.aborted) throw signal.reason
            const transient = error.retryable || ['TimeoutError', 'AbortError'].includes(error.name) ||
                /^(UND_ERR_|ECONN|ETIMEDOUT|EAI_AGAIN)/.test(error.cause?.code ?? error.code)
            if (!transient || attempt >= 5) throw error
            await delay(baseMs * 2 ** attempt)
        }
    }
}

// Combine the pass-wide abort with a per-attempt deadline. The caller must dispose()
// once the body is consumed so the timer and listener never leak. The deadline timer
// is unref'd (same semantics as AbortSignal.timeout): open sockets keep the loop alive.
function guardSignal(external, deadlineMs) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new DOMException('deadline exceeded', 'TimeoutError')), deadlineMs)
    timer.unref?.()
    const forward = () => controller.abort(external.reason)
    if (external?.aborted) forward()
    else external?.addEventListener('abort', forward, { once: true })
    return {
        signal: controller.signal,
        abort: reason => controller.abort(reason),
        dispose: () => { clearTimeout(timer); external?.removeEventListener('abort', forward) }
    }
}

async function request(url, { asset = false, offset = 0, size, external, deadlineMs, metrics } = {}) {
    const headers = { 'Accept-Encoding': 'identity' }
    if (offset) headers.Range = `bytes=${offset}-`
    // Each attempt gets a fresh GitHub redirect and its own deadline.
    const guard = guardSignal(external, deadlineMs ?? (size ? 240_000 : 60_000))
    if (metrics) metrics.networkFetches++
    try {
        const options = { redirect: 'manual', headers, signal: guard.signal }
        let result = await fetch(url, options)
        if (asset && result.status === 302) {
            await result.body?.cancel()
            const target = new URL(result.headers.get('location'))
            if (target.origin !== 'https://release-assets.githubusercontent.com' || target.username || target.password) {
                throw new Error('Unexpected release redirect')
            }
            if (metrics) metrics.networkFetches++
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
        return { stream: Readable.fromWeb(body), partial, guard }
    } catch (error) {
        guard.dispose()
        throw error
    }
}

async function readText(url, asset = false, { external, metrics } = {}) {
    const chunks = []
    let size = 0
    const { stream, guard } = await request(url, { asset, external, metrics })
    try {
        for await (const chunk of stream) {
            size += chunk.length
            if (size > 1024 * 1024) throw new Error('Oversized metadata')
            if (metrics) metrics.networkBytes += chunk.length
            chunks.push(chunk)
        }
    } finally {
        guard.dispose()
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

async function hashFile(file, metrics) {
    const result = await localDigest(file)
    if (metrics) { metrics.verifyFiles++; metrics.verifyBytes += result.size }
    return result
}

async function download(url, cached, part, spec, { external, stallMs, retryBaseMs, metrics } = {}) {
    await retry(async () => {
        const stat = lstatSync(part, { throwIfNoEntry: false })
        if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid archive checkpoint')
        const offset = stat?.size ?? 0
        if (offset > 0 && metrics) metrics.resumedTransfers++
        if (offset < spec.size) {
            const { stream, partial, guard } = await request(url, { asset: true, offset, size: spec.size, external, metrics })
            // Slow-source timeout: no bytes for stallMs aborts this attempt so one hung
            // mirror connection cannot stall the pass; the retry resumes from the part file.
            const stall = setTimeout(() => guard.abort(Object.assign(
                new Error(`Stalled archive source: ${cached}`), { retryable: true })), stallMs)
            let fd
            try {
                // A server ignoring Range returns 200: replace the prefix, never append it.
                fd = openSync(part, constants.O_NOFOLLOW | constants.O_CREAT | constants.O_WRONLY |
                    (partial ? constants.O_APPEND : constants.O_TRUNC), 0o600)
                let received = partial ? offset : 0
                for await (const chunk of stream) {
                    stall.refresh()
                    received += chunk.length
                    if (metrics) metrics.networkBytes += chunk.length
                    if (received > spec.size) throw new Error('Oversized archive')
                    writeFileSync(fd, chunk)
                }
                if (received < spec.size) throw Object.assign(new Error('Incomplete archive'), { retryable: received > offset })
            } finally {
                clearTimeout(stall)
                if (fd !== undefined) closeSync(fd)
                guard.dispose()
            }
        }
        // Includes the last write before a timeout or SIGKILL, even if no response completed.
        if (offset > spec.size || (await hashFile(part, metrics)).sha256 !== spec.sha256) {
            rmSync(part)
            throw new Error('Invalid archive digest')
        }
        renameSync(part, cached)
    }, { signal: external, baseMs: retryBaseMs })
}

// Bounded concurrency with fail-fast: the first failure aborts the in-flight attempts of
// the other archives (their errors are discarded) and is rethrown. Each archive keeps its
// own .part checkpoint and cache entry, so completed siblings survive a failed pass.
async function runPool(items, limit, task) {
    const abort = new AbortController()
    let index = 0
    let failure = null
    const worker = async () => {
        while (failure === null) {
            const current = index++
            if (current >= items.length) return
            try {
                await task(items[current], abort.signal)
            } catch (error) {
                if (failure === null) {
                    failure = error
                    abort.abort(error)
                }
            }
        }
    }
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker()))
    if (failure) throw failure
}

function prioritized(names) {
    const rank = name => {
        const found = priorityPlatforms.findIndex(platform => name.includes(`-${platform}-`))
        return found === -1 ? priorityPlatforms.length : found
    }
    return [...names].sort((a, b) => rank(a) - rank(b) || names.indexOf(a) - names.indexOf(b))
}

// Identity of a verified file: nanosecond timestamps need bigint stats. Any change to
// these fields (or the file itself) invalidates the fast path for that file.
function identity(path) {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat?.isFile()) return undefined
    return {
        size: Number(stat.size),
        mode: Number(stat.mode),
        mtimeNs: stat.mtimeNs.toString(),
        ctimeNs: stat.ctimeNs.toString(),
        ino: stat.ino.toString()
    }
}

function loadReceipt(root, payloadDigest) {
    try {
        const parsed = JSON.parse(readFileSync(join(root, receiptFile), 'utf8'))
        const files = parsed?.files
        if (parsed?.payload !== payloadDigest || !files || typeof files !== 'object' || Array.isArray(files)) return new Map()
        const receipt = new Map()
        for (const [name, entry] of Object.entries(files)) {
            if (typeof name !== 'string' || name.includes('..') || name.startsWith('/') || name.includes('\\') ||
                !Number.isSafeInteger(entry?.size) || !Number.isSafeInteger(entry?.mode) ||
                typeof entry?.mtimeNs !== 'string' || typeof entry?.ctimeNs !== 'string' || typeof entry?.ino !== 'string') continue
            receipt.set(name, entry)
        }
        return receipt
    } catch {
        // A missing, corrupt or unreadable receipt simply falls back to full verification.
        return new Map()
    }
}

function persistReceipt(root, payloadDigest, receipt) {
    const final = join(root, receiptFile)
    const temp = `${final}.tmp`
    writeFileSync(temp, JSON.stringify({ payload: payloadDigest, files: Object.fromEntries(receipt) }), { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, final)
}

async function syncRelease(root, lock, trusted, tuning) {
    const metrics = tuning.metrics
    const startedAt = Date.now()
    try {
        const release = JSON.parse(await retry(() => readText(latestAPI, false, { metrics })))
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
        text ??= await retry(() => readText(base + 'ota.json', true, { metrics }))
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

        // Immutable fast path: an entry only applies while it matches the current signed
        // payload and the file's size, mtime, ctime, inode and mode are unchanged. Any
        // difference (or a missing receipt) re-reads and re-hashes the whole archive.
        const payloadDigest = createHash('sha256').update(next.payload, 'utf8').digest('hex')
        const previous = loadReceipt(root, payloadDigest)
        const receipt = new Map()
        const remember = (key, stat) => { receipt.set(key, stat) }
        const carried = (key, stat) => {
            const entry = previous.get(key)
            return !!entry && entry.size === stat.size && entry.mode === stat.mode &&
                entry.mtimeNs === stat.mtimeNs && entry.ctimeNs === stat.ctimeNs && entry.ino === stat.ino
        }

        const transfer = async (name, signal) => {
            const { size, sha256 } = next.assets[name]
            if (existing) {
                const file = join(dest, name)
                const key = `${version}/${name}`
                const stat = identity(file)
                if (stat && stat.size === size && carried(key, stat)) {
                    if (metrics) metrics.statFastPaths++
                    remember(key, stat)
                    return
                }
                const actual = await hashFile(file, metrics)
                if (actual.size !== size || actual.sha256 !== sha256) throw new Error(`Invalid archive: ${name}`)
                remember(key, identity(file))
                return
            }
            const cached = join(incoming, name)
            const cacheKey = `.incoming-${version}/${name}`
            const candidate = identity(cached)
            let usable = !!candidate && candidate.size === size
            if (usable && !carried(cacheKey, candidate)) {
                usable = (await hashFile(cached, metrics)).sha256 === sha256
                if (usable) remember(cacheKey, identity(cached))
            } else if (usable) {
                if (metrics) metrics.statFastPaths++
                remember(cacheKey, candidate)
            }
            if (!usable) {
                // CI may deliver a delta while this pass is still pulling a slow full
                // archive. Only a new complete file can interrupt that transfer; it
                // must still pass the signed size and digest check while staging.
                const part = checkpoint(incoming, name, sha256)
                const race = new AbortController()
                const relayWon = new Error('Complete relay candidate arrived')
                const stop = () => race.abort(signal.reason)
                signal.addEventListener('abort', stop, { once: true })
                if (signal.aborted) stop()
                const check = setInterval(() => {
                    try {
                        const latest = identity(cached)
                        if (latest?.size === size && latest.ino !== candidate?.ino) race.abort(relayWon)
                    } catch { /* The pull remains authoritative on a cache error. */ }
                }, 1000)
                try {
                    await download(base + name, cached, part, next.assets[name], {
                        external: race.signal, stallMs: tuning.stallMs, retryBaseMs: tuning.retryBaseMs, metrics
                    })
                } catch (error) {
                    if (race.signal.reason !== relayWon || signal.aborted) throw error
                    const arrived = await hashFile(cached, metrics)
                    if (arrived.size !== size || arrived.sha256 !== sha256) throw new Error(`Invalid archive: ${name}`)
                    rmSync(part, { force: true })
                } finally {
                    clearInterval(check)
                    signal.removeEventListener('abort', stop)
                }
                remember(cacheKey, identity(cached))
            }
            const file = join(staging, name)
            const actual = await digest(createReadStream(cached), createWriteStream(file, { flags: 'wx' }), size)
            if (metrics) metrics.stageBytes += actual.size
            if (actual.size !== size || actual.sha256 !== sha256) throw new Error(`Invalid archive: ${name}`)
            chmodSync(file, 0o644)
        }

        let failure = null
        try {
            await runPool(prioritized(names), tuning.concurrency, transfer)
            if (!existing) {
                // The entire version appears first. A retry after interruption verifies it before promotion.
                const manifest = join(staging, 'ota.json')
                writeFileSync(manifest, text)
                chmodSync(manifest, 0o644)
                renameSync(staging, dest)
                for (const name of names) remember(`${version}/${name}`, identity(join(dest, name)))
            }
        } catch (error) {
            failure = error
        }
        if (failure === null) {
            // Incoming cache files are deleted right after publication; drop their dead entries.
            for (const key of receipt.keys()) if (key.startsWith('.incoming-')) receipt.delete(key)
        }
        // Persist what was verified even when the pass failed: the next pass skips
        // re-hashing the archives that already checked out (relay cache, partial staging).
        try {
            persistReceipt(root, payloadDigest, receipt)
        } catch (error) {
            failure ??= error
        }
        if (failure) throw failure

        const pending = join(lock, 'ota.json')
        writeFileSync(pending, text)
        chmodSync(pending, 0o644)
        renameSync(pending, latest)
        // No partial data is served; only remove known cache files on success.
        for (const name of [...names, 'ota.json']) rmSync(join(incoming, name), { force: true })
        return version
    } finally {
        if (metrics) metrics.durationMs = Date.now() - startedAt
    }
}

export async function mirror(publicFile, root, tuning = {}) {
    const options = resolveTuning(tuning)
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
            return await syncRelease(root, work, trusted, options)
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
