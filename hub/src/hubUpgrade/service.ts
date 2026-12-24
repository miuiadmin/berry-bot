/**
 * The Core's own upgrade: asked for, planned, and handed to a detached
 * executor (2026-12-16, "two upgrade modes").
 *
 * `idle` — the default — keeps every conversation running and stages the swap
 * for the first quiet window: no open turns, no agent waiting on the user,
 * three checks in a row. `forced` stops the busy conversations first, through
 * the same stop path a user presses, then swaps at once. Both end in the same
 * executor, whose receipt is the only voice that may say the upgrade happened.
 *
 * The target comes from the signed OTA manifest — the same trust root the
 * runners install from — and the staged binary is re-checked against its
 * digest by the executor, so nothing unsiged can reach the service's path.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { APP_VERSION } from '@berry/protocol/buildInfo'
import {
    GITHUB_HOST,
    otaManifestDownloadPath,
    otaReleaseDownloadPath,
    otaAssetNameForThisProcess,
    parseOta,
    type OtaManifest,
} from '@berry/protocol/otaManifest'
import type { HubUpgradePhase, HubUpgradeRequest, HubUpgradeStatus, UpgradeMode } from '@berry/protocol/apiTypes'
import { isNewerVersion } from '../sync/agentReleaseVersion'
import type { Store } from '../store'
import type { HubUpgradePlan, HubUpgradeRunMode } from './executor'

export type { HubUpgradePlan }

const MANIFEST_LIMIT = 16_384
const ASSET_LIMIT = 512 * 1024 * 1024
const QUIET_POLLS_REQUIRED = 3
const QUIET_POLL_INTERVAL_MS = 5_000
const FORCED_DRAIN_TIMEOUT_MS = 60_000
const FORCED_DRAIN_POLL_MS = 2_000

export interface HubUpgradeServiceOptions {
    dataDir: string
    /** The database file the executor backs up; defaults to `berry.db` beside `dataDir`. */
    databasePath?: string
    publicBaseUrl: string
    healthUrl: string
    binaryPath: string
    serviceName: string
    gateFile: string | null
    store: Store
    /** Stops one session the way a user's stop does; resolves even when the stop is refused. */
    abortSession: (sessionId: string) => Promise<void>
    log?: (message: string) => void
    fetch?: typeof fetch
    /** Runs the executor detached from this hub process (systemd-run, or a detached spawn). */
    launchExecutor?: (binaryPath: string, planPath: string) => Promise<void>
    /** Trust root override for tests: the production key unless a test signs its own manifest. */
    manifestKey?: string
    /** How often the idle waiter looks for a quiet window; tests shrink it. */
    quietPollIntervalMs?: number
    /** How often the forced drain watches the turns it stopped; tests shrink it. */
    forcedDrainPollMs?: number
}

export type HubUpgradeStartResult =
    | { type: 'accepted'; status: HubUpgradeStatus }
    | { type: 'refused'; code: 'busy' | 'no_target' | 'not_newer' | 'already_running'; message: string }

interface RunningState {
    mode: UpgradeMode
    targetVersion: string | null
    phase: HubUpgradePhase
    startedAt: number
    updatedAt: number
    message: string
    quietPolls: number
    timer: ReturnType<typeof setInterval> | null
}

export class HubUpgradeService {
    private readonly opts: Required<Omit<HubUpgradeServiceOptions, 'gateFile' | 'launchExecutor' | 'fetch' | 'manifestKey' | 'quietPollIntervalMs' | 'forcedDrainPollMs'>> & {
        gateFile: string | null
        launchExecutor: NonNullable<HubUpgradeServiceOptions['launchExecutor']>
        fetch: typeof fetch
        manifestKey?: string
        quietPollIntervalMs: number
        forcedDrainPollMs: number
    }
    private running: RunningState | null = null
    private readonly upgradeDir: string

    constructor(options: HubUpgradeServiceOptions) {
        this.opts = {
            ...options,
            databasePath: options.databasePath ?? join(options.dataDir, 'berry.db'),
            log: options.log ?? ((message) => { console.log(`[hub-upgrade] ${message}`) }),
            fetch: options.fetch ?? fetch,
            launchExecutor: options.launchExecutor ?? defaultLaunchExecutor,
            manifestKey: options.manifestKey,
            quietPollIntervalMs: Math.max(50, options.quietPollIntervalMs ?? QUIET_POLL_INTERVAL_MS),
            forcedDrainPollMs: Math.max(1, options.forcedDrainPollMs ?? FORCED_DRAIN_POLL_MS),
        }
        this.upgradeDir = join(options.dataDir, 'hub-upgrade')
    }

    /** One upgrade at a time; a second is refused with the first one's phase. */
    get inFlight(): boolean {
        return this.running !== null
    }

    async check(request: HubUpgradeRequest): Promise<{ currentVersion: string; targetVersion: string | null; message: string }> {
        const manifest = await this.discoverManifest(request.version)
        if (!manifest) {
            return { currentVersion: APP_VERSION, targetVersion: null, message: 'No verified OTA manifest was reachable' }
        }
        return {
            currentVersion: APP_VERSION,
            targetVersion: manifest.version,
            message: isNewerVersion(manifest.version, APP_VERSION)
                ? `A newer release ${manifest.version} is available`
                : `${APP_VERSION} is current`,
        }
    }

    async start(request: HubUpgradeRequest): Promise<HubUpgradeStartResult> {
        if (this.running) {
            return { type: 'refused', code: 'already_running', message: `An upgrade is already ${this.running.phase}` }
        }
        const manifest = await this.discoverManifest(request.version)
        if (!manifest) {
            return { type: 'refused', code: 'no_target', message: 'No verified OTA manifest was reachable; nothing started' }
        }
        if (!isNewerVersion(manifest.version, APP_VERSION) && request.mode !== 'forced') {
            return { type: 'refused', code: 'not_newer', message: `${APP_VERSION} is not older than ${manifest.version}` }
        }
        const mode: HubUpgradeRunMode = request.mode === 'forced' ? 'forced' : 'idle'
        const workload = this.opts.store.turns.conversationWorkload()
        this.running = {
            mode,
            targetVersion: manifest.version,
            phase: mode === 'forced' ? 'stopping' : 'waiting_idle',
            startedAt: Date.now(),
            updatedAt: Date.now(),
            message: mode === 'forced'
                ? `Stopping ${workload.openTurns} open turn(s) and ${workload.pendingRequests} pending request(s), then switching`
                : `Waiting for a quiet window (${workload.openTurns} open turn(s), ${workload.pendingRequests} pending request(s))`,
            quietPolls: 0,
            timer: null,
        }
        if (mode === 'idle') {
            this.running.timer = setInterval(() => { void this.idlePoll() }, this.opts.quietPollIntervalMs)
            this.running.timer.unref?.()
        } else {
            void this.forcedRun()
        }
        const accepted = this.liveStatus()
        if (!accepted) {
            return { type: 'refused', code: 'busy', message: 'The upgrade vanished before it could be reported' }
        }
        return { type: 'accepted', status: accepted }
    }

    /** Cancels a waiting idle upgrade; a forced one is already past deciding. */
    cancel(): boolean {
        const running = this.running
        if (!running || running.mode !== 'idle' || running.phase !== 'waiting_idle') return false
        if (running.timer) clearInterval(running.timer)
        this.running = null
        this.opts.log('idle upgrade cancelled')
        return true
    }

    status(): HubUpgradeStatus {
        const live = this.liveStatus()
        if (live) return live
        const receipt = this.readReceipt()
        if (receipt) {
            return {
                phase: receipt.phase === 'done' ? 'done' : receipt.phase === 'rolled_back' ? 'rolled_back' : 'failed',
                mode: receipt.mode,
                currentVersion: APP_VERSION,
                targetVersion: receipt.targetVersion,
                startedAt: receipt.startedAt,
                updatedAt: receipt.finishedAt,
                message: receipt.message,
            }
        }
        const statusFile = this.readStatusFile()
        if (statusFile) return statusFile
        return {
            phase: 'idle',
            mode: 'idle',
            currentVersion: APP_VERSION,
            targetVersion: null,
            startedAt: 0,
            updatedAt: 0,
            message: 'No upgrade has run',
        }
    }

    private liveStatus(): HubUpgradeStatus | null {
        const running = this.running
        if (!running) return null
        return {
            phase: running.phase,
            mode: running.mode,
            currentVersion: APP_VERSION,
            targetVersion: running.targetVersion,
            startedAt: running.startedAt,
            updatedAt: running.updatedAt,
            message: running.message,
        }
    }

    private readReceipt(): { phase: string; mode: 'idle' | 'forced'; targetVersion: string; startedAt: number; finishedAt: number; message: string } | null {
        try {
            const path = join(this.upgradeDir, 'last-receipt.json')
            if (!existsSync(path)) return null
            return JSON.parse(readFileSync(path, 'utf8'))
        } catch {
            return null
        }
    }

    private readStatusFile(): HubUpgradeStatus | null {
        try {
            const path = join(this.upgradeDir, 'status.json')
            if (!existsSync(path)) return null
            const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<HubUpgradeStatus>
            if (typeof raw.phase !== 'string') return null
            return {
                phase: raw.phase as HubUpgradePhase,
                mode: raw.mode === 'forced' ? 'forced' : 'idle',
                currentVersion: raw.currentVersion ?? APP_VERSION,
                targetVersion: raw.targetVersion ?? null,
                startedAt: raw.startedAt ?? 0,
                updatedAt: raw.updatedAt ?? 0,
                message: raw.message ?? 'The executor is switching the Core',
            }
        } catch {
            return null
        }
    }

    private async idlePoll(): Promise<void> {
        const running = this.running
        if (!running || running.mode !== 'idle' || running.phase !== 'waiting_idle') return
        const workload = this.opts.store.turns.conversationWorkload()
        running.updatedAt = Date.now()
        if (workload.openTurns > 0 || workload.pendingRequests > 0) {
            running.quietPolls = 0
            running.message = `Waiting for a quiet window (${workload.openTurns} open turn(s), ${workload.pendingRequests} pending request(s))`
            return
        }
        running.quietPolls += 1
        if (running.quietPolls < QUIET_POLLS_REQUIRED) {
            running.message = `Quiet so far (${running.quietPolls}/${QUIET_POLLS_REQUIRED})`
            return
        }
        if (running.timer) clearInterval(running.timer)
        await this.stageAndLaunch(running)
    }

    private async forcedRun(): Promise<void> {
        const running = this.running
        if (!running) return
        try {
            const stopped: string[] = []
            for (const sessionId of this.opts.store.turns.busySessionIds()) {
                try {
                    await this.opts.abortSession(sessionId)
                    stopped.push(sessionId)
                } catch (error) {
                    this.opts.log(`stopping ${sessionId} was refused: ${String(error)}`)
                }
            }
            running.message = `Stopped ${stopped.length} conversation(s); waiting for their turns to close`
            running.updatedAt = Date.now()

            const deadline = Date.now() + FORCED_DRAIN_TIMEOUT_MS
            let workload = this.opts.store.turns.conversationWorkload()
            while (workload.openTurns > 0 && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, this.opts.forcedDrainPollMs))
                workload = this.opts.store.turns.conversationWorkload()
            }
            // Pending requests that survived (an agent still waiting on the user
            // of a session that could not be stopped) do not block a forced
            // upgrade — the operator chose interruption; the receipt says what
            // was left open.
            running.message = workload.openTurns > 0
                ? `Turns still open after the drain window; switching anyway (${workload.openTurns} left)`
                : 'Conversations stopped; switching now'
            running.updatedAt = Date.now()
            await this.stageAndLaunch(running)
        } catch (error) {
            running.phase = 'failed'
            running.message = `Forced upgrade could not be carried out: ${String(error)}`
            running.updatedAt = Date.now()
            const failed = running
            this.running = null
            this.opts.log(failed.message)
        }
    }

    private async stageAndLaunch(running: RunningState): Promise<void> {
        if (!running.targetVersion) return
        try {
            running.phase = 'downloading'
            running.message = `Downloading and verifying ${running.targetVersion}`
            running.updatedAt = Date.now()
            const manifest = await this.discoverManifest(running.targetVersion)
            if (!manifest) throw new Error('the signed manifest is no longer reachable')
            const assetName = otaAssetNameForThisProcess(manifest.version)
            const asset = manifest.assets[assetName]
            if (!asset) throw new Error(`the release has no asset for this platform (${assetName})`)
            // The Core is by definition the side with GitHub reach (it is the
            // side machines proxy through); it stages straight from the release.
            const archive = await this.fetchAll(`${GITHUB_HOST}${otaReleaseDownloadPath(manifest.version, assetName)}`, asset.size)
            if (createHash('sha256').update(archive).digest('hex') !== asset.sha256) {
                throw new Error('the downloaded archive does not match its signed digest')
            }
            running.phase = 'verifying'
            running.message = 'Extracting and checking the new Core binary'
            running.updatedAt = Date.now()
            const binary = extractTarEntry(archive, 'berry-bot')
            if (!binary || binary.length === 0) throw new Error('the archive has no Core binary')

            const staging = join(this.upgradeDir, 'staging')
            mkdirSync(staging, { recursive: true })
            rmSync(join(staging, 'berry-bot'), { force: true })
            const assetPath = join(staging, 'berry-bot')
            writeFileSync(assetPath, binary, { mode: 0o755 })
            chmodSync(assetPath, 0o755)
            const binarySha = createHash('sha256').update(binary).digest('hex')
            const plan: HubUpgradePlan = {
                targetVersion: manifest.version,
                currentVersion: APP_VERSION,
                mode: running.mode,
                dataDir: this.opts.dataDir,
                databasePath: this.opts.databasePath,
                assetPath,
                sha256: binarySha,
                binaryPath: this.opts.binaryPath,
                serviceName: this.opts.serviceName,
                healthUrl: this.opts.healthUrl,
                gateFile: this.opts.gateFile,
                publicBaseUrl: this.opts.publicBaseUrl,
                startedAt: running.startedAt,
            }
            const planPath = join(staging, 'plan.json')
            writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n', { mode: 0o600 })
            running.phase = 'switching'
            running.message = 'Handing the swap to the detached executor; the Core will restart'
            running.updatedAt = Date.now()
            await this.opts.launchExecutor(this.opts.binaryPath, planPath)
            this.opts.log(`executor launched for ${manifest.version} (${running.mode} mode)`)
            // The executor stops the hub within seconds; this state stays as the
            // last thing the status endpoint said before it went down.
        } catch (error) {
            running.phase = 'failed'
            running.message = `Staging the upgrade failed: ${String(error)}`
            running.updatedAt = Date.now()
            this.opts.log(running.message)
            this.running = null
        }
    }

    private async discoverManifest(requested?: string): Promise<OtaManifest | null> {
        const version = requested?.replace(/^v/, '')
        const paths = [otaManifestDownloadPath(version), version ? undefined : otaManifestDownloadPath()].filter((x): x is string => x !== undefined)
        const urls = paths.map(p => `${GITHUB_HOST}${p}`)
        const results: OtaManifest[] = []
        for (const url of urls) {
            try {
                const text = (await this.fetchAll(url, MANIFEST_LIMIT)).toString()
                results.push(parseOta(text, version, this.opts.manifestKey))
            } catch { /* the other origin gets to answer */ }
        }
        if (!results.length) return null
        return results.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }))[0]!
    }

    private async fetchAll(url: string, limit: number): Promise<Buffer> {
        const response = await this.opts.fetch(url, { signal: AbortSignal.timeout(120_000), credentials: 'omit' })
        if (!response.ok || !response.body) throw new Error(`fetching ${url} answered ${response.status}`)
        const chunks: Buffer[] = []
        let total = 0
        const reader = response.body.getReader()
        try {
            for (;;) {
                const { done, value } = await reader.read()
                if (done) break
                total += value.byteLength
                if (total > limit) throw new Error('oversized response')
                chunks.push(Buffer.from(value))
            }
        } finally {
            void reader.cancel().catch(() => { /* already done or failed */ })
        }
        return Buffer.concat(chunks)
    }
}

async function defaultLaunchExecutor(binaryPath: string, planPath: string): Promise<void> {
    const unit = `berry-hub-upgrade-${Date.now()}`
    const systemd = spawn('systemd-run', ['--quiet', '--collect', `--unit=${unit}`, binaryPath, 'hub-upgrade-exec', planPath], { stdio: 'ignore' })
    const code = await new Promise<number>((resolve) => {
        systemd.on('error', () => resolve(1))
        systemd.on('close', (exit) => resolve(exit ?? 1))
    })
    if (code === 0) return
    // No systemd (a developer machine, a container): a detached child that
    // survives this hub's exit is still a correct executor.
    const child = spawn(binaryPath, ['hub-upgrade-exec', planPath], { detached: true, stdio: 'ignore' })
    child.unref()
}

/** Minimal ustar read: one named regular file out of the archive, nothing else. */
function extractTarEntry(gzip: Buffer, name: string): Buffer | null {
    let tar: Buffer
    try {
        tar = gunzipSync(gzip)
    } catch {
        return null
    }
    let offset = 0
    while (offset + 512 <= tar.length) {
        const header = tar.subarray(offset, offset + 512)
        const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
        const typeFlag = header[156]
        const sizeText = header.subarray(124, 136).toString('utf8').replace(/[\0 ]/g, '')
        const size = parseInt(sizeText, 8)
        if (!Number.isFinite(size) || size < 0) return null
        offset += 512
        if (typeFlag === 0 || typeFlag === 48) {
            if (rawName === name || rawName === `./${name}`) {
                if (offset + size > tar.length) return null
                return tar.subarray(offset, offset + size)
            }
        }
        offset += Math.ceil(size / 512) * 512
    }
    return null
}
