import chalk from 'chalk'
import { acquireOta, discoverOta } from './signedOta'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
    chmodSync,
    copyFileSync,
    existsSync,
    lstatSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { APP_VERSION } from '@berry/protocol/buildInfo'
import type { UpgradeRunnerResponse } from '@berry/protocol'
import { readRunnerState, type RunnerLocallyPersistedState } from '@/persistence'
import { getBerryRunnerProcessIdentity } from '@/utils/process'
import { configuration } from '@/configuration'
import { readRunnerInstallation, requestDesktopUpdate, withRunnerUpdate } from './installation'
import { repairDarwinUpgradeSignature, strictVerifyDarwinBinary } from './darwinUpgradeSignature'
import { triggerRunnerHandoff } from '@/runner/controlClient'

/**
 * `berry-bot runner upgrade`, `berry-bot runner rollback`, and remote
 * `upgrade-runner` RPC — the supported way to move an installed runner between
 * releases, with SHA-256 verification, atomic symlink-safe swap, local Darwin
 * signing preservation, retry/mirror resilience, and rollback.
 *
 * When a verified target is already installed on disk and only the process
 * hand-off is outstanding (interrupted switch, still-running old build), a
 * repeated request for the same signed target resumes the hand-off instead of
 * downloading and replacing the binary again. `--check` never writes;
 * `--force`, rollback and unsigned local `--asset` packages stay on their own
 * reinstall paths and never resume from the pending evidence.
 */

export const RELEASE_REPO = process.env.BERRY_UPDATE_REPO?.trim() || 'miuiadmin/berry-bot'
const RELEASE_API_BASE = `https://api.github.com/repos/${RELEASE_REPO}/releases`
const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504])

export type RunnerUpgradeOptions = {
    check?: boolean
    asset?: string
    version?: string
    restart?: boolean
    force?: boolean
    quiet?: boolean
    mirror?: string
    /**
     * The hub this runner is connected to, when the caller knows it: OTA
     * downloads then lead through the hub's GitHub proxy, so a machine with
     * no GitHub reach still updates. The direct release remains in the race.
     */
    hubEntry?: string
    /** Fires once when real install work (download and swap) for a target begins; a resumed hand-off never installs, so it never fires. */
    onProgress?: (phase: 'installing', targetVersion: string) => void
}

export type RunnerRollbackOptions = {
    version?: string
    restart?: boolean
    quiet?: boolean
}

type ReleaseAsset = { name: string; browser_download_url: string; size?: number }
type ReleasePayload = {
    tag_name?: string
    draft?: boolean
    prerelease?: boolean
    assets?: ReleaseAsset[]
}

/** The release-asset suffix for this machine, or null where no build is published. */
export function runnerTargetName(platform: string = process.platform, arch: string = process.arch): string | null {
    if (platform === 'darwin') return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64'
    if (platform === 'linux') return arch === 'arm64' ? 'linux-arm64' : 'linux-x64-baseline'
    if (platform === 'win32') return 'windows-x64'
    return null
}

export function runnerAssetName(target: string, version: string): string {
    return `berry-bot-${target}-${version}.tar.gz`
}

function sha256(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex')
}

function binaryName(platform: string = process.platform): string {
    return platform === 'win32' ? 'berry-bot.exe' : 'berry-bot'
}

/**
 * Rewrite GitHub release/API URLs onto an optional mirror base URL
 * (`BERRY_UPDATE_MIRROR` or `--mirror`). When mirror ends with `/` or is a
 * prefix proxy (e.g. `https://ghproxy.example.com`), `https://github.com/...`
 * becomes `<mirror>/https://github.com/...` unless `<mirror>` explicitly
 * targets `github.com` or `api.github.com`.
 */
export function rewriteMirrorUrl(url: string, mirror?: string): string {
    const raw = (mirror ?? process.env.BERRY_UPDATE_MIRROR ?? '').trim().replace(/\/+$/, '')
    if (!raw) return url
    if (url.startsWith(`${raw}/`)) return url
    return `${raw}/${url}`
}

/**
 * The real installed executable path when running as a compiled binary.
 * Resolves symlinks (so an alias like `hapi -> berry-bot` still points at the
 * file whose mtime the running runner watches) so atomic replacement updates
 * the actual file.
 */
export function installedBinaryPath(): string | null {
    const compiled = (process.argv[1] ?? '').startsWith('/$bunfs/')
    if (!compiled) return null
    try {
        return realpathSync(process.execPath)
    } catch {
        return process.execPath
    }
}

/**
 * Move a pre-rename install (`…/hapi`) to the canonical name (`…/berry-bot`) beside it and keep `hapi` as a relative
 * symlink, so the old launchd plist / guard scripts / open sessions that spell `hapi` keep resolving while every
 * future upgrade, backup and receipt is written under `berry-bot`. Idempotent and fail-open: any surprise (both names
 * present, rename refused, readonly dir) leaves the old path working exactly as before instead of breaking an upgrade.
 */
export function migrateLegacyInstalledBinary(installed: string | null): string | null {
    if (!installed) return null
    const name = basename(installed)
    if (!/^hapi(\.exe)?$/i.test(name)) return installed
    const dir = dirname(installed)
    const canonicalName = binaryName()
    const canonical = join(dir, canonicalName)
    try {
        const stat = lstatSync(installed)
        if (!stat.isFile()) return installed
        if (existsSync(canonical)) return installed
        renameSync(installed, canonical)
        if (process.platform !== 'win32') {
            try {
                // Relative link: the install stays valid if its directory moves (i.e. a Homebrew relocation).
                symlinkSync(canonicalName, installed)
            } catch {
                try { renameSync(canonical, installed) } catch { /* keep the canonical copy if the rename back fails */ }
                return existsSync(installed) ? installed : canonical
            }
        }
        return canonical
    } catch {
        return installed
    }
}

async function fetchWithRetry(
    url: string,
    init: RequestInit & { timeoutMs: number },
    mirror?: string
): Promise<Response> {
    const targetUrl = rewriteMirrorUrl(url, mirror)
    let lastError: unknown
    const maxAttempts = 3
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const response = await fetch(targetUrl, {
                ...init,
                signal: AbortSignal.timeout(init.timeoutMs),
            })
            if (response.ok) return response
            if (!RETRYABLE_HTTP_STATUS.has(response.status) || attempt === maxAttempts) {
                throw new Error(`${targetUrl} answered ${response.status}`)
            }
            lastError = new Error(`${targetUrl} answered ${response.status}`)
        } catch (error) {
            lastError = error
            if (attempt === maxAttempts) break
        }
        const delayMs = attempt * 1_500 + Math.floor(Math.random() * 400)
        await new Promise(resolve => setTimeout(resolve, delayMs))
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

async function fetchText(url: string, accept = 'application/vnd.github+json', mirror?: string): Promise<string> {
    const response = await fetchWithRetry(url, {
        headers: { accept, 'user-agent': `berry-bot/${APP_VERSION}` },
        timeoutMs: 30_000,
    }, mirror)
    return response.text()
}

async function fetchBytes(url: string, mirror?: string): Promise<Uint8Array> {
    const response = await fetchWithRetry(url, {
        redirect: 'follow',
        headers: { 'user-agent': `berry-bot/${APP_VERSION}` },
        timeoutMs: 300_000,
    }, mirror)
    return new Uint8Array(await response.arrayBuffer())
}

async function fetchRelease(requestedVersion?: string, mirror?: string): Promise<ReleasePayload> {
    if (!requestedVersion) {
        return JSON.parse(await fetchText(`${RELEASE_API_BASE}/latest`, 'application/vnd.github+json', mirror)) as ReleasePayload
    }
    const normalized = requestedVersion.replace(/^v/, '')
    try {
        return JSON.parse(await fetchText(`${RELEASE_API_BASE}/tags/${encodeURIComponent(normalized)}`, 'application/vnd.github+json', mirror)) as ReleasePayload
    } catch {
        return JSON.parse(await fetchText(`${RELEASE_API_BASE}/tags/${encodeURIComponent(`v${normalized}`)}`, 'application/vnd.github+json', mirror)) as ReleasePayload
    }
}

/** Semver ordering for the parts a release tag carries; anything unparsable is older. */
export function isNewer(candidate: string, current: string): boolean {
    const parse = (version: string) => {
        const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version.trim())
        return match ? { parts: match.slice(1, 4).map(Number), pre: match[4] ?? null } : null
    }
    const a = parse(candidate)
    const b = parse(current)
    if (!a) return false
    if (!b) return true
    for (let i = 0; i < 3; i++) {
        if (a.parts[i]! !== b.parts[i]!) return a.parts[i]! > b.parts[i]!
    }
    if (a.pre === b.pre) return false
    if (a.pre === null) return true
    if (b.pre === null) return false
    return a.pre > b.pre
}

/** `<sha256>  <file>` lines, the shape `sha256sum` writes next to every release. */
export function checksumOf(checksums: string, file: string): string | null {
    for (const line of checksums.split('\n')) {
        const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/.exec(line.trim())
        if (match && match[2] === file) return match[1]
    }
    return null
}

/**
 * Resolve the extracted runner executable inside `dir`. Prefers the canonical
 * `berry-bot` / `berry-bot.exe` name, and falls back to a single `berry-bot-*`
 * binary if an archive carried a target-suffixed filename.
 */
export function findExtractedBinary(dir: string, platform: string = process.platform): string | null {
    const canonical = join(dir, binaryName(platform))
    if (existsSync(canonical)) return canonical
    const candidates = readdirSync(dir)
        .filter(name => name.startsWith('berry-bot-') && !name.endsWith('.tar.gz') && !name.endsWith('.sha256'))
        .map(name => join(dir, name))
        .filter(path => {
            try { return statSync(path).isFile() } catch { return false }
        })
    return candidates.length === 1 ? candidates[0]! : null
}

function extract(archive: string, into: string): string {
    const result = spawnSync('tar', ['-xzf', archive, '-C', into], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`tar failed: ${(result.stderr || result.stdout || '').trim()}`)
    const binary = findExtractedBinary(into)
    if (!binary) throw new Error(`${basename(archive)} does not carry ${binaryName()}`)
    if (process.platform === 'darwin') {
        spawnSync('xattr', ['-d', 'com.apple.quarantine', binary], { encoding: 'utf8' })
    }
    if (process.platform !== 'win32') {
        chmodSync(binary, 0o755)
    }
    return binary
}

function answersVersion(binary: string, expectedVersion?: string): string | null {
    const result = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 60_000 })
    if (result.status !== 0) return null
    const text = `${result.stdout}${result.stderr}`
    const match = /version:\s*([^\s(]+)/.exec(text)
    const reported = match?.[1] ?? null
    if (!reported) return null
    if (expectedVersion && reported !== expectedVersion) return null
    return reported
}

/**
 * Repair the staged binary's Darwin code signature so it carries the
 * installed runner's identity — `Identifier=` and, when the install has one,
 * the formal `Authority=` (e.g. hapi-runner-signer) — and passes
 * `codesign --verify --strict`. Bun-compiled release binaries arrive as
 * `Identifier=a.out` adhoc with a linker-signed signature that fails strict
 * verification, which would drop the installed identity. Adhoc installs are
 * re-signed adhoc with the installed identifier. Throws on failure so the
 * caller aborts before the installed binary is overwritten.
 */
function preserveLocalDarwinSignature(staged: string, installed: string): void {
    if (process.platform !== 'darwin') return
    const repair = repairDarwinUpgradeSignature(staged, installed)
    if (!repair.ok) {
        throw new Error(`Darwin signature repair failed for ${staged}: ${repair.message}`)
    }
}

/** Swap `staged` into `installed` atomically; never installs a Darwin binary that fails strict signature verification. */
export function replaceInstalledBinary(staged: string, installed: string): void {
    const next = `${installed}.next-${process.pid}`
    copyFileSync(staged, next)
    try {
        preserveLocalDarwinSignature(next, installed)
        if (process.platform === 'darwin') {
            const verification = strictVerifyDarwinBinary(next)
            if (!verification.ok) {
                throw new Error(
                    `refusing to replace ${installed}: ${next} failed strict code-signature verification (${verification.message})`
                )
            }
        }
    } catch (error) {
        try { rmSync(next, { force: true }) } catch { /* best-effort cleanup */ }
        throw error
    }
    if (process.platform !== 'win32') {
        chmodSync(next, 0o755)
        renameSync(next, installed)
        return
    }
    try {
        renameSync(next, installed)
    } catch {
        const displaced = `${installed}.old-${process.pid}`
        if (existsSync(displaced)) rmSync(displaced, { force: true })
        renameSync(installed, displaced)
        try {
            renameSync(next, installed)
        } catch (error) {
            try { renameSync(displaced, installed) } catch { /* best-effort restore */ }
            throw error
        }
        try { rmSync(displaced, { force: true }) } catch { /* cleaned on next run */ }
    }
}

function cleanupStaleUpgradeLeftovers(installed: string): void {
    const dir = dirname(installed)
    const base = basename(installed)
    try {
        for (const entry of readdirSync(dir)) {
            if (entry.startsWith(`${base}.next-`) || entry.startsWith(`${base}.old-`)) {
                rmSync(join(dir, entry), { force: true })
            }
        }
    } catch {
        // Non-fatal cleanup
    }
}

/**
 * List `<installed>.bak-<version>` backup files ordered newest version first. Backups a pre-rename install (`hapi`)
 * wrote beside the binary stay listed, so rolling back across the rename still finds them.
 */
export function listAvailableBackups(installed: string): Array<{ version: string; path: string }> {
    const dir = dirname(installed)
    const base = basename(installed)
    const prefixes = [...new Set([`${base}.bak-`, 'berry-bot.bak-', 'berry-bot.exe.bak-', 'hapi.bak-', 'hapi.exe.bak-'])]
    const backups: Array<{ version: string; path: string }> = []
    try {
        for (const entry of readdirSync(dir)) {
            const prefix = prefixes.find((candidate) => entry.startsWith(candidate))
            if (!prefix) continue
            const version = entry.slice(prefix.length)
            const fullPath = join(dir, entry)
            try {
                if (version && statSync(fullPath).isFile()) {
                    backups.push({ version, path: fullPath })
                }
            } catch {
                // ignore unreadable entry
            }
        }
    } catch {
        return []
    }
    return backups.sort((a, b) => (isNewer(a.version, b.version) ? -1 : isNewer(b.version, a.version) ? 1 : 0))
}

/**
 * Durable evidence that a verified OTA target is already installed on disk and
 * only the process hand-off is outstanding. Written only after the archive
 * matched its published digest and the replaced binary answered `--version`;
 * consulted before any download so a repeated request for the same target
 * resumes the hand-off instead of downloading, extracting and swapping the
 * binary (and its backup) again. The record pins the install identity, the
 * exact installed path, and the exact installed bytes — a re-signed release,
 * a moved path, a different machine scope or any byte change on disk misses,
 * and the full verify-and-install path runs again.
 */
const upgradeEvidenceSchema = z.object({
    format: z.literal(1),
    version: z.string().min(1).max(96),
    assetName: z.string().min(1).max(256),
    assetSha256: z.string().regex(/^[a-f0-9]{64}$/),
    installedPath: z.string().min(1),
    installedSha256: z.string().regex(/^[a-f0-9]{64}$/),
    scope: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    installedAt: z.number().int().positive(),
}).strict()
export type RunnerUpgradeEvidence = z.infer<typeof upgradeEvidenceSchema>

/** What a candidate request knows about the target it wants installed. */
export type PendingInstallProbe = {
    version: string
    assetName: string
    assetSha256: string
    installedPath: string
    scope: string | null
}

const upgradeEvidencePath = () => `${configuration.runnerStateFile}.upgrade.json`

export function readUpgradeEvidence(): RunnerUpgradeEvidence | null {
    try {
        const path = upgradeEvidencePath()
        if (!existsSync(path)) return null
        return upgradeEvidenceSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
    } catch {
        return null
    }
}

export function writeUpgradeEvidence(input: Omit<RunnerUpgradeEvidence, 'format' | 'installedAt'>): RunnerUpgradeEvidence {
    const record = upgradeEvidenceSchema.parse({ ...input, format: 1, installedAt: Date.now() })
    const path = upgradeEvidencePath()
    const tmp = `${path}.${randomUUID()}`
    try {
        writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: 'wx', flush: true })
        renameSync(tmp, path)
    } finally {
        rmSync(tmp, { force: true })
    }
    return record
}

export function clearUpgradeEvidence(): void {
    try {
        rmSync(upgradeEvidencePath(), { force: true })
    } catch {
        // best-effort: a stale record is inert anyway because the byte check fails
    }
}

function currentInstallScope(): string | null {
    try {
        return readRunnerInstallation()?.scope ?? null
    } catch {
        return null
    }
}

/**
 * True when the persisted evidence and the live disk state agree that the
 * probed verified target is the installed binary: same install identity, same
 * path, same published digest, and the exact bytes that were verified when it
 * was installed. Bytes only — the resumed path never executes the binary.
 */
export function findPendingInstall(probe: PendingInstallProbe): RunnerUpgradeEvidence | null {
    const evidence = readUpgradeEvidence()
    if (!evidence) return null
    if (evidence.version !== probe.version || evidence.assetName !== probe.assetName
        || evidence.assetSha256 !== probe.assetSha256 || evidence.installedPath !== probe.installedPath
        || evidence.scope !== probe.scope) return null
    try {
        return sha256(readFileSync(probe.installedPath)) === evidence.installedSha256 ? evidence : null
    } catch {
        return null
    }
}

export type InflightUpgradeState = {
    kind: 'check' | 'install'
    asset: boolean
    requestedVersion: string | null
    targetVersion: string | null
}

const normalizeRequestedVersion = (version: string | undefined): string | null => version?.replace(/^v/, '') || null

/** The latest signed release version, or null when it cannot be resolved right now. */
async function resolveLatestOtaVersion(hubEntry?: string): Promise<string | null> {
    if (RELEASE_REPO !== 'miuiadmin/berry-bot') return null
    try {
        return (await discoverOta(undefined, undefined, undefined, hubEntry)).version
    } catch {
        return null
    }
}

/**
 * Whether a request arriving while another upgrade is already running in this
 * process is for the same target — a manual and an automatic request overlapping
 * on the old process — and should therefore share the in-flight outcome instead
 * of erroring or queuing a second download. `--check`, `--asset` and `--force`
 * never join: they keep their own scopes.
 */
export async function joinsInflightUpgrade(
    active: InflightUpgradeState | null,
    options: RunnerUpgradeOptions,
    resolveLatest: () => Promise<string | null> = resolveLatestOtaVersion
): Promise<boolean> {
    if (!active || active.kind === 'check' || active.asset) return false
    if (options.check || options.asset || options.force) return false
    const latest = async (): Promise<string | null> => {
        try {
            return await resolveLatest()
        } catch {
            return null
        }
    }
    const requested = normalizeRequestedVersion(options.version)
    if (requested !== null) {
        if (requested === active.requestedVersion || requested === active.targetVersion) return true
        if (active.requestedVersion === null && active.targetVersion === null) {
            const resolved = await latest()
            return resolved !== null && requested === resolved
        }
        return false
    }
    if (active.requestedVersion === null) return true
    if (active.targetVersion !== null) {
        const resolved = await latest()
        return resolved !== null && resolved === active.targetVersion
    }
    const resolved = await latest()
    return resolved !== null && resolved === active.requestedVersion
}

type InflightUpgrade = InflightUpgradeState & { task: Promise<UpgradeRunnerResponse> }
let activeUpgrade: InflightUpgrade | null = null

/** @internal test-only: drop the in-flight guard so a failed test cannot poison the next one. */
export function resetInflightUpgradeForTests(): void {
    activeUpgrade = null
}

async function waitForHandoff(previous: RunnerLocallyPersistedState, version: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        const state = await readRunnerState().catch(() => null)
        if (state && state.pid !== previous.pid && state.startedWithCliVersion === version
            && previous.startedWithMachineId && state.startedWithMachineId === previous.startedWithMachineId
            && state.startedWithApiUrl === previous.startedWithApiUrl
            && getBerryRunnerProcessIdentity(state.pid) === 'runner'
            && existsSync(configuration.runnerLockFile)
            && readFileSync(configuration.runnerLockFile, 'utf8').trim() === String(state.pid)) return true
        await new Promise(resolve => setTimeout(resolve, 500))
    }
    return false
}

async function performRunnerUpgradeImpl(options: RunnerUpgradeOptions = {}, inflight?: InflightUpgrade): Promise<UpgradeRunnerResponse> {
    const log = (line: string) => {
        if (!options.quiet) console.log(line)
    }
    const target = runnerTargetName()
    if (!target) {
        return {
            status: 'error',
            currentVersion: APP_VERSION,
            message: `no runner build is published for ${process.platform}/${process.arch}`,
        }
    }
    const wantsLater = (candidate: string) => options.force || isNewer(candidate, APP_VERSION)

    const official = RELEASE_REPO === 'miuiadmin/berry-bot' && !options.asset
    const manifest = official ? await discoverOta(options.version, undefined, undefined, options.hubEntry) : undefined
    if (options.check) {
        const latest = manifest?.version ?? ((await fetchRelease(options.version, options.mirror)).tag_name ?? '').replace(/^v/, '')
        log(`installed: ${APP_VERSION}`)
        log(`published: ${latest || 'unknown'} (${target})`)
        if (latest && isNewer(latest, APP_VERSION)) {
            // Read-only: report an already-installed target that is waiting for the hand-off,
            // but never write, clear or resume anything from `--check`.
            const installed = installedBinaryPath()
            const pending = installed && manifest
                ? findPendingInstall({
                    version: latest,
                    assetName: runnerAssetName(target, latest),
                    assetSha256: manifest.assets[runnerAssetName(target, latest)]?.sha256 ?? '',
                    installedPath: installed,
                    scope: currentInstallScope(),
                })
                : null
            if (pending) {
                log(`${latest} is already installed on disk; waiting for the runner hand-off`)
                return {
                    status: 'check',
                    currentVersion: APP_VERSION,
                    targetVersion: latest,
                    message: `Update available: ${APP_VERSION} -> ${latest}; ${latest} is already installed, hand-off pending`,
                }
            }
            log(`run \`berry-bot runner upgrade\` to install ${latest}`)
            return {
                status: 'check',
                currentVersion: APP_VERSION,
                targetVersion: latest,
                message: `Update available: ${APP_VERSION} -> ${latest}`,
            }
        }
        if (latest) log('already at or ahead of the published release')
        return {
            status: 'check',
            currentVersion: APP_VERSION,
            ...(latest ? { targetVersion: latest } : {}),
            message: latest ? `Already at ${APP_VERSION} (published: ${latest})` : `Installed: ${APP_VERSION}`,
        }
    }

    let version = options.version?.replace(/^v/, '') ?? ''
    let archiveName: string
    let checksums = ''
    let loadArchive: () => Promise<Uint8Array>
    // Only digest-verified remote OTA installs record pending-hand-off evidence; a
    // local `--asset` package has no publisher signature and never resumes.
    let evidenceEligible = false

    if (options.asset) {
        archiveName = basename(options.asset)
        loadArchive = () => Promise.resolve(new Uint8Array(readFileSync(options.asset!)))
        const beside = join(options.asset, '..', 'checksums.sha256')
        if (existsSync(beside)) checksums = readFileSync(beside, 'utf8')
        if (!version) {
            const match = /-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tar\.gz$/.exec(archiveName)
            version = match?.[1] ?? ''
        }
        if (!version) {
            return {
                status: 'error',
                currentVersion: APP_VERSION,
                message: `cannot tell which version ${archiveName} is; pass --version`,
            }
        }
        if (inflight) inflight.targetVersion = version
    } else if (manifest) {
        version = manifest.version
        if (inflight) inflight.targetVersion = version
        if (isNewer(APP_VERSION, version) || !wantsLater(version)) {
            const message = `Installed ${APP_VERSION}; signed release ${version} does not require an upgrade`
            log(message)
            return { status: 'up-to-date', currentVersion: APP_VERSION, targetVersion: version, message }
        }
        archiveName = runnerAssetName(target, version)
        const signed = manifest.assets[archiveName]!
        const explicitMirror = options.mirror ?? process.env.BERRY_UPDATE_MIRROR
        if (explicitMirror) {
            const url = `https://github.com/${RELEASE_REPO}/releases/download/v${version}/${archiveName}`
            const { downloadVerifiedOta } = await import('./otaDownload')
            loadArchive = () => downloadVerifiedOta(rewriteMirrorUrl(url, explicitMirror), signed, { timeoutMs: 120000 })
        } else {
            loadArchive = () => acquireOta(manifest, archiveName, undefined, undefined, options.hubEntry)
        }
        checksums = `${signed.sha256}  ${archiveName}`
        evidenceEligible = true
    } else {
        const release = await fetchRelease(options.version, options.mirror)
        if (release.draft || release.prerelease) {
            return {
                status: 'error',
                currentVersion: APP_VERSION,
                message: 'the target release is a draft or prerelease; nothing to install',
            }
        }
        version = options.version?.replace(/^v/, '') || (release.tag_name ?? '').replace(/^v/, '')
        if (!version) {
            return {
                status: 'error',
                currentVersion: APP_VERSION,
                message: 'the target release has no version tag',
            }
        }
        if (inflight) inflight.targetVersion = version
        if (!wantsLater(version)) {
            const msg = `${APP_VERSION} is not older than ${version}; nothing to do (use --force to reinstall ${version})`
            log(msg)
            return {
                status: 'up-to-date',
                currentVersion: APP_VERSION,
                targetVersion: version,
                message: msg,
            }
        }
        const wanted = runnerAssetName(target, version)
        const assets = release.assets ?? []
        const found = assets.find(asset => asset.name === wanted)
        const sums = assets.find(asset => asset.name === 'checksums.sha256')
        if (!found || !sums) {
            return {
                status: 'error',
                currentVersion: APP_VERSION,
                targetVersion: version,
                message: `${wanted} or its checksums.sha256 is not in release ${release.tag_name}`,
            }
        }
        // Checksums first: an already-installed target is recognised without the archive download.
        checksums = await fetchText(sums.browser_download_url, 'text/plain', options.mirror)
        archiveName = wanted
        loadArchive = () => fetchBytes(found.browser_download_url, options.mirror)
        evidenceEligible = true
    }

    if (!wantsLater(version)) {
        const msg = `${APP_VERSION} is not older than ${version}; nothing to do (use --force to reinstall ${version})`
        log(msg)
        return {
            status: 'up-to-date',
            currentVersion: APP_VERSION,
            targetVersion: version,
            message: msg,
        }
    }
    if (!checksums.trim()) {
        return {
            status: 'error',
            currentVersion: APP_VERSION,
            targetVersion: version,
            message: 'no checksums.sha256 to verify the download against; refusing to install',
        }
    }
    const expected = checksumOf(checksums, archiveName)
    if (!expected) {
        return {
            status: 'error',
            currentVersion: APP_VERSION,
            targetVersion: version,
            message: `${archiveName} is not listed in checksums.sha256; refusing to install`,
        }
    }

    // An install from before the rename (`…/hapi`) converges here: the real file becomes `berry-bot`, `hapi` a
    // relative symlink to it, and this upgrade (backup, replace, receipt) is written under the canonical path.
    const installed = migrateLegacyInstalledBinary(installedBinaryPath())
    if (!installed) {
        return {
            status: 'error',
            currentVersion: APP_VERSION,
            targetVersion: version,
            message: 'this is not a compiled berry-bot; upgrade the package that installed it instead',
        }
    }

    // The verified target may already be on disk with only the process hand-off
    // outstanding (interrupted switch). Matching evidence — same install identity,
    // same path, same published digest, same bytes — resumes that hand-off without
    // downloading, extracting, swapping or touching the previous backup again.
    // `--force` deliberately reinstalls instead of resuming.
    if (evidenceEligible && !options.force) {
        const pending = findPendingInstall({
            version,
            assetName: archiveName,
            assetSha256: expected,
            installedPath: installed,
            scope: currentInstallScope(),
        })
        if (pending) {
            log(`✓ ${version} is already installed at ${installed} (verified ${expected.slice(0, 12)}…); resuming the hand-off`)
            return completeRunnerUpgrade(options, log, version)
        }
    }

    options.onProgress?.('installing', version)
    const archive = await loadArchive()
    const actual = sha256(archive)
    if (actual !== expected) {
        return {
            status: 'error',
            currentVersion: APP_VERSION,
            targetVersion: version,
            message: `checksum mismatch for ${archiveName}: ${actual} != ${expected}`,
        }
    }
    log(`✓ ${archiveName} verified (${expected.slice(0, 12)}…)`)

    const work = mkdtempSync(join(tmpdir(), 'berry-runner-upgrade-'))
    try {
        const file = join(work, archiveName)
        writeFileSync(file, archive)
        const staged = extract(file, work)
        preserveLocalDarwinSignature(staged, installed)
        if (!answersVersion(staged, version)) {
            return {
                status: 'error',
                currentVersion: APP_VERSION,
                targetVersion: version,
                message: `${archiveName} does not answer \`--version\` with ${version}`,
            }
        }
        log(`✓ ${basename(staged)} answers version ${version}`)

        const backup = `${installed}.bak-${APP_VERSION}`
        if (!existsSync(backup)) copyFileSync(installed, backup)
        cleanupStaleUpgradeLeftovers(installed)
        replaceInstalledBinary(staged, installed)

        if (!answersVersion(installed, version)) {
            let restored = false
            try {
                replaceInstalledBinary(backup, installed)
                restored = !!answersVersion(installed, APP_VERSION)
            } catch {
                // Keep backup intact so manual recovery stays possible.
            }
            return {
                status: 'error',
                currentVersion: APP_VERSION,
                targetVersion: version,
                message: restored ? `the new binary could not start; restored ${backup}` : `Rollback unverified; inspect ${backup}`,
            }
        }
        log(`✓ installed ${installed} (previous kept at ${backup})`)
        if (evidenceEligible) {
            try {
                // Recorded only after the replaced binary answered `--version`, so the
                // bytes on disk are the verified target; the hash is taken after the
                // Darwin signature repair, so a re-signed install still matches itself.
                writeUpgradeEvidence({
                    version,
                    assetName: archiveName,
                    assetSha256: expected,
                    installedPath: installed,
                    installedSha256: sha256(readFileSync(installed)),
                    scope: currentInstallScope(),
                })
            } catch {
                // The install is already verified; losing the journal only costs a future re-download.
            }
        }
    } finally {
        rmSync(work, { recursive: true, force: true })
    }

    return completeRunnerUpgrade(options, log, version)
}

/**
 * Everything after the target is verified on disk: restart deferral, runner
 * detection, and the original hand-off trigger. Shared by the fresh-install
 * path and the resumed pending-hand-off path so both behave identically.
 */
async function completeRunnerUpgrade(
    options: RunnerUpgradeOptions,
    log: (line: string) => void,
    version: string
): Promise<UpgradeRunnerResponse> {
    if (options.restart === false) {
        log('Restart the runner to use it: berry-bot runner start')
        return {
            status: 'upgraded', phase: 'installed',
            currentVersion: APP_VERSION,
            targetVersion: version,
            message: `Installed ${version}; restart or handoff pending`,
        }
    }

    const state = await readRunnerState().catch(() => null)
    if (!state?.pid) {
        log(`No runner is running; \`berry-bot runner start\` will use ${version}.`)
        return {
            status: 'upgraded', phase: 'installed',
            currentVersion: APP_VERSION,
            targetVersion: version,
            handoffTriggered: false,
            message: `Installed ${version}; no runner running`,
        }
    }

    log(`Handing over running runner (pid ${state.pid}) to ${version}…`)
    const handoffStatus = await triggerRunnerHandoff().catch(() => 'unsupported' as const)
    const handedOver = await waitForHandoff(state, version, handoffStatus === 'started' ? 45_000 : 120_000)
    if (handedOver) {
        log(chalk.green(`✓ runner is now ${version}`))
        return {
            status: 'upgraded', phase: 'pending',
            currentVersion: APP_VERSION,
            targetVersion: version,
            handoffTriggered: true,
            message: `Runner ${version} owns the service lock; session verification pending`,
        }
    }
    if (!options.quiet) {
        console.error(
            chalk.yellow('!'),
            'the running runner has not handed over yet. It retries on its heartbeat; sessions stay alive. ' +
                'Check `berry-bot runner status`, or run `berry-bot runner start` in a maintenance window.'
        )
    }
    return {
        status: 'upgraded', phase: 'pending',
        currentVersion: APP_VERSION,
        targetVersion: version,
        handoffTriggered: handoffStatus === 'started',
        message: `Installed ${version}; runner handoff still in progress`,
    }
}

async function dispatchRunnerUpgrade(options: RunnerUpgradeOptions, inflight: InflightUpgrade): Promise<UpgradeRunnerResponse> {
    if (options.check) return performRunnerUpgradeImpl(options, inflight)
    if (!options.asset && !options.mirror) {
        const id = await requestDesktopUpdate(options.version?.replace(/^v/, ''))
        // Legacy clients interpret 'upgraded' as permission to restart. Never signal it for queued work.
        if (id) return { status: 'check', phase: 'pending', currentVersion: APP_VERSION,
            handoffTriggered: false, message: `Desktop coordinator update requested (${id}); verification pending` }
    }
    return withRunnerUpdate('headless', () => performRunnerUpgradeImpl(options, inflight))
}

export async function performRunnerUpgrade(options: RunnerUpgradeOptions = {}): Promise<UpgradeRunnerResponse> {
    const active = activeUpgrade
    if (active) {
        const join = await joinsInflightUpgrade(active, options)
        if (activeUpgrade === active) {
            if (join) return active.task
            return { status: 'error', currentVersion: APP_VERSION, message: 'Another runner update is in progress' }
        }
        // The in-flight task finished while targets were compared; a fresh dispatch
        // now picks up the on-disk evidence instead of re-downloading.
    }
    const inflight: InflightUpgrade = {
        kind: options.check ? 'check' : 'install',
        asset: options.asset !== undefined,
        requestedVersion: normalizeRequestedVersion(options.version),
        targetVersion: null,
        // Replaced synchronously below, before any caller can observe the record.
        task: Promise.resolve({ status: 'error', currentVersion: APP_VERSION, message: 'upgrade task not started' }),
    }
    const task = dispatchRunnerUpgrade(options, inflight).catch((error): UpgradeRunnerResponse => ({
        status: 'error',
        currentVersion: APP_VERSION,
        ...(options.version ? { targetVersion: options.version.replace(/^v/, '') } : {}),
        message: error instanceof Error ? error.message : String(error),
    }))
    inflight.task = task
    activeUpgrade = inflight
    try {
        return await task
    } finally {
        if (activeUpgrade === inflight) activeUpgrade = null
    }
}

export async function runRunnerUpgrade(options: RunnerUpgradeOptions = {}): Promise<void> {
    const result = await performRunnerUpgrade(options)
    if (result.status === 'check' && result.phase === 'pending') console.log(result.message)
    if (result.status === 'error') {
        console.error(chalk.red('Error:'), result.message)
        process.exit(1)
    }
}

export async function runRunnerRollback(options: RunnerRollbackOptions = {}): Promise<void> {
    return withRunnerUpdate('headless', () => rollbackInstalledRunner(options))
}

async function rollbackInstalledRunner(options: RunnerRollbackOptions): Promise<void> {
    const log = (line: string) => {
        if (!options.quiet) console.log(line)
    }
    const installed = migrateLegacyInstalledBinary(installedBinaryPath())
    if (!installed) {
        console.error(chalk.red('Error:'), 'this is not a compiled berry-bot; rollback requires a compiled binary installation')
        process.exit(1)
    }
    const backups = listAvailableBackups(installed)
    if (backups.length === 0) {
        console.error(chalk.red('Error:'), `no backup binaries found beside ${installed}`)
        process.exit(1)
    }
    const requested = options.version?.replace(/^v/, '')
    const chosen = requested
        ? backups.find(b => b.version === requested)
        : backups.find(b => b.version !== APP_VERSION) ?? backups[0]
    if (!chosen) {
        console.error(
            chalk.red('Error:'),
            `backup for version ${requested} not found (available: ${backups.map(b => b.version).join(', ')})`
        )
        process.exit(1)
    }
    const verifiedVersion = answersVersion(chosen.path)
    if (!verifiedVersion) {
        console.error(chalk.red('Error:'), `backup ${chosen.path} failed \`--version\` health check`)
        process.exit(1)
    }
    cleanupStaleUpgradeLeftovers(installed)
    const backup = `${installed}.bak-${APP_VERSION}`
    if (!existsSync(backup)) copyFileSync(installed, backup)
    replaceInstalledBinary(chosen.path, installed)
    if (!answersVersion(installed, verifiedVersion)) throw new Error(`Rollback verification failed; inspect ${backup}`)
    // The disk no longer holds the recorded pending target; drop its claim too.
    clearUpgradeEvidence()
    log(`✓ rolled back ${installed} to ${verifiedVersion} (from ${chosen.path})`)

    if (options.restart === false) {
        log('Restart the runner to use it: berry-bot runner start')
        return
    }
    const state = await readRunnerState().catch(() => null)
    if (!state?.pid) {
        log(`No runner is running; \`berry-bot runner start\` will use ${verifiedVersion}.`)
        return
    }
    log(`Handing over running runner (pid ${state.pid}) to ${verifiedVersion}…`)
    const handoffStatus = await triggerRunnerHandoff().catch(() => 'unsupported' as const)
    const handedOver = await waitForHandoff(state, verifiedVersion, handoffStatus === 'started' ? 45_000 : 120_000)
    if (handedOver) {
        log(chalk.green(`✓ runner is now ${verifiedVersion}`))
    } else {
        console.error(chalk.yellow('!'), 'the running runner has not handed over yet; check `berry-bot runner status`.')
    }
}
