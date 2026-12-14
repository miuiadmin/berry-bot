import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cliRoot = join(here, '..', '..')

interface Report {
    failure?: string
    runtime: string | null
    idleSeconds: number
    /** How long the gateway said nothing in the request through the relay: at least what was asked, and longer than the plain request was given. */
    silenceMs: number
    /** The plain `fetch`: cut by the runtime's idle timer after its silence, or left alone where the runtime does not know the setting. */
    control: { cutAfterSilenceMs: number | null; error: string | null }
    /** The same gateway through the relay. */
    relay: { cutAfterSilenceMs: number | null; ended: boolean; error: string | null; frames: string[] }
}

/** The relay on Bun, with the runtime's idle timer made two seconds; what it reported. */
async function runOnBun(): Promise<Report> {
    const home = mkdtempSync(join(tmpdir(), 'berry-bot-runner-upstream-on-bun-'))
    try {
        const child = spawn(process.env.BUN ?? 'bun', ['run', join(here, 'runnerUpstreamOnBun.fixture.ts')], {
            cwd: cliRoot,
            env: { ...process.env, HOME: home, BUN_CONFIG_HTTP_IDLE_TIMEOUT: '2', SILENCE_MS: '6000' },
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
        const code = await new Promise<number | null>((resolve, reject) => {
            child.on('exit', resolve)
            child.on('error', reject)
        })
        const line = stdout.split('\n').find((candidate) => candidate.startsWith('{'))
        if (code !== 0 || !line) throw new Error(`the relay on Bun did not report (exit ${code}): ${stderr.slice(-600) || stdout.slice(-600)}`)
        const report = JSON.parse(line) as Report
        // What was measured goes with a failure: on CI the first form of this test said "expected 7998 to be less than 6000" and nothing of the rest.
        if (report.failure) throw new Error(`the relay on Bun failed: ${report.failure}`)
        return report
    } finally {
        rmSync(home, { recursive: true, force: true })
    }
}

/**
 * The runner relay as it runs for real: on Bun, where berry-bot's runners run (its
 * other tests run on Node with a stand-in `fetch`). Bun keeps an idle timer on
 * the socket of a request, and a gateway that has begun to answer and then
 * says nothing trips it — as "could not reach it: timed out" — before the
 * call's own wait on a silent answer, or level with it. The relay switches
 * that timer off for its requests: the call's waits are its own.
 *
 * The timer is kept in sweeps four seconds apart (the fixture says it): with
 * two seconds asked for, a plain request is cut four to eight seconds after
 * its last word — four on a Mac, eight on a Linux CI runner. So the request
 * through the relay is silent for longer than the plain one was given, not
 * for a silence fixed at three times two seconds.
 */
describe('the runner relay on Bun: the runtime\'s own idle timer', () => {
    it('a gateway that began to answer and then says nothing for longer than the runtime gave a plain request is not given up on through the relay; the answer\'s end reaches the hub', async (ctx) => {
        const report = await runOnBun()
        const asMeasured = `as measured: ${JSON.stringify(report)}`
        expect(report.runtime).toMatch(/^\d+\./)
        expect(report.idleSeconds).toBe(2)
        // A plain request is cut by the runtime's timer: that the timer is there, and as short as this Bun keeps it.
        if (report.control.cutAfterSilenceMs === null) {
            ctx.skip(true, `this Bun (${report.runtime}) did not cut a plain request that fell silent, in twenty seconds, with BUN_CONFIG_HTTP_IDLE_TIMEOUT=2`)
            return
        }
        expect(report.control.error, asMeasured).toMatch(/timed out/i)
        expect(report.control.cutAfterSilenceMs, asMeasured).toBeGreaterThanOrEqual(1500)
        // Through the relay: a silence longer than that, no error frame; then the gateway's end, and the hub gets `end`.
        expect(report.silenceMs, asMeasured).toBeGreaterThan(report.control.cutAfterSilenceMs!)
        expect(report.relay.cutAfterSilenceMs, asMeasured).toBeNull()
        expect(report.relay.error, asMeasured).toBeNull()
        expect(report.relay.ended, asMeasured).toBe(true)
        expect(report.relay.frames.filter((frame) => frame === 'error'), asMeasured).toEqual([])
        expect(report.relay.frames, asMeasured).toContain('end')
    }, 60_000)
})
