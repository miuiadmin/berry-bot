import { spawnSync } from 'node:child_process'

/**
 * Darwin code-signature repair for headless runner upgrades.
 *
 * Release binaries come from `bun build --compile`, which emits a Mach-O with
 * `Identifier=a.out` and a linker-signed adhoc signature that fails
 * `codesign --verify --strict` ("code or signature have been modified").
 * An installed runner instead carries a stable identity that must survive an
 * upgrade: adhoc with `Identifier=com.berry.bot.runner` on machines without a
 * signing keychain, or a formal identity such as `hapi-runner-signer` on
 * machines that have one.
 *
 * `repairDarwinUpgradeSignature` stamps the installed identity onto a staged
 * upgrade binary before it is executed or swapped into place:
 * - preserves the installed `Identifier=` so it never drifts to `a.out`;
 * - preserves a formal `Authority=` when the install has one, and otherwise
 *   re-signs adhoc so strict verification passes again;
 * - re-checks the result with `codesign --verify --strict` (and that the
 *   identifier/authority actually took effect);
 * - fails closed: when the installed signature cannot be read, or the install
 *   is neither adhoc nor carries a signing `Authority=`, or the formal
 *   identity cannot be re-applied (e.g. missing from this keychain), it
 *   reports failure instead of silently degrading a formal install to an
 *   adhoc one — so callers refuse to overwrite the installed runner.
 *
 * Call it after the download's SHA-256 has been verified and before the staged
 * binary is executed for the first time (`--version` health check included).
 */

const CODESIGN = '/usr/bin/codesign'
const PROBE_TIMEOUT_MS = 15_000
const SIGN_TIMEOUT_MS = 60_000
const VERIFY_TIMEOUT_MS = 60_000

export type DarwinSignatureInfo = {
    path: string
    /** `Identifier=` from `codesign -dv`, e.g. com.berry.bot.runner or a.out. */
    identifier: string | null
    /** First `Authority=` chain entry for formal signatures; null for adhoc. */
    authority: string | null
    /** True when `Signature=adhoc` (includes linker-signed adhoc output). */
    adhoc: boolean
}

export type DarwinSignatureRepair =
    | {
        ok: true
        action: 'skipped-non-darwin' | 'preserved' | 'resigned-adhoc' | 'resigned-authority'
        message: string
    }
    | { ok: false; action: 'failed'; message: string }

/** What to do with a staged upgrade binary, given both signatures' probes. */
export type DarwinSignatureRepairDecision =
    | { kind: 'preserve'; message: string }
    | { kind: 'resign'; identity: string; identifier: string | null; message: string }
    | { kind: 'fail-closed'; message: string }

function runCodesign(args: string[], timeoutMs: number): { status: number | null; output: string } {
    const result = spawnSync(CODESIGN, args, { encoding: 'utf8', timeout: timeoutMs })
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim()
    return { status: result.status, output }
}

/**
 * Read the code-signature identity of a single Mach-O file, or null when the
 * file is unsigned, unreadable, or not a Mach-O at all.
 */
export function inspectDarwinSignature(path: string): DarwinSignatureInfo | null {
    if (process.platform !== 'darwin') return null
    const probe = runCodesign(['-dv', '--verbose=4', path], PROBE_TIMEOUT_MS)
    if (probe.status !== 0) return null
    const info = probe.output
    return {
        path,
        identifier: /^Identifier=(.+)$/m.exec(info)?.[1]?.trim() ?? null,
        authority: /^Authority=(.+)$/m.exec(info)?.[1]?.trim() ?? null,
        adhoc: /^Signature=adhoc$/m.test(info),
    }
}

/**
 * `codesign --verify --strict` — the same gate Gatekeeper-grade tooling uses.
 * Returns ok on non-Darwin platforms (nothing to verify there).
 */
export function strictVerifyDarwinBinary(path: string): { ok: boolean; message: string } {
    if (process.platform !== 'darwin') return { ok: true, message: 'not darwin; strict verification skipped' }
    const result = runCodesign(['--verify', '--strict', '--verbose=2', path], VERIFY_TIMEOUT_MS)
    if (result.status === 0) return { ok: true, message: result.output }
    return { ok: false, message: result.output || `codesign exited with status ${result.status}` }
}

/**
 * Fail-closed decision for stamping the installed identity onto the staged
 * upgrade binary. Never weakens an install: a formal `Authority=` is re-applied
 * (or the repair fails closed), and an adhoc install is re-signed adhoc with
 * the installed identifier. Unreadable installed signatures and installs that
 * are neither adhoc nor formally authorized fail closed instead of silently
 * degrading the install identity to adhoc.
 */
export function decideDarwinSignatureRepair(
    installedInfo: DarwinSignatureInfo | null,
    stagedInfo: DarwinSignatureInfo | null,
    stagedStrictOk: boolean
): DarwinSignatureRepairDecision {
    if (!installedInfo) {
        return {
            kind: 'fail-closed',
            message: 'cannot read the code signature of the installed runner; refusing to re-sign the upgrade because the installed identity cannot be preserved',
        }
    }
    if (!installedInfo.adhoc && !installedInfo.authority) {
        return {
            kind: 'fail-closed',
            message: 'the installed runner is neither adhoc-signed nor carries a signing Authority; refusing to re-sign the upgrade because a formal identity would silently degrade to adhoc',
        }
    }

    const wantedIdentifier = installedInfo.identifier
    const wantedAuthority = installedInfo.adhoc ? null : installedInfo.authority
    const identifierMatches = stagedInfo?.identifier != null && stagedInfo.identifier === wantedIdentifier
    // An adhoc install accepts a staged binary that is adhoc or better
    // (formally signed); a formal install insists on its own identity.
    const authorityMatches = wantedAuthority == null
        ? true
        : stagedInfo != null && !stagedInfo.adhoc && stagedInfo.authority === wantedAuthority

    if (stagedStrictOk && identifierMatches && authorityMatches) {
        return {
            kind: 'preserve',
            message: `staged signature already matches the installed identity (${wantedIdentifier ?? 'no identifier'}${wantedAuthority ? `, ${wantedAuthority}` : ', adhoc'})`,
        }
    }
    if (wantedAuthority) {
        return { kind: 'resign', identity: wantedAuthority, identifier: wantedIdentifier, message: `installed identity is ${wantedAuthority}` }
    }
    return { kind: 'resign', identity: '-', identifier: wantedIdentifier, message: 'installed identity is adhoc' }
}

/**
 * Stamp the installed runner's signing identity onto the staged upgrade
 * binary and prove the result passes strict verification. Fails closed (see
 * {@link decideDarwinSignatureRepair}) rather than silently degrading the
 * installed identity; callers must not overwrite the installed binary on
 * failure.
 */
export function repairDarwinUpgradeSignature(staged: string, installed: string): DarwinSignatureRepair {
    if (process.platform !== 'darwin') {
        return { ok: true, action: 'skipped-non-darwin', message: 'not darwin; no code signature to repair' }
    }

    const installedInfo = inspectDarwinSignature(installed)
    const stagedInfo = inspectDarwinSignature(staged)
    const stagedVerify = strictVerifyDarwinBinary(staged)

    const decision = decideDarwinSignatureRepair(installedInfo, stagedInfo, stagedVerify.ok)
    if (decision.kind === 'fail-closed') {
        return { ok: false, action: 'failed', message: `${decision.message} (${installed})` }
    }
    if (decision.kind === 'preserve') {
        return { ok: true, action: 'preserved', message: decision.message }
    }
    return resignStaged(staged, decision.identity, decision.identifier, decision.message)
}

function resignStaged(staged: string, identity: string, identifier: string | null, why: string): DarwinSignatureRepair {
    const args = ['--force', '--sign', identity]
    if (identifier) args.push('--identifier', identifier)
    args.push(staged)
    const signed = runCodesign(args, SIGN_TIMEOUT_MS)
    if (signed.status !== 0) {
        return {
            ok: false,
            action: 'failed',
            message: `${why}: codesign could not re-sign ${staged} with ${identity === '-' ? 'an adhoc signature' : identity} — ${signed.output || `exit ${signed.status}`}`,
        }
    }

    const verify = strictVerifyDarwinBinary(staged)
    if (!verify.ok) {
        return {
            ok: false,
            action: 'failed',
            message: `${why}: re-signed ${staged} still fails strict verification — ${verify.message}`,
        }
    }

    const after = inspectDarwinSignature(staged)
    if (identifier && after?.identifier !== identifier) {
        return {
            ok: false,
            action: 'failed',
            message: `${why}: re-signed ${staged} reports identifier ${after?.identifier ?? '<none>'}, wanted ${identifier}`,
        }
    }
    if (identity !== '-' && after?.authority !== identity) {
        return {
            ok: false,
            action: 'failed',
            message: `${why}: re-signed ${staged} reports authority ${after?.authority ?? '<none>'}, wanted ${identity}`,
        }
    }

    const action = identity === '-' ? 'resigned-adhoc' : 'resigned-authority'
    const signer = identity === '-' ? 'adhoc' : identity
    return {
        ok: true,
        action,
        message: `${why}: re-signed ${staged} with ${signer} as ${identifier ?? '<existing identifier>'}; strict verification passed`,
    }
}
