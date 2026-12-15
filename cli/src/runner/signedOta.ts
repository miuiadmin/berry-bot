import { execFile } from 'node:child_process'
import { createHash, verify } from 'node:crypto'
import { downloadVerifiedOta } from './otaDownload'

// Also pinned by the publisher and the server-side cache. Replacing the key requires
// a release signed by the existing key first; no key material comes from the network.
export const OTA_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAArj9hBSRUEeiSIKMaTBB3owJuRyPoQg+W4vpCj0YjM0=
-----END PUBLIC KEY-----
`
const origin = 'https://berry.ucyy.cn/ota'
const github = 'https://github.com/miuiadmin/berry-bot/releases'
const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/
const maxManifest = 16384
const maxArchive = 512 * 1024 * 1024
const targets = ['darwin-arm64', 'darwin-x64', 'linux-x64-baseline', 'linux-arm64', 'windows-x64']
type Asset = { size: number; sha256: string }
type Manifest = { version: string; assets: Record<string, Asset> }

export function parseOta(text: string, version?: string, key = OTA_KEY): Manifest {
    if (Buffer.byteLength(text) > maxManifest) throw new Error('Oversized OTA manifest')
    const { payload, signature } = JSON.parse(text)
    if (typeof payload !== 'string' || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)
        || !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))) throw new Error('Invalid OTA signature')
    const data: Manifest = JSON.parse(payload)
    if (typeof data.version !== 'string' || !stable.test(data.version) || (version && data.version !== version)) {
        throw new Error('Unexpected OTA version')
    }
    if (Object.keys(data.assets).length !== targets.length) throw new Error('Incomplete OTA release')
    for (const target of targets) {
        const asset = data.assets[`berry-bot-${target}-${data.version}.tar.gz`]
        if (!asset || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > maxArchive
            || typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256)) throw new Error('Invalid OTA asset')
    }
    return data
}

// macOS system curl uses the managed system trust store. No shell, .curlrc, user
// credential headers, certificate exceptions, redirected HTTP or arbitrary URLs.
function systemRead(url: string, limit: number, seconds: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const args = ['-q', '-fsSL', '--proto', '=https', '--proto-redir', '=https', '--max-redirs', '4',
            '--connect-timeout', '6', '--max-time', String(seconds), '--max-filesize', String(limit), url]
        execFile('/usr/bin/curl', args, { encoding: 'buffer', maxBuffer: limit, timeout: (seconds + 2) * 1000 },
            (error, bytes) => error ? reject(new Error('System HTTPS download failed')) : resolve(bytes))
    })
}

async function readBounded(url: string, limit: number, seconds: number): Promise<Buffer> {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(seconds * 1000), redirect: 'follow', credentials: 'omit' })
        if (response.status !== 200 || !response.url.startsWith('https://') || !response.body) throw new Error('HTTPS unavailable')
        const chunks: Buffer[] = []
        let total = 0
        const reader = response.body.getReader()
        try {
            for (;;) {
                const { done, value } = await reader.read()
                if (done) break
                total += value.byteLength
                if (total > limit) throw new Error('Oversized response')
                chunks.push(Buffer.from(value))
            }
        } finally { void reader.cancel().catch(() => {}) }
        return Buffer.concat(chunks)
    } catch {
        if (process.platform === 'darwin') return systemRead(url, limit, seconds)
        throw new Error('OTA HTTPS download failed')
    }
}

export async function discoverOta(requested?: string, read = readBounded, key = OTA_KEY): Promise<Manifest> {
    const version = requested?.replace(/^v/, '')
    if (requested !== undefined && (!version || !stable.test(version))) throw new Error('Expected a stable OTA version')
    // Query both: an out-of-date cache must not hide a newer signed release.
    const urls = [`${origin}/${version ?? 'latest'}/ota.json`,
        `${github}/${version ? `download/v${version}` : 'latest/download'}/ota.json`]
    const checks = await Promise.allSettled(urls.map(async url => parseOta((await read(url, maxManifest, 6)).toString(), version, key)))
    const results = checks.flatMap(item => item.status === 'fulfilled' ? [item.value] : [])
    if (!results.length) throw new Error('No verified OTA manifest from Berry or GitHub; nothing installed')
    const [first, second] = results
    if (second && first!.version === second.version && Object.keys(second.assets).some(name =>
        first!.assets[name]?.sha256 !== second.assets[name]!.sha256 || first!.assets[name]?.size !== second.assets[name]!.size)) {
        throw new Error('Conflicting signed OTA manifests')
    }
    return results.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }))[0]!
}

/**
 * Ranged-download tuning for the raced acquisition: the static mirror leads
 * every probe race and wins ties, GitHub is the in-race fallback, and a source
 * that is slow to first byte, stalls, or trickles below the floor is rotated
 * out mid-stream while the shared buffer keeps resuming by Range under the one
 * signed digest. The 45s budget still caps the whole download.
 */
const racedDownloadOptions = {
    idleTimeoutMs: 8_000,
    timeoutMs: 45_000,
    firstByteTimeoutMs: 8_000,
    minBytesPerSecond: 1_048_576,
    lowSpeedWindowMs: 2_500,
    concurrency: 2,
}

export async function acquireOta(
    manifest: Manifest,
    name: string,
    resume: typeof downloadVerifiedOta = downloadVerifiedOta,
    read = readBounded,
): Promise<Uint8Array> {
    const expected = manifest.assets[name]
    if (!expected || !targets.some(t => name === `berry-bot-${t}-${manifest.version}.tar.gz`)) throw new Error('Unexpected OTA asset')
    const mirror = `${origin}/${manifest.version}/${name}`
    const githubAsset = `${github}/download/v${manifest.version}/${name}`
    // Static mirror first (it wins probe ties), GitHub in the same race so a
    // slow mirror is replaced within one first-byte budget instead of a full
    // sequential retry. GitHub release downloads redirect cross-origin over
    // HTTPS, which that source opts into explicitly; the mirror keeps the
    // strict same-origin rule. Both serve the same signed size + SHA256.
    const sources: Array<() => Promise<Uint8Array>> = [
        () => resume([mirror, { url: githubAsset, httpsRedirects: true }], expected, racedDownloadOptions),
        ...(process.platform === 'darwin' && read === readBounded ? [() => systemRead(mirror, expected.size, 55)] : []),
        () => read(githubAsset, expected.size, 20),
    ]
    for (const source of sources) {
        try {
            const bytes = await source()
            if (bytes.length === expected.size && createHash('sha256').update(bytes).digest('hex') === expected.sha256) return bytes
        } catch { /* independent transport, identical signed digest */ }
    }
    throw new Error('No complete OTA archive matched the signed digest; original installation preserved')
}
