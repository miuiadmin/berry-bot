import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * How many times a build is tried before the test is allowed to fail.
 *
 * `Bun.build` reads its inputs out of the process that calls it, and in a
 * whole-suite run that is the one process that has already loaded a few
 * thousand modules: the reads then come back `Unexpected reading file:
 * …/asn1js…/index.js` for every input at once, while the same inputs read fine
 * in a process that has just started (2026-12-11: this file reddened the suite
 * under load and passed alone). So the build is not made in the test process at
 * all — it is made in the child this test already starts for its artifact, where
 * nothing of the run has been loaded — and it is tried more than once, because
 * a failure of this kind has never been the same on the second attempt.
 */
const BUILD_ATTEMPTS = 3

/**
 * The builder: a whole `Bun.build` call in its own process, so the artifact is
 * made by a process that has loaded nothing but this script.
 *
 * It prints its logs and exits non-zero rather than throwing: what comes back to
 * the test is then the same text a person would have read.
 */
const BUILD_SCRIPT = `
const options = JSON.parse(process.argv[2] ?? '{}')
try {
    const result = await Bun.build(options)
    if (!result.success) {
        console.error(result.logs.map((log) => String(log.message)).join('\\n'))
        process.exit(1)
    }
} catch (error) {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
    process.exit(1)
}
console.log('BUILD_OK')
`

/** Builds the artifact in a fresh process, retrying a read that failed under load. */
async function buildInItsOwnProcess(
    dir: string,
    options: Record<string, unknown>,
    output: string
): Promise<void> {
    const script = join(dir, 'build.ts')
    await writeFile(script, BUILD_SCRIPT)
    let lastFailure = ''
    for (let attempt = 1; attempt <= BUILD_ATTEMPTS; attempt += 1) {
        const build = Bun.spawnSync([process.execPath, script, JSON.stringify(options)], {
            cwd: dir,
            timeout: 60_000
        })
        const stdout = build.stdout.toString().trim()
        const stderr = build.stderr.toString().trim()
        if (build.exitCode === 0 && stdout.endsWith('BUILD_OK') && existsSync(output)) return
        lastFailure = `attempt ${attempt}/${BUILD_ATTEMPTS} exited ${String(build.exitCode)}:\n${stderr || stdout}`
        if (attempt < BUILD_ATTEMPTS) await Bun.sleep(100 * attempt)
    }
    throw new Error(`Failed to bundle passkey routes\n${lastFailure}`)
}

test.each(['bundle', 'executable'] as const)('loads passkey routes from a dynamic Bun %s in a fresh process', async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), 'berry-passkey-bundle-'))
    try {
        const entrypoint = join(dir, 'entry.ts')
        await writeFile(entrypoint, `
            // The compiled CLI dynamically imports the hub; static imports alone
            // do not reproduce Bun's transitive polyfill initialization order.
            const { createPasskeyLoginRoutes } = await import(${JSON.stringify(join(import.meta.dir, 'passkey.ts'))})
            if (typeof createPasskeyLoginRoutes !== 'function') throw new Error('Missing passkey routes')
            console.log('PASSKEY_IMPORT_OK')
        `)
        const output = join(dir, mode === 'bundle' ? 'bundle.mjs' : `passkey${process.platform === 'win32' ? '.exe' : ''}`)
        await buildInItsOwnProcess(dir, {
            entrypoints: [entrypoint],
            target: 'bun',
            ...(mode === 'executable'
                ? { compile: { outfile: output, autoloadDotenv: false } }
                : { outdir: dir, naming: 'bundle.mjs' })
        }, output)

        // Do not run in the test process: another test may have already
        // initialized Reflect metadata and masked the startup regression.
        const result = Bun.spawnSync(mode === 'executable' ? [output] : [process.execPath, output], {
            cwd: dir,
            timeout: 10_000
        })
        expect({
            exitCode: result.exitCode,
            stdout: result.stdout.toString().trim(),
            stderr: result.stderr.toString().trim()
        }).toEqual({ exitCode: 0, stdout: 'PASSKEY_IMPORT_OK', stderr: '' })
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
}, 60_000)
