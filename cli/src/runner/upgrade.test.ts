import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checksumOf, findExtractedBinary, isNewer, listAvailableBackups, migrateLegacyInstalledBinary, rewriteMirrorUrl, runnerAssetName, runnerTargetName } from './upgrade'

const dirs: string[] = []
afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('runner upgrade', () => {
    it('names the asset each platform publishes', () => {
        expect(runnerTargetName('darwin', 'arm64')).toBe('darwin-arm64')
        expect(runnerTargetName('darwin', 'x64')).toBe('darwin-x64')
        expect(runnerTargetName('linux', 'x64')).toBe('linux-x64-baseline')
        expect(runnerTargetName('linux', 'arm64')).toBe('linux-arm64')
        expect(runnerTargetName('win32', 'x64')).toBe('windows-x64')
        expect(runnerTargetName('freebsd', 'x64')).toBeNull()
        expect(runnerAssetName('linux-x64-baseline', '0.1.7')).toBe('berry-bot-linux-x64-baseline-0.1.7.tar.gz')
    })

    it('only moves forward', () => {
        expect(isNewer('0.1.7', '0.1.6')).toBe(true)
        expect(isNewer('0.2.0', '0.1.9')).toBe(true)
        expect(isNewer('0.1.6', '0.1.7')).toBe(false)
        expect(isNewer('0.1.7', '0.1.7')).toBe(false)
        expect(isNewer('0.1.7-rc1', '0.1.7')).toBe(false)
        expect(isNewer('0.1.7', '0.1.7-rc1')).toBe(true)
        expect(isNewer('not-a-version', '0.1.7')).toBe(false)
    })

    it('reads the digest of one file out of a release checksums file', () => {
        const digest = 'a'.repeat(64)
        const other = 'b'.repeat(64)
        const sums = [
            `${other}  berry-bot-darwin-arm64-0.1.7.tar.gz`,
            `${digest} *berry-bot-linux-x64-baseline-0.1.7.tar.gz`,
            '',
        ].join('\n')
        expect(checksumOf(sums, 'berry-bot-linux-x64-baseline-0.1.7.tar.gz')).toBe(digest)
        expect(checksumOf(sums, 'berry-bot-darwin-x64-0.1.7.tar.gz')).toBeNull()
        expect(checksumOf('', 'berry-bot-linux-x64-baseline-0.1.7.tar.gz')).toBeNull()
    })

    it('finds either canonical or target-suffixed binaries inside an extracted archive', () => {
        const canonicalDir = mkdtempSync(join(tmpdir(), 'berry-upgrade-canon-'))
        dirs.push(canonicalDir)
        writeFileSync(join(canonicalDir, 'berry-bot'), 'bin')
        writeFileSync(join(canonicalDir, 'berry-bot-darwin-arm64-0.1.7.tar.gz'), 'archive')
        expect(findExtractedBinary(canonicalDir, 'darwin')).toBe(join(canonicalDir, 'berry-bot'))

        const suffixedDir = mkdtempSync(join(tmpdir(), 'berry-upgrade-suffix-'))
        dirs.push(suffixedDir)
        writeFileSync(join(suffixedDir, 'berry-bot-darwin-arm64'), 'bin')
        writeFileSync(join(suffixedDir, 'berry-bot-darwin-arm64-0.1.7.tar.gz'), 'archive')
        expect(findExtractedBinary(suffixedDir, 'darwin')).toBe(join(suffixedDir, 'berry-bot-darwin-arm64'))
    })

    it('rewrites URLs for mirrors and lists sorted backups', () => {
        expect(rewriteMirrorUrl('https://github.com/a/b', 'https://mirror.example.com/')).toBe('https://mirror.example.com/https://github.com/a/b')
        expect(rewriteMirrorUrl('https://github.com/a/b', '')).toBe('https://github.com/a/b')

        const dir = mkdtempSync(join(tmpdir(), 'berry-upgrade-backups-'))
        dirs.push(dir)
        const installed = join(dir, 'berry-bot')
        writeFileSync(installed, 'cur')
        writeFileSync(`${installed}.bak-0.1.5`, 'old')
        writeFileSync(`${installed}.bak-0.1.7`, 'new')
        writeFileSync(`${installed}.bak-0.1.6`, 'mid')
        expect(listAvailableBackups(installed).map(b => b.version)).toEqual(['0.1.7', '0.1.6', '0.1.5'])
    })

    it('migrates a pre-rename .../hapi install to berry-bot and keeps hapi as a relative link', () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-upgrade-legacy-'))
        dirs.push(dir)
        const legacy = join(dir, 'hapi')
        writeFileSync(legacy, 'old-binary')
        expect(migrateLegacyInstalledBinary(legacy)).toBe(join(dir, 'berry-bot'))
        expect(readFileSync(join(dir, 'berry-bot'), 'utf8')).toBe('old-binary')
        expect(lstatSync(legacy).isSymbolicLink()).toBe(true)
        expect(readFileSync(legacy, 'utf8')).toBe('old-binary')
        // Idempotent: the canonical name needs nothing.
        expect(migrateLegacyInstalledBinary(join(dir, 'berry-bot'))).toBe(join(dir, 'berry-bot'))
    })

    it('leaves the old name alone when the canonical binary also exists', () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-upgrade-legacy-'))
        dirs.push(dir)
        writeFileSync(join(dir, 'hapi'), 'old')
        writeFileSync(join(dir, 'berry-bot'), 'new')
        expect(migrateLegacyInstalledBinary(join(dir, 'hapi'))).toBe(join(dir, 'hapi'))
        expect(readFileSync(join(dir, 'hapi'), 'utf8')).toBe('old')
        expect(readFileSync(join(dir, 'berry-bot'), 'utf8')).toBe('new')
    })

    it('lists backups written under the pre-rename name too', () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-upgrade-legacy-'))
        dirs.push(dir)
        const installed = join(dir, 'berry-bot')
        writeFileSync(`${installed}.bak-0.2.10`, 'a')
        writeFileSync(join(dir, 'hapi.bak-0.2.9'), 'b')
        expect(listAvailableBackups(installed).map((b) => b.version)).toEqual(['0.2.10', '0.2.9'])
    })
})
