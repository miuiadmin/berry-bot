import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cliRoot = join(here, '..', '..')

/** The handover's runner side on Bun, as `launchHandover.bun.fixture.ts` reported it. */
async function runOnBun(): Promise<Record<string, any>> {
    const child = spawn(process.env.BERRY_BUN_EXEC ?? 'bun', ['run', join(here, 'launchHandover.bun.fixture.ts')], { cwd: cliRoot, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const code = await new Promise<number | null>((resolve, reject) => {
        child.once('exit', resolve)
        child.once('error', reject)
    })
    const line = stdout.split('\n').find((candidate) => candidate.startsWith('{"runtime"'))
    if (code !== 0 || !line) throw new Error(`the handover on Bun did not report (exit ${code}): ${stderr.slice(-600) || stdout.slice(-600)}`)
    return JSON.parse(line)
}

/** A runner that started a wrapper with a small plan and then went at once, or stopped as a stopping runner does: what became of each, on Bun. */
async function runnerThenWrapper(mode: 'exit-at-once' | 'wait'): Promise<{ report: Record<string, any>; lines: string[] }> {
    const { mkdtempSync, readFileSync, rmSync, existsSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const dir = mkdtempSync(join(tmpdir(), 'berry-bot-gone-runner-'))
    const out = join(dir, 'wrapper.txt')
    const runner = spawn(process.env.BERRY_BUN_EXEC ?? 'bun', ['run', join(here, 'launchHandover.goneRunner.fixture.ts')], {
        cwd: cliRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, OUT: out, RUNNER_MODE: mode },
    })
    let stdout = ''
    let stderr = ''
    runner.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    runner.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const code = await new Promise<number | null>((resolve, reject) => {
        runner.once('exit', resolve)
        runner.once('error', reject)
    })
    const line = stdout.split('\n').find((candidate) => candidate.startsWith('{"runtime"'))
    if (code !== 0 || !line) throw new Error(`the runner on Bun did not report (exit ${code}): ${stderr.slice(-600) || stdout.slice(-600)}`)
    const report = JSON.parse(line) as Record<string, any>
    // The wrapper reads its plan once its module graph is loaded, goes on for a while, and then exits: wait for its exit.
    const deadline = Date.now() + 30_000
    let lines: string[] = []
    while (Date.now() < deadline) {
        if (existsSync(out)) {
            lines = readFileSync(out, 'utf8').split('\n').filter((candidate) => candidate.length > 0)
            if (lines.some((candidate) => candidate.startsWith('wrapper exit'))) break
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
    }
    rmSync(dir, { recursive: true, force: true })
    return { report, lines }
}

describe('the runner\'s side of the handover, on Bun (where the runners run)', () => {
    it('a wrapper that is gone at once, a plan bigger than any pipe buffer, a slow-booting wrapper, a spawn that fails', async () => {
        const report = await runOnBun()
        // It really ran on Bun.
        expect(report.runtime).toMatch(/^Bun /)
        // Nothing took the runner down, in any of the cases.
        expect(report.uncaught).toEqual([])
        // A. The runner went on past a write that broke.
        expect(report.A.uncaught).toEqual([])
        // B. and D. The whole plan reached the wrapper, at once and after a slow boot.
        expect(report.B).toEqual({ hadMark: true, bytes: report.BExpected, parsed: true, tokenLength: 3_000_000 })
        expect(report.D).toEqual({ hadMark: true, bytes: report.DExpected, parsed: true, tokenLength: 1_500_000 })
        // C. A spawn that fails leaves nothing to answer for on the pipe.
        expect(report.C.pid).toBeNull()
        expect(report.C.spawnError).toBe('ENOENT')
        // B. and D. read the whole plan and said so: nothing is said when they go.
        expect(report.Bwarns).toEqual([])
        expect(report.Dwarns).toEqual([])
        // E. A runner that exits before the plan is flushed into a wrapper that reads later: the wrapper gets an empty or cut plan.
        expect(report.E.runnerExit).toBe(0)
        expect(report.E.wrapperGot).not.toBeNull()
        expect(report.E.wrapperGot).toBeLessThan(report.EExpected)
        // F. The same runner, waiting for the write to be flushed (capped): the wrapper gets the whole plan.
        expect(report.F.runnerExit).toBe(0)
        expect(report.F.wrapperGot).toBe(report.EExpected)
    }, 60_000)

    it('a write that breaks (3 MB into a pipe whose reader died a second ago) is said in one line that quotes no token', async () => {
        const report = await runOnBun()
        // Bun (1.3.14) neither throws nor emits `error` for a pipe whose reader is gone: the runner has to look at whether the write was finished.
        expect(report.A2.warns).toHaveLength(1)
        expect(report.A2.warns[0]).toContain('launch plan could not be handed over')
        expect(report.A2.warns[0]).not.toContain('xxx')
        expect(report.A2.uncaught).toEqual([])
    }, 60_000)

    it('a wrapper that went after reading part of the plan — started as the runner starts wrappers — is said in one line; the stream alone says nothing there', async () => {
        const report = await runOnBun()
        // It really went half-way: some of the plan, not all of it.
        expect(report.M.wrapperGot).toBeGreaterThanOrEqual(100_000)
        expect(report.M.wrapperGot).toBeLessThan(report.MExpected)
        // One line, quoting no token. Which reason it gives is the platform's. Bun 1.3.14 for macOS (measured) reports that write as
        // finished, with no error: there the runner knows from the wrapper's own word, which never came. On Linux (where the CI runs)
        // the write into a pipe whose reader is gone breaks with EPIPE, and the stream itself says it (first seen on the CI, 2026-12-07).
        expect(report.M.warns).toHaveLength(1)
        expect(report.M.warns[0]).toContain('launch plan could not be handed over')
        expect(report.M.warns[0]).toMatch(/\((?:EPIPE|the wrapper went before it had read it)\); the session starts without a plan$/)
        expect(report.M.warns[0]).not.toContain('tttt')
        expect(report.uncaught).toEqual([])
    }, 60_000)

    it('a wrapper that reads its plan after the runner went at once — a small plan sits in the pipe while the wrapper loads — goes on to start the session: the word it writes to a standard error nobody reads any more does not take it down', async () => {
        const { report, lines } = await runnerThenWrapper('exit-at-once')
        expect(report.runtime).toMatch(/^Bun /)
        expect(report.outcome).toBe('not waited')
        // It read the whole plan and went past the read…
        expect(lines, lines.join(' | ')).toContain('wrapper read')
        expect(lines.some((candidate) => candidate.startsWith('wrapper readSessionLaunch returned')), lines.join(' | ')).toBe(true)
        // …and what the real wrapper does after it — everything of the session — is not cut short by the receipt it writes.
        expect(lines, lines.join(' | ')).toContain('wrapper alive 800 ms after the plan was read')
        expect(lines, lines.join(' | ')).toContain('wrapper alive 2 s after the plan was read')
        expect(lines.at(-1)).toBe('wrapper exit 0')
    }, 60_000)

    it('a runner that stops waits until the wrapper has read its plan — not only until the stream says the plan is written, which on Bun is at once for a small plan', async () => {
        const { report, lines } = await runnerThenWrapper('wait')
        expect(report.outcome).toBe('flushed')
        // The wrapper reads its plan 700 ms in; the runner was there to hear it. (The fixture's cap is wide, so that a loaded machine cannot time it out: the product's three seconds are the unit tests' to check.)
        expect(report.waitedMs).toBeGreaterThanOrEqual(600)
        expect(report.waitedMs).toBeLessThan(15_000)
        expect(lines, lines.join(' | ')).toContain('wrapper alive 800 ms after the plan was read')
        expect(lines.at(-1)).toBe('wrapper exit 0')
    }, 60_000)
})
