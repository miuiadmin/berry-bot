import chalk from 'chalk'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { APP_VERSION } from '@berry/protocol/buildInfo'
import { readRunnerState } from '@/persistence'

/**
 * `berry-bot runner upgrade` — the supported way to move an installed runner to
 * another release, and the only one that can be undone.
 *
 * What it does, in this order, and never out of it:
 *   1. resolve the release and the asset for this platform (or take `--asset`);
 *   2. download it beside the running binary, never over it;
 *   3. verify the release's own SHA-256, then that the extracted binary answers
 *      `--version` with the release it claims;
 *   4. keep the binary being replaced (`<path>.bak-<current>`), write the new one
 *      to a sibling temp name, and `rename(2)` it into place — a half-written file
 *      is never the running path;
 *   5. let the running runner notice the changed binary and hand itself over
 *      (the mtime handoff in `run.ts`): no session is killed here. If no runner is
 *      running, nothing needs restarting.
 *
 * If any step before 4 fails, the installation is untouched. If the new binary
 * stops answering after 4, the previous one is put back.
 */

export const RELEASE_REPO = process.env.BERRY_UPDATE_REPO?.trim() || 'miuiadmin/berry-bot'
const RELEASE_API = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`
const DOWNLOAD_BASE = `https://github.com/${RELEASE_REPO}/releases/download`

export type RunnerUpgradeOptions = {
    check?: boolean
    asset?: string
    version?: string
    restart?: boolean
    force?: boolean
}

type ReleaseAsset = { name: string; browser_download_url: string; size?: number }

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

/** The installed binary this process runs from, when it is a compiled build. */
export function installedBinaryPath(): string | null {
    const compiled = (process.argv[1] ?? '').startsWith('/$bunfs/')
    return compiled ? process.execPath : null
}

async function fetchText(url: string): Promise<string> {
    const response = await fetch(url, { headers: { accept: 'application/vnd.github+json' } })
    if (!response.ok) throw new Error(`${url} answered ${response.status}`)
    return response.text()
}

async function fetchBytes(url: string): Promise<Uint8Array> {
    const response = await fetch(url, { redirect: 'follow' })
    if (!response.ok) throw new Error(`${url} answered ${response.status}`)
    return new Uint8Array(await response.arrayBuffer())
}

/** `<sha256>  <file>` lines, the shape `sha256sum` writes next to every release. */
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
    // A prerelease sorts before the release it leads to.
    if (a.pre === b.pre) return false
    if (a.pre === null) return true
    if (b.pre === null) return false
    return a.pre > b.pre
}

export function checksumOf(checksums: string, file: string): string | null {
    for (const line of checksums.split('\n')) {
        const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/.exec(line.trim())
        if (match && match[2] === file) return match[1]
    }
    return null
}

function extract(archive: string, into: string): string {
    const result = spawnSync('tar', ['-xzf', archive, '-C', into], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`tar failed: ${(result.stderr || result.stdout || '').trim()}`)
    const binary = join(into, binaryName())
    if (!existsSync(binary)) throw new Error(`${basename(archive)} does not carry ${binaryName()}`)
    return binary
}

function answersVersion(binary: string, version: string): boolean {
    const result = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 60_000 })
    if (result.status !== 0) return false
    return `${result.stdout}${result.stderr}`.includes(`version: ${version}`)
}

async function waitForHandoff(previousPid: number, version: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        const state = await readRunnerState().catch(() => null)
        if (state && state.pid !== previousPid && state.startedWithCliVersion === version) return true
        await new Promise(resolve => setTimeout(resolve, 1_000))
    }
    return false
}

export async function runRunnerUpgrade(options: RunnerUpgradeOptions = {}): Promise<void> {
    const target = runnerTargetName()
    if (!target) {
        console.error(chalk.red('Error:'), `no runner build is published for ${process.platform}/${process.arch}`)
        process.exit(1)
    }
    // Never move backwards by accident: a hub on a newer build than the latest
    // published release must not be "upgraded" down to it.
    const wantsLater = (candidate: string) => options.force || isNewer(candidate, APP_VERSION)

    if (options.check) {
        const release = JSON.parse(await fetchText(RELEASE_API)) as { tag_name?: string }
        const latest = (release.tag_name ?? '').replace(/^v/, '')
        console.log(`installed: ${APP_VERSION}`)
        console.log(`published: ${latest || 'unknown'} (${target})`)
        if (latest && isNewer(latest, APP_VERSION)) console.log(`run \`berry-bot runner upgrade\` to install ${latest}`)
        else if (latest) console.log('already at or ahead of the published release')
        return
    }

    let version = options.version?.replace(/^v/, '') ?? ''
    let archive: Uint8Array
    let archiveName: string
    let checksums = ''

    if (options.asset) {
        archiveName = basename(options.asset)
        archive = new Uint8Array(readFileSync(options.asset))
        // A local asset may sit beside its release's checksums file.
        const beside = join(options.asset, '..', 'checksums.sha256')
        if (existsSync(beside)) checksums = readFileSync(beside, 'utf8')
        if (!version) {
            const match = /-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tar\.gz$/.exec(archiveName)
            version = match?.[1] ?? ''
        }
        if (!version) {
            console.error(chalk.red('Error:'), `cannot tell which version ${archiveName} is; pass --version`)
            process.exit(1)
        }
    } else {
        const release = JSON.parse(await fetchText(RELEASE_API)) as {
            tag_name?: string
            draft?: boolean
            prerelease?: boolean
            assets?: ReleaseAsset[]
        }
        if (release.draft || release.prerelease) {
            console.error(chalk.red('Error:'), 'the latest release is a draft or prerelease; nothing to install')
            process.exit(1)
        }
        version = options.version?.replace(/^v/, '') || (release.tag_name ?? '').replace(/^v/, '')
        if (!version) {
            console.error(chalk.red('Error:'), 'the latest release has no version tag')
            process.exit(1)
        }
        const wanted = runnerAssetName(target, version)
        const assets = release.assets ?? []
        const found = assets.find(asset => asset.name === wanted)
        const sums = assets.find(asset => asset.name === 'checksums.sha256')
        if (!found || !sums) {
            console.error(chalk.red('Error:'), `${wanted} or its checksums.sha256 is not in release ${release.tag_name}`)
            process.exit(1)
        }
        archive = await fetchBytes(found.browser_download_url)
        checksums = await fetchText(sums.browser_download_url)
        archiveName = wanted
    }

    if (!wantsLater(version)) {
        console.log(`${APP_VERSION} is not older than ${version}; nothing to do (use --force to reinstall ${version})`)
        return
    }
    if (!checksums.trim()) {
        console.error(chalk.red('Error:'), 'no checksums.sha256 to verify the download against; refusing to install')
        process.exit(1)
    }
    const expected = checksumOf(checksums, archiveName)
    if (!expected) {
        console.error(chalk.red('Error:'), `${archiveName} is not listed in checksums.sha256; refusing to install`)
        process.exit(1)
    }
    const actual = sha256(archive)
    if (actual !== expected) {
        console.error(chalk.red('Error:'), `checksum mismatch for ${archiveName}: ${actual} != ${expected}`)
        process.exit(1)
    }
    console.log(`✓ ${archiveName} verified (${expected.slice(0, 12)}…)`)

    const installed = installedBinaryPath()
    if (!installed) {
        console.error(chalk.red('Error:'), 'this is not a compiled berry-bot; upgrade the package that installed it instead')
        process.exit(1)
    }

    const work = mkdtempSync(join(tmpdir(), 'berry-runner-upgrade-'))
    let staged: string
    try {
        const file = join(work, archiveName)
        const { writeFileSync } = await import('node:fs')
        writeFileSync(file, archive)
        staged = extract(file, work)
        if (!answersVersion(staged, version)) {
            console.error(chalk.red('Error:'), `${archiveName} does not answer \`--version\` with ${version}`)
            process.exit(1)
        }
        console.log(`✓ ${basename(staged)} answers version ${version}`)

        const backup = `${installed}.bak-${APP_VERSION}`
        if (!existsSync(backup)) copyFileSync(installed, backup)
        const next = `${installed}.next-${process.pid}`
        copyFileSync(staged, next)
        chmodSync(next, 0o755)
        renameSync(next, installed)

        if (!answersVersion(installed, version)) {
            // Put the previous binary back before anything else notices.
            copyFileSync(backup, next)
            chmodSync(next, 0o755)
            renameSync(next, installed)
            console.error(chalk.red('Error:'), `the new binary could not start; restored ${backup}`)
            process.exit(1)
        }
        console.log(`✓ installed ${installed} (previous kept at ${backup})`)
    } finally {
        rmSync(work, { recursive: true, force: true })
    }

    if (options.restart === false) {
        console.log('Restart the runner to use it: berry-bot runner start')
        return
    }
    const state = await readRunnerState().catch(() => null)
    if (!state?.pid) {
        console.log(`No runner is running; \`berry-bot runner start\` will use ${version}.`)
        return
    }
    console.log(`Waiting for the running runner (pid ${state.pid}) to hand over to ${version}…`)
    const handedOver = await waitForHandoff(state.pid, version, 120_000)
    if (handedOver) {
        console.log(chalk.green(`✓ runner is now ${version}`))
        return
    }
    console.error(
        chalk.yellow('!'),
        'the running runner has not handed over yet. It retries on its heartbeat; sessions stay alive. ' +
            'Check `berry-bot runner status`, or run `berry-bot runner start` in a maintenance window.'
    )
}