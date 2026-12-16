import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { downloadVerifiedOta } from './otaDownload'
import {
    GITHUB_HOST,
    OTA_KEY,
    OTA_TARGETS,
    otaHubProxyOrigin,
    otaManifestDownloadPath,
    otaReleaseDownloadPath,
    parseOta,
    type OtaManifest,
} from '@berry/protocol/otaManifest'

export { OTA_KEY, parseOta } from '@berry/protocol/otaManifest'

const github = GITHUB_HOST
const maxManifest = 16384
const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/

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

export async function discoverOta(requested?: string, read = readBounded, key = OTA_KEY, hubOrigin?: string): Promise<OtaManifest> {
    const version = requested?.replace(/^v/, '')
    if (requested !== undefined && (!version || !stable.test(version))) throw new Error('Expected a stable OTA version')
    // Query both: an out-of-date hub proxy must not hide a newer signed release, and
    // a machine that cannot reach GitHub at all still sees one through the hub. The
    // hub fetches the release live and streams it through — the machine's own view
    // of GitHub, when it has none.
    const proxy = otaHubProxyOrigin(hubOrigin)
    const urls = [
        ...(proxy ? [`${proxy}${otaManifestDownloadPath(version)}`] : []),
        `${github}${otaManifestDownloadPath(version)}`,
    ]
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
    manifest: OtaManifest,
    name: string,
    resume: typeof downloadVerifiedOta = downloadVerifiedOta,
    read = readBounded,
    hubOrigin?: string,
): Promise<Uint8Array> {
    const expected = manifest.assets[name]
    if (!expected || !OTA_TARGETS.some(t => name === `berry-bot-${t}-${manifest.version}.tar.gz`)) throw new Error('Unexpected OTA asset')
    const githubAsset = `${github}${otaReleaseDownloadPath(manifest.version, name)}`
    // The hub's GitHub proxy leads the race when the runner knows its hub:
    // same-origin, streaming, resumable — the machine needs no GitHub reach
    // at all. GitHub direct rides the same race so a slow proxy is replaced
    // within one first-byte budget; release downloads redirect cross-origin
    // over HTTPS, which that source opts into explicitly. Both serve the
    // same signed size + SHA256, so whichever wins, the digest decides.
    const proxy = otaHubProxyOrigin(hubOrigin)
    const proxyAsset = proxy ? `${proxy}${otaReleaseDownloadPath(manifest.version, name)}` : null
    const sources: Array<() => Promise<Uint8Array>> = [
        () => resume(proxyAsset
            ? [proxyAsset, { url: githubAsset, httpsRedirects: true }]
            : [{ url: githubAsset, httpsRedirects: true }], expected, racedDownloadOptions),
        ...(proxyAsset && process.platform === 'darwin' && read === readBounded ? [() => systemRead(proxyAsset, expected.size, 55)] : []),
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
