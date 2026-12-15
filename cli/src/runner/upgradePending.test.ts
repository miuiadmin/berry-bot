import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { APP_VERSION } from '@berry/protocol/buildInfo'
import { configuration } from '@/configuration'
import { acquireOta, discoverOta } from './signedOta'
import {
    clearUpgradeEvidence,
    findPendingInstall,
    joinsInflightUpgrade,
    performRunnerUpgrade,
    readUpgradeEvidence,
    resetInflightUpgradeForTests,
    runnerAssetName,
    runnerTargetName,
    writeUpgradeEvidence,
    type PendingInstallProbe,
} from './upgrade'

// The OTA manifest and archive are faked; nothing here touches the network.
vi.mock('./signedOta', () => ({ discoverOta: vi.fn(), acquireOta: vi.fn() }))

const target = runnerTargetName()
const assetName = target ? runnerAssetName(target, '9.9.9') : 'berry-bot-unknown-9.9.9.tar.gz'
const digest = 'a'.repeat(64)
const manifest = { version: '9.9.9', assets: { [assetName]: { size: 2048, sha256: digest } } }

const originalStateFile = configuration.runnerStateFile
const originalArgv1 = process.argv[1]
let home: string
// `installedBinaryPath()` treats argv[1] under /$bunfs/ as a compiled install and
// resolves process.execPath, so the probe exercises the real executable's bytes.
let installedPath: string
let installedSha256: string

beforeAll(() => {
    installedPath = realpathSync(process.execPath)
    installedSha256 = createHash('sha256').update(readFileSync(installedPath)).digest('hex')
})

beforeEach(() => {
    vi.clearAllMocks()
    home = mkdtempSync(join(tmpdir(), 'runner-pending-'))
    Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.state.json'), configurable: true })
    vi.stubEnv('BERRY_AGENT_DISTRIBUTION', 'headless')
    process.argv[1] = '/$bunfs/berry-bot'
    vi.mocked(discoverOta).mockResolvedValue(manifest)
    vi.mocked(acquireOta).mockRejectedValue(new Error('download must not happen'))
})

afterEach(() => {
    process.argv[1] = originalArgv1
    Object.defineProperty(configuration, 'runnerStateFile', { value: originalStateFile, configurable: true })
    vi.unstubAllEnvs()
    resetInflightUpgradeForTests()
    rmSync(home, { recursive: true, force: true })
})

afterAll(() => {
    vi.restoreAllMocks()
})

function seedPendingInstall(overrides: Partial<Omit<Parameters<typeof writeUpgradeEvidence>[0], never>> = {}) {
    return writeUpgradeEvidence({
        version: '9.9.9',
        assetName,
        assetSha256: digest,
        installedPath,
        installedSha256,
        scope: null,
        ...overrides,
    })
}

function seedFileProbe(overrides: Partial<PendingInstallProbe> = {}): PendingInstallProbe {
    return {
        version: '0.2.10',
        assetName: 'berry-bot-darwin-arm64-0.2.10.tar.gz',
        assetSha256: 'c'.repeat(64),
        installedPath: join(home, 'binary'),
        scope: null,
        ...overrides,
    }
}

describe('installed-pending-handoff evidence', () => {
    it('round-trips a written record and clears it', () => {
        expect(readUpgradeEvidence()).toBeNull()
        const record = writeUpgradeEvidence({
            version: '0.2.10', assetName: 'a.tar.gz', assetSha256: 'a'.repeat(64),
            installedPath: '/bin/berry-bot', installedSha256: 'b'.repeat(64), scope: null,
        })
        expect(record.installedAt).toBeGreaterThan(0)
        expect(readUpgradeEvidence()).toEqual(record)
        clearUpgradeEvidence()
        expect(readUpgradeEvidence()).toBeNull()
    })

    it('keeps only the latest install and fails closed on corrupt or foreign records', () => {
        const path = `${configuration.runnerStateFile}.upgrade.json`
        writeUpgradeEvidence({
            version: '0.2.9', assetName: 'old.tar.gz', assetSha256: 'a'.repeat(64),
            installedPath: '/bin/berry-bot', installedSha256: 'b'.repeat(64), scope: null,
        })
        writeUpgradeEvidence({
            version: '0.2.10', assetName: 'new.tar.gz', assetSha256: 'c'.repeat(64),
            installedPath: '/bin/berry-bot', installedSha256: 'd'.repeat(64), scope: null,
        })
        expect(readUpgradeEvidence()).toMatchObject({ version: '0.2.10', assetName: 'new.tar.gz' })
        writeFileSync(path, '{')
        expect(readUpgradeEvidence()).toBeNull()
        writeFileSync(path, JSON.stringify({
            format: 2, version: '0.2.10', assetName: 'new.tar.gz', assetSha256: 'c'.repeat(64),
            installedPath: '/bin/berry-bot', installedSha256: 'd'.repeat(64), scope: null, installedAt: 1,
        }))
        expect(readUpgradeEvidence()).toBeNull()
        writeFileSync(path, JSON.stringify({
            format: 1, version: '0.2.10', assetName: 'new.tar.gz', assetSha256: 'not-hex',
            installedPath: '/bin/berry-bot', installedSha256: 'd'.repeat(64), scope: null, installedAt: 1,
        }))
        expect(readUpgradeEvidence()).toBeNull()
    })
})

describe('pending install matching', () => {
    it('matches a fully verified pending install by path, identity, digest and real bytes', () => {
        const probe = seedFileProbe()
        writeFileSync(probe.installedPath, 'installed bytes')
        writeUpgradeEvidence({
            version: probe.version, assetName: probe.assetName, assetSha256: probe.assetSha256,
            installedPath: probe.installedPath, scope: probe.scope,
            installedSha256: createHash('sha256').update('installed bytes').digest('hex'),
        })
        expect(findPendingInstall(probe)).toMatchObject({ version: probe.version })
    })

    it('rejects changed disk bytes, a removed binary and a missing record', () => {
        const probe = seedFileProbe()
        writeFileSync(probe.installedPath, 'installed bytes')
        const sha = createHash('sha256').update('installed bytes').digest('hex')
        const seed = () => writeUpgradeEvidence({
            version: probe.version, assetName: probe.assetName, assetSha256: probe.assetSha256,
            installedPath: probe.installedPath, scope: probe.scope, installedSha256: sha,
        })
        seed()
        writeFileSync(probe.installedPath, 'tampered bytes')
        expect(findPendingInstall(probe)).toBeNull()
        writeFileSync(probe.installedPath, 'installed bytes')
        expect(findPendingInstall(probe)).toMatchObject({ version: probe.version })
        rmSync(probe.installedPath)
        expect(findPendingInstall(probe)).toBeNull()
        clearUpgradeEvidence()
        expect(findPendingInstall(probe)).toBeNull()
    })

    it('rejects other versions, re-signed digests, moved paths and different installation identities', () => {
        const probe = seedFileProbe()
        writeFileSync(probe.installedPath, 'installed bytes')
        writeUpgradeEvidence({
            version: probe.version, assetName: probe.assetName, assetSha256: probe.assetSha256,
            installedPath: probe.installedPath, scope: probe.scope,
            installedSha256: createHash('sha256').update('installed bytes').digest('hex'),
        })
        expect(findPendingInstall(seedFileProbe({ version: '0.2.11' }))).toBeNull()
        expect(findPendingInstall(seedFileProbe({ assetSha256: 'd'.repeat(64) }))).toBeNull()
        expect(findPendingInstall(seedFileProbe({ assetName: 'berry-bot-darwin-arm64-0.2.11.tar.gz' }))).toBeNull()
        expect(findPendingInstall(seedFileProbe({ installedPath: join(home, 'moved') }))).toBeNull()
        expect(findPendingInstall(seedFileProbe({ scope: 'e'.repeat(64) }))).toBeNull()
    })

    it('ignores a corrupt evidence file instead of resuming from it', () => {
        const probe = seedFileProbe()
        writeFileSync(probe.installedPath, 'installed bytes')
        writeFileSync(`${configuration.runnerStateFile}.upgrade.json`, '{')
        expect(findPendingInstall(probe)).toBeNull()
    })
})

describe('in-flight same-target dedup', () => {
    const never = async (): Promise<string | null> => {
        throw new Error('latest must not be resolved here')
    }

    it('joins explicit and resolved same-target requests', async () => {
        const active = { kind: 'install' as const, asset: false, requestedVersion: '0.2.10', targetVersion: null }
        await expect(joinsInflightUpgrade(active, { version: '0.2.10' }, never)).resolves.toBe(true)
        await expect(joinsInflightUpgrade(active, { version: 'v0.2.10' }, never)).resolves.toBe(true)
        await expect(joinsInflightUpgrade(active, { version: '0.2.9' }, never)).resolves.toBe(false)
        const resolved = { kind: 'install' as const, asset: false, requestedVersion: null, targetVersion: '0.2.10' }
        await expect(joinsInflightUpgrade(resolved, { version: '0.2.10' }, never)).resolves.toBe(true)
        await expect(joinsInflightUpgrade(resolved, { version: '0.2.11' }, never)).resolves.toBe(false)
    })

    it('joins two latest-intent requests and resolves latest to compare with an explicit one', async () => {
        const latest = { kind: 'install' as const, asset: false, requestedVersion: null, targetVersion: null }
        await expect(joinsInflightUpgrade(latest, {}, never)).resolves.toBe(true)
        const explicit = { kind: 'install' as const, asset: false, requestedVersion: '0.2.10', targetVersion: null }
        await expect(joinsInflightUpgrade(explicit, {}, async () => '0.2.10')).resolves.toBe(true)
        await expect(joinsInflightUpgrade(explicit, {}, async () => '0.2.11')).resolves.toBe(false)
        await expect(joinsInflightUpgrade(explicit, {}, async () => null)).resolves.toBe(false)
        await expect(joinsInflightUpgrade(explicit, {}, async () => { throw new Error('offline') })).resolves.toBe(false)
        const explicitLatest = { kind: 'install' as const, asset: false, requestedVersion: null, targetVersion: '0.2.10' }
        await expect(joinsInflightUpgrade(explicitLatest, { version: '0.2.10' }, never)).resolves.toBe(true)
    })

    it('keeps checks, local assets, forced reinstalls and in-flight checks or assets out of the dedup', async () => {
        const active = { kind: 'install' as const, asset: false, requestedVersion: '0.2.10', targetVersion: null }
        await expect(joinsInflightUpgrade(active, { check: true, version: '0.2.10' }, never)).resolves.toBe(false)
        await expect(joinsInflightUpgrade(active, { asset: '/tmp/a.tar.gz', version: '0.2.10' }, never)).resolves.toBe(false)
        await expect(joinsInflightUpgrade(active, { force: true, version: '0.2.10' }, never)).resolves.toBe(false)
        const checking = { kind: 'check' as const, asset: false, requestedVersion: '0.2.10', targetVersion: null }
        await expect(joinsInflightUpgrade(checking, { version: '0.2.10' }, never)).resolves.toBe(false)
        const assetTask = { kind: 'install' as const, asset: true, requestedVersion: null, targetVersion: null }
        await expect(joinsInflightUpgrade(assetTask, {}, never)).resolves.toBe(false)
        await expect(joinsInflightUpgrade(null, { version: '0.2.10' }, never)).resolves.toBe(false)
    })
})

describe('performRunnerUpgrade pending resume', () => {
    it('resumes a matching pending install without downloading, reinstalling or rewriting evidence', async () => {
        seedPendingInstall()
        const before = readFileSync(`${configuration.runnerStateFile}.upgrade.json`, 'utf8')
        const onProgress = vi.fn()
        const result = await performRunnerUpgrade({ version: '9.9.9', quiet: true, onProgress })
        expect(result).toEqual({
            status: 'upgraded', phase: 'installed',
            currentVersion: APP_VERSION, targetVersion: '9.9.9',
            handoffTriggered: false,
            message: 'Installed 9.9.9; no runner running',
        })
        expect(acquireOta).not.toHaveBeenCalled()
        expect(onProgress).not.toHaveBeenCalled()
        expect(readFileSync(`${configuration.runnerStateFile}.upgrade.json`, 'utf8')).toBe(before)
    })

    it('answers a restart-deferred (RPC-shaped) resume with the installed phase', async () => {
        seedPendingInstall()
        const result = await performRunnerUpgrade({ version: '9.9.9', restart: false, quiet: true })
        expect(result).toEqual({
            status: 'upgraded', phase: 'installed',
            currentVersion: APP_VERSION, targetVersion: '9.9.9',
            message: 'Installed 9.9.9; restart or handoff pending',
        })
        expect(acquireOta).not.toHaveBeenCalled()
    })

    it('stays idempotent across repeated same-target requests', async () => {
        seedPendingInstall()
        const first = await performRunnerUpgrade({ version: '9.9.9', quiet: true })
        const second = await performRunnerUpgrade({ version: '9.9.9', quiet: true })
        expect(second).toEqual(first)
        expect(acquireOta).not.toHaveBeenCalled()
    })

    it('resumes for a latest-intent request as well', async () => {
        seedPendingInstall()
        const result = await performRunnerUpgrade({ quiet: true })
        expect(result).toMatchObject({ status: 'upgraded', targetVersion: '9.9.9' })
        expect(acquireOta).not.toHaveBeenCalled()
    })

    it('shares one outcome when manual and automatic requests overlap on the same target', async () => {
        seedPendingInstall()
        let release!: (value: typeof manifest) => void
        const gate = new Promise<typeof manifest>(resolve => { release = resolve })
        vi.mocked(discoverOta).mockImplementation(async () => {
            await gate
            return manifest
        })
        const automatic = performRunnerUpgrade({ version: '9.9.9', quiet: true })
        const manual = performRunnerUpgrade({ quiet: true })
        release(manifest)
        const [auto, manualResult] = await Promise.all([automatic, manual])
        expect(manualResult).toEqual(auto)
        expect(auto).toMatchObject({ status: 'upgraded', targetVersion: '9.9.9' })
        expect(acquireOta).not.toHaveBeenCalled()
    })

    it('rejects a different target while one upgrade is in flight', async () => {
        let release!: (value: typeof manifest) => void
        const gate = new Promise<typeof manifest>(resolve => { release = resolve })
        vi.mocked(discoverOta).mockImplementation(async () => {
            await gate
            return manifest
        })
        seedPendingInstall()
        const first = performRunnerUpgrade({ version: '9.9.9', quiet: true })
        const second = await performRunnerUpgrade({ version: '9.9.8', quiet: true })
        expect(second).toEqual({ status: 'error', currentVersion: APP_VERSION, message: 'Another runner update is in progress' })
        release(manifest)
        await expect(first).resolves.toMatchObject({ status: 'upgraded', targetVersion: '9.9.9' })
    })

    it('reinstalls on --force instead of resuming and reports installing progress', async () => {
        seedPendingInstall()
        const onProgress = vi.fn()
        const result = await performRunnerUpgrade({ version: '9.9.9', force: true, quiet: true, onProgress })
        expect(onProgress).toHaveBeenCalledWith('installing', '9.9.9')
        expect(acquireOta).toHaveBeenCalledOnce()
        expect(result).toMatchObject({ status: 'error', message: 'download must not happen' })
    })

    it('falls back to the install path when the evidence is corrupt', async () => {
        writeFileSync(`${configuration.runnerStateFile}.upgrade.json`, '{')
        const result = await performRunnerUpgrade({ version: '9.9.9', quiet: true })
        expect(result).toMatchObject({ status: 'error' })
        expect(acquireOta).toHaveBeenCalledOnce()
    })

    it('falls back when the disk bytes no longer match the recorded install (corruption or rollback)', async () => {
        seedPendingInstall({ installedSha256: '0'.repeat(64) })
        const result = await performRunnerUpgrade({ version: '9.9.9', quiet: true })
        expect(result).toMatchObject({ status: 'error' })
        expect(acquireOta).toHaveBeenCalledOnce()
    })

    it('falls back when the pending evidence records another version or a re-signed digest', async () => {
        seedPendingInstall({ version: '9.9.8' })
        await expect(performRunnerUpgrade({ version: '9.9.9', quiet: true })).resolves.toMatchObject({ status: 'error' })
        expect(acquireOta).toHaveBeenCalledOnce()
        seedPendingInstall({ assetSha256: 'b'.repeat(64) })
        await expect(performRunnerUpgrade({ version: '9.9.9', quiet: true })).resolves.toMatchObject({ status: 'error' })
        expect(acquireOta).toHaveBeenCalledTimes(2)
    })

    it('keeps --check read-only while reporting the pending install', async () => {
        seedPendingInstall()
        const before = readFileSync(`${configuration.runnerStateFile}.upgrade.json`, 'utf8')
        const result = await performRunnerUpgrade({ check: true })
        expect(result).toMatchObject({ status: 'check', currentVersion: APP_VERSION, targetVersion: '9.9.9' })
        expect(result.message).toContain('already installed')
        expect(readFileSync(`${configuration.runnerStateFile}.upgrade.json`, 'utf8')).toBe(before)
        expect(acquireOta).not.toHaveBeenCalled()
        expect(readUpgradeEvidence()).not.toBeNull()
    })

    it('logs the resume instead of a download when not quiet', async () => {
        seedPendingInstall()
        const logged: string[] = []
        const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => { logged.push(line) })
        try {
            await performRunnerUpgrade({ version: '9.9.9' })
        } finally {
            spy.mockRestore()
        }
        expect(logged.some(line => line.includes('already installed at'))).toBe(true)
        expect(acquireOta).not.toHaveBeenCalled()
    })
})
