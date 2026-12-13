import { spawnSync } from 'node:child_process'

/** What the system says of the running executable's signature: the exit code and what it printed. */
export type SignatureProbe = () => { status: number | null; output: string }

const probeCodesign: SignatureProbe = () => {
    if (process.platform !== 'darwin') return { status: 0, output: '' }
    const result = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', process.execPath], { encoding: 'utf8', timeout: 10_000 })
    return { status: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` }
}

let cached: boolean | undefined

/**
 * Whether the processes this runner starts are of a code identity the
 * operating system already knows — the capability `stable-process-identity`.
 *
 * macOS asks once per code identity, by hand, before a process may touch one
 * of the user's folders (Documents, the Desktop, Downloads): a runner signed
 * with a certificate keeps one identity across builds, while one that carries
 * the linker's ad-hoc signature is a new identity with every build, and its
 * first process in such a folder waits for someone to click Allow — with
 * every other process's access to that folder waiting behind it. A system
 * that asks no such thing is one identity for this purpose.
 *
 * Read once per process. Under vitest the answer is "not stable", so that
 * what a test sees does not depend on how the test runner itself is signed.
 */
export function hasStableProcessIdentity(probe: SignatureProbe = probeCodesign): boolean {
    if (probe !== probeCodesign) return readStableProcessIdentity(probe)
    if (cached === undefined) cached = process.env.VITEST ? false : readStableProcessIdentity(probe)
    return cached
}

function readStableProcessIdentity(probe: SignatureProbe): boolean {
    try {
        const { status, output } = probe()
        // The linker's ad-hoc signature is said as such and carries no signer; a certificate's names its authority.
        return status === 0
            && (output.trim() === '' || (!/^Signature=adhoc$/m.test(output) && /^Authority=/m.test(output)))
    } catch {
        return false
    }
}
