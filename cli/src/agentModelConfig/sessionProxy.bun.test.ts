import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cliRoot = join(here, '..', '..')

/** The proxy started on Bun by `sessionProxyOnBun.fixture.ts`; what it reported. */
async function runOnBun(): Promise<Record<string, unknown>> {
    const child = spawn(process.env.BUN ?? 'bun', ['run', join(here, 'sessionProxyOnBun.fixture.ts')], { cwd: cliRoot, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const code = await new Promise<number | null>((resolve, reject) => {
        child.on('exit', resolve)
        child.on('error', reject)
    })
    const line = stdout.split('\n').find((candidate) => candidate.startsWith('{'))
    if (code !== 0 || !line) throw new Error(`the proxy on Bun did not report (exit ${code}): ${stderr.slice(-400) || stdout.slice(-400)}`)
    return JSON.parse(line) as Record<string, unknown>
}

/**
 * The session proxy as it runs for real: on Bun, where berry-bot's runners run
 * (its other tests run on Node). A cancelled turn has to stop the request the
 * proxy is making for it, and the wrapper says so itself (`turnAbort`): on
 * Bun 1.3.14 for macOS a `node:http` server is not told that its client gave
 * up once the request's body has been read (measured 2026-12-05), so nothing
 * else would. Other builds of Bun do report it — there this test checks the
 * wrapper's abort itself, which is what a cancel rests on everywhere.
 */
describe('the session proxy on Bun', () => {
    it('stops the request of a turn the wrapper says is aborted — one whose client still waits, and one whose client gave up where Bun does not tell the proxy', async () => {
        const report = await runOnBun()
        // It really ran on Bun: on Node this would say nothing.
        expect(report.runtime).toMatch(/^Bun /)
        expect(report.firstPieceArrived).toBe(true)
        // The wrapper's abort alone stops a request the agent is still waiting on, and cuts the agent's connection.
        expect(report.waiting).toEqual({ stopped: 1, upstreamAborted: true, clientCut: true })
        // Where Bun does not tell the proxy that its client gave up, the request goes on until the wrapper says so —
        // and then stops. (Whether Bun tells it is a fact about the build of Bun, not something to assert here.)
        if (report.stoppedByItself === false) {
            expect(report.stoppedByTheWrapper).toBe(1)
            expect(report.stoppedInTotal).toBe(true)
        }
    }, 60_000)
})
