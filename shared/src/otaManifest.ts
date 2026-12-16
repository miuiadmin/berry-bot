import { verify } from 'node:crypto'
import { z } from 'zod'

/** Also pinned by the publisher and the server-side cache. Replacing the key requires
 * a release signed by the existing key first; no key material comes from the network. */
export const OTA_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAArj9hBSRUEeiSIKMaTBB3owJuRyPoQg+W4vpCj0YjM0=
-----END PUBLIC KEY-----
`

/**
 * The GitHub reverse proxy is the ONE mirror-related function the Core carries
 * (2026-12-16): machines that cannot reach GitHub download release assets
 * through the hub they are already connected to, which fetches upstream live
 * and streams the bytes through — nothing is stored, nothing is republished.
 * The path is `/gh/<owner>/<repo>/releases/...` on the hub's own origin.
 */
export const OTA_GH_PROXY_PATH = '/gh'
/** Legacy repo-releases origin retained for display and diagnostics; compose downloads from `https://github.com` + a download path instead. */
export const OTA_GITHUB_ORIGIN = 'https://github.com/miuiadmin/berry-bot/releases'

export const GITHUB_HOST = 'https://github.com'

/** A hub's GitHub proxy origin: `<hub origin>/gh`, or null when no hub is known. */
export function otaHubProxyOrigin(hubOrigin: string | null | undefined): string | null {
    const base = hubOrigin?.trim().replace(/\/+$/, '')
    if (!base || !/^https?:\/\/[a-zA-Z0-9.:-]+$/i.test(base)) return null
    return `${base}${OTA_GH_PROXY_PATH}`
}

/**
 * Release-download paths are github.com-rooted (they begin with the owner):
 * direct fetches compose `https://github.com<path>`, and the hub's proxy is
 * `<hub origin>/gh<path>` — the same bytes either way, one signed digest.
 */
export function otaReleaseDownloadPath(version: string, assetName: string): string {
    return `/miuiadmin/berry-bot/releases/download/v${version}/${assetName}`
}

/** The release-download path of the signed manifest, github.com-rooted. */
export function otaManifestDownloadPath(version?: string): string {
    return version
        ? `/miuiadmin/berry-bot/releases/download/v${version}/ota.json`
        : '/miuiadmin/berry-bot/releases/latest/download/ota.json'
}

export const OTA_TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-x64-baseline', 'linux-arm64', 'windows-x64'] as const

const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/
const maxManifest = 16384
const maxArchive = 512 * 1024 * 1024

export const OtaAssetSchema = z.object({
    size: z.number().int().positive().max(maxArchive),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
})
export const OtaManifestSchema = z.object({
    version: z.string().regex(stable),
    assets: z.record(z.string(), OtaAssetSchema),
})
export type OtaAsset = z.infer<typeof OtaAssetSchema>
export type OtaManifest = z.infer<typeof OtaManifestSchema>

/**
 * Verify one signed OTA manifest and its asset table. The signature covers the
 * exact payload bytes, the version is a stable tag, and every platform the
 * client knows must be present with a bounded size and a hex digest — the same
 * trust root the runner installs from, now shared with the Core's own upgrade.
 */
export function parseOta(text: string, version?: string, key = OTA_KEY): OtaManifest {
    if (Buffer.byteLength(text) > maxManifest) throw new Error('Oversized OTA manifest')
    const { payload, signature } = JSON.parse(text)
    if (typeof payload !== 'string' || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)
        || !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))) throw new Error('Invalid OTA signature')
    const data = JSON.parse(payload)
    if (typeof data.version !== 'string' || !stable.test(data.version) || (version && data.version !== version)) {
        throw new Error('Unexpected OTA version')
    }
    if (Object.keys(data.assets).length !== OTA_TARGETS.length) throw new Error('Incomplete OTA release')
    for (const target of OTA_TARGETS) {
        const asset = data.assets[`berry-bot-${target}-${data.version}.tar.gz`]
        if (!asset || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > maxArchive
            || typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256)) throw new Error('Invalid OTA asset')
    }
    return data
}

/** The archive name this process would install: the platform the Core runs on, as the manifest names it. */
export function otaAssetNameForThisProcess(version: string): `berry-bot-${string}-${string}.tar.gz` {
    const platform = process.platform === 'darwin' ? 'darwin'
        : process.platform === 'win32' ? 'windows'
            : 'linux'
    const arch = platform === 'linux' && process.arch === 'arm64' ? 'arm64'
        : platform === 'darwin' ? (process.arch === 'arm64' ? 'arm64' : 'x64')
            : 'x64-baseline'
    return `berry-bot-${platform}-${arch}-${version}.tar.gz`
}
