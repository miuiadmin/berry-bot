import { describe, expect, it } from 'vitest'
import { checksumOf, isNewer, runnerAssetName, runnerTargetName } from './upgrade'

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
})