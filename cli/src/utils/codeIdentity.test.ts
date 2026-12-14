import { describe, expect, it } from 'vitest'
import { hasStableProcessIdentity } from './codeIdentity'

describe('the code identity of the processes a runner starts', () => {
    const of = (status: number | null, output: string) => hasStableProcessIdentity(() => ({ status, output }))

    it('is stable behind a certificate — one identity across builds — and not behind the linker\'s ad-hoc signature, a new one with every build', () => {
        expect(of(0, 'Executable=/opt/homebrew/bin/berry-bot\nIdentifier=berry-bot\nFormat=Mach-O universal\nSignature size=9025\nAuthority=Developer ID Application: Someone\nTeamIdentifier=ABC\n')).toBe(true)
        expect(of(0, 'Executable=/Users/x/.local/bin/berry-bot\nIdentifier=a.out\nFormat=Mach-O thin\nCodeDirectory v=20400 size=0x2a4 flags=0x20002(adhoc, linker-signed) hashes\nSignature=adhoc\nInfo.plist=not bound\n')).toBe(false)
    })

    it('is stable on a system that says nothing of signatures, and not when the system could not say', () => {
        // A system without `codesign`: the probe answers with an empty output.
        expect(of(0, '')).toBe(true)
        expect(of(1, 'code object is not signed at all')).toBe(false)
        expect(of(null, '')).toBe(false)
        expect(hasStableProcessIdentity(() => { throw new Error('spawn failed') })).toBe(false)
    })
})
