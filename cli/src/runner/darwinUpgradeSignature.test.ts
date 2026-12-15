import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
    decideDarwinSignatureRepair,
    inspectDarwinSignature,
    repairDarwinUpgradeSignature,
    strictVerifyDarwinBinary,
    type DarwinSignatureInfo,
} from './darwinUpgradeSignature'
import { replaceInstalledBinary } from './upgrade'

/**
 * Real codesign-backed tests for the Darwin upgrade-signature repair.
 *
 * The upstream fixture is produced exactly like a release binary: a fresh
 * `bun build --compile` artifact, which on darwin carries
 * `Identifier=a.out` + a linker-signed adhoc signature that fails
 * `codesign --verify --strict`. The "installed" fixtures mirror the fleet:
 * adhoc `com.berry.bot.runner` (old company machines) and the formal
 * `hapi-runner-signer` identity (machines whose keychain has it).
 */

const isDarwin = process.platform === 'darwin'
const FORMAL_IDENTITY = 'hapi-runner-signer'

const hasFormalIdentity = (() => {
    if (!isDarwin) return false
    const found = spawnSync('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })
    return `${found.stdout ?? ''}${found.stderr ?? ''}`.includes(`"${FORMAL_IDENTITY}"`)
})()

const dirs: string[] = []
function trackedDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'berry-darwin-sig-'))
    dirs.push(dir)
    return dir
}

function codesign(args: string[]): void {
    const result = spawnSync('/usr/bin/codesign', args, { encoding: 'utf8', timeout: 60_000 })
    expect(result.status, `codesign ${args.join(' ')} failed: ${result.stderr ?? result.stdout}`).toBe(0)
}

function cdhashOf(path: string): string {
    const probe = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', path], { encoding: 'utf8', timeout: 15_000 })
    return /^CDHash=(.+)$/m.exec(`${probe.stdout ?? ''}\n${probe.stderr ?? ''}`)?.[1]?.trim() ?? '<none>'
}

function sha256File(path: string): string {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
}

describe.skipIf(!isDarwin)('darwin upgrade signature repair', () => {
    let upstreamArtifact: string
    let installedAdhoc: string
    let installedFormal: string | null = null

    beforeAll(() => {
        const dir = trackedDir()
        upstreamArtifact = join(dir, 'berry-bot')
        const entry = join(dir, 'entry.ts')
        writeFileSync(entry, 'console.log("berry-runner-fixture")\n')
        const build = spawnSync('bun', ['build', '--compile', '--outfile', upstreamArtifact, entry], {
            encoding: 'utf8',
            timeout: 120_000,
        })
        expect(build.status, `bun build --compile fixture failed: ${build.stderr ?? build.stdout}`).toBe(0)

        installedAdhoc = join(dir, 'installed-adhoc')
        copyFileSync(upstreamArtifact, installedAdhoc)
        codesign(['--force', '--sign', '-', '--identifier', 'com.berry.bot.runner', installedAdhoc])

        if (hasFormalIdentity) {
            installedFormal = join(dir, 'installed-formal')
            copyFileSync(upstreamArtifact, installedFormal)
            codesign(['--force', '--sign', FORMAL_IDENTITY, '--identifier', 'com.berry.bot.runner', installedFormal])
        }
    })

    afterAll(() => {
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('reproduces the bun --compile upstream artifact: a.out adhoc that fails strict verification', () => {
        const info = inspectDarwinSignature(upstreamArtifact)
        expect(info?.identifier).toBe('a.out')
        expect(info?.adhoc).toBe(true)
        expect(info?.authority).toBeNull()
        expect(strictVerifyDarwinBinary(upstreamArtifact).ok).toBe(false)
    })

    it('reads the installed fleet identities', () => {
        const adhoc = inspectDarwinSignature(installedAdhoc)
        expect(adhoc?.identifier).toBe('com.berry.bot.runner')
        expect(adhoc?.adhoc).toBe(true)
        expect(adhoc?.authority).toBeNull()
        expect(strictVerifyDarwinBinary(installedAdhoc).ok).toBe(true)
    })

    it('repairs the staged binary to the installed adhoc identifier and passes strict verification', () => {
        const staged = join(trackedDir(), 'berry-bot')
        copyFileSync(upstreamArtifact, staged)

        const repair = repairDarwinUpgradeSignature(staged, installedAdhoc)
        expect(repair.ok).toBe(true)
        if (repair.ok) expect(repair.action).toBe('resigned-adhoc')

        const info = inspectDarwinSignature(staged)
        expect(info?.identifier).toBe('com.berry.bot.runner')
        expect(info?.adhoc).toBe(true)
        expect(strictVerifyDarwinBinary(staged).ok).toBe(true)

        // Real verification: the repaired binary still executes.
        const run = spawnSync(staged, [], { encoding: 'utf8', timeout: 30_000 })
        expect(run.status).toBe(0)
        expect(`${run.stdout}${run.stderr}`).toContain('berry-runner-fixture')
    })

    it('repairs a binary whose signature was invalidated after signing', () => {
        const staged = join(trackedDir(), 'berry-bot')
        copyFileSync(upstreamArtifact, staged)
        // Flip one byte inside the hashed code pages: Mach-O stays intact,
        // the embedded signature no longer matches.
        const bytes = Buffer.from(readFileSync(staged))
        bytes[Math.floor(bytes.length * 0.4)] ^= 0xff
        writeFileSync(staged, bytes)
        expect(strictVerifyDarwinBinary(staged).ok).toBe(false)

        const repair = repairDarwinUpgradeSignature(staged, installedAdhoc)
        expect(repair.ok).toBe(true)
        expect(inspectDarwinSignature(staged)?.identifier).toBe('com.berry.bot.runner')
        expect(strictVerifyDarwinBinary(staged).ok).toBe(true)
    })

    it('leaves an already-matching signature untouched', () => {
        const staged = join(trackedDir(), 'berry-bot')
        copyFileSync(upstreamArtifact, staged)
        expect(repairDarwinUpgradeSignature(staged, installedAdhoc).ok).toBe(true)
        const before = cdhashOf(staged)

        const repair = repairDarwinUpgradeSignature(staged, installedAdhoc)
        expect(repair.ok && repair.action).toBe('preserved')
        expect(cdhashOf(staged)).toBe(before)
        expect(strictVerifyDarwinBinary(staged).ok).toBe(true)
    })

    it('fails closed when the installed signature is unreadable, leaving the staged binary untouched', () => {
        const dir = trackedDir()
        const installed = join(dir, 'unsigned-installed')
        writeFileSync(installed, 'not a mach-o\n')
        const staged = join(dir, 'berry-bot')
        copyFileSync(upstreamArtifact, staged)
        const before = cdhashOf(staged)

        const repair = repairDarwinUpgradeSignature(staged, installed)
        expect(repair.ok).toBe(false)
        if (!repair.ok) {
            expect(repair.action).toBe('failed')
            expect(repair.message).toMatch(/cannot read the code signature of the installed runner/)
        }
        // Fail closed means the staged binary is left exactly as it was.
        expect(cdhashOf(staged)).toBe(before)
        expect(strictVerifyDarwinBinary(staged).ok).toBe(false)
        expect(inspectDarwinSignature(staged)?.identifier).toBe('a.out')
    })

    it('fails closed when the install is neither adhoc nor carries a signing Authority', () => {
        const installed: DarwinSignatureInfo = {
            path: '/fixtures/installed',
            identifier: 'com.berry.bot.runner',
            authority: null,
            adhoc: false,
        }
        const staged: DarwinSignatureInfo = {
            path: '/fixtures/staged',
            identifier: 'a.out',
            authority: null,
            adhoc: true,
        }
        const decision = decideDarwinSignatureRepair(installed, staged, false)
        expect(decision.kind).toBe('fail-closed')
        if (decision.kind === 'fail-closed') {
            expect(decision.message).toMatch(/neither adhoc-signed nor carries a signing Authority/)
        }
    })

    it('decides adhoc resign, formal resign and preserve from the probed signatures', () => {
        const installedAdhocInfo: DarwinSignatureInfo = { path: '/f/installed', identifier: 'com.berry.bot.runner', authority: null, adhoc: true }
        const installedFormalInfo: DarwinSignatureInfo = { path: '/f/installed', identifier: 'com.berry.bot.runner', authority: 'hapi-runner-signer', adhoc: false }
        const stagedAOut: DarwinSignatureInfo = { path: '/f/staged', identifier: 'a.out', authority: null, adhoc: true }
        const stagedMatching: DarwinSignatureInfo = { path: '/f/staged', identifier: 'com.berry.bot.runner', authority: 'hapi-runner-signer', adhoc: false }

        const toAdhoc = decideDarwinSignatureRepair(installedAdhocInfo, stagedAOut, false)
        expect(toAdhoc.kind).toBe('resign')
        if (toAdhoc.kind === 'resign') {
            expect(toAdhoc.identity).toBe('-')
            expect(toAdhoc.identifier).toBe('com.berry.bot.runner')
        }

        const toFormal = decideDarwinSignatureRepair(installedFormalInfo, stagedAOut, false)
        expect(toFormal.kind).toBe('resign')
        if (toFormal.kind === 'resign') {
            expect(toFormal.identity).toBe('hapi-runner-signer')
            expect(toFormal.identifier).toBe('com.berry.bot.runner')
        }

        expect(decideDarwinSignatureRepair(installedFormalInfo, stagedMatching, true).kind).toBe('preserve')
        // Identifier drift alone forces a re-sign even when strict verification passes.
        const drifted = decideDarwinSignatureRepair(installedFormalInfo, { ...stagedMatching, identifier: 'a.out' }, true)
        expect(drifted.kind).toBe('resign')
    })

    it('replaceInstalledBinary installs a repaired binary and keeps the installed identity', () => {
        const dir = trackedDir()
        const installed = join(dir, 'berry-bot')
        copyFileSync(installedAdhoc, installed)
        const staged = join(dir, 'staged')
        copyFileSync(upstreamArtifact, staged)

        replaceInstalledBinary(staged, installed)

        const info = inspectDarwinSignature(installed)
        expect(info?.identifier).toBe('com.berry.bot.runner')
        expect(strictVerifyDarwinBinary(installed).ok).toBe(true)
        const run = spawnSync(installed, [], { encoding: 'utf8', timeout: 30_000 })
        expect(run.status).toBe(0)
        expect(`${run.stdout}${run.stderr}`).toContain('berry-runner-fixture')
        expect(existsSync(`${installed}.next-${process.pid}`)).toBe(false)
    })

    it('replaceInstalledBinary refuses to overwrite when the staged binary cannot be re-signed', () => {
        const dir = trackedDir()
        const installed = join(dir, 'berry-bot')
        copyFileSync(installedAdhoc, installed)
        const before = sha256File(installed)
        // A truncated Mach-O cannot be signed by codesign at all.
        const broken = join(dir, 'broken')
        copyFileSync(upstreamArtifact, broken)
        truncateSync(broken, 200)

        expect(() => replaceInstalledBinary(broken, installed)).toThrow(/Darwin signature repair failed/)

        expect(sha256File(installed)).toBe(before)
        expect(existsSync(`${installed}.next-${process.pid}`)).toBe(false)
        expect(strictVerifyDarwinBinary(installed).ok).toBe(true)
    })

    it('replaceInstalledBinary refuses to overwrite when the installed signature is unreadable', () => {
        const dir = trackedDir()
        // An "installed" file whose signature cannot be probed at all.
        const installed = join(dir, 'berry-bot')
        writeFileSync(installed, 'not a mach-o\n')
        const before = sha256File(installed)
        const staged = join(dir, 'staged')
        copyFileSync(upstreamArtifact, staged)

        expect(() => replaceInstalledBinary(staged, installed)).toThrow(/Darwin signature repair failed/)
        expect(sha256File(installed)).toBe(before)
        expect(existsSync(`${installed}.next-${process.pid}`)).toBe(false)
    })

    describe.skipIf(!hasFormalIdentity)('formal signing identity (hapi-runner-signer)', () => {
        it('restores the installed formal identity instead of degrading to adhoc', () => {
            const staged = join(trackedDir(), 'berry-bot')
            copyFileSync(upstreamArtifact, staged)

            const repair = repairDarwinUpgradeSignature(staged, installedFormal!)
            expect(repair.ok).toBe(true)
            if (repair.ok) expect(repair.action).toBe('resigned-authority')

            const info = inspectDarwinSignature(staged)
            expect(info?.identifier).toBe('com.berry.bot.runner')
            expect(info?.authority).toBe(FORMAL_IDENTITY)
            expect(info?.adhoc).toBe(false)
            expect(strictVerifyDarwinBinary(staged).ok).toBe(true)

            const run = spawnSync(staged, [], { encoding: 'utf8', timeout: 30_000 })
            expect(run.status).toBe(0)
        })

        it('replaceInstalledBinary keeps the formal identity through the swap', () => {
            const dir = trackedDir()
            const installed = join(dir, 'berry-bot')
            copyFileSync(installedFormal!, installed)
            const staged = join(dir, 'staged')
            copyFileSync(upstreamArtifact, staged)

            replaceInstalledBinary(staged, installed)

            const info = inspectDarwinSignature(installed)
            expect(info?.identifier).toBe('com.berry.bot.runner')
            expect(info?.authority).toBe(FORMAL_IDENTITY)
            expect(strictVerifyDarwinBinary(installed).ok).toBe(true)
        })
    })
})
