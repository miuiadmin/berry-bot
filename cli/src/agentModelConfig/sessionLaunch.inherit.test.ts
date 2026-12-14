import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cliRoot = join(here, '..', '..')

describe('the runner\'s standard-input mark must not outlive the reading (on the runtime the wrappers run on)', () => {
    it('a wrapper the runner started drops the mark with the plan read; a wrapper its agent then starts, with the environment it has left and a standard input nobody ends, gets past reading', async () => {
        const home = mkdtempSync(join(tmpdir(), 'berry-bot-inherit-'))
        const plan = JSON.stringify({
            catalogRevision: 5,
            claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw.example.com', env: { ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'made-up-model' }, keyHere: false },
            relay: { token: 'made-up-session-token-for-this-test', sources: ['src_aaaaaaaa'] },
        })
        const child = spawn(process.env.BUN ?? 'bun', ['run', join(here, 'sessionLaunch.inherit.fixture.ts')], {
            cwd: cliRoot,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
                HOME: home,
                BERRY_HOME: join(home, '.berry-bot'),
                PATH: process.env.PATH ?? '/opt/homebrew/bin:/usr/bin:/bin',
                BERRY_API_URL: 'http://127.0.0.1:1',
                BERRY_MODEL_LAUNCH_VIA_STDIN: '1',
            },
        })
        let stdout = ''
        let stderr = ''
        child.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
        child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
        // The runner's side: the plan on the wrapper's standard input, then the end of it.
        child.stdin!.end(plan)
        const code = await new Promise<number | null>((resolve, reject) => {
            child.once('exit', resolve)
            child.once('error', reject)
        })
        child.kill()
        rmSync(home, { recursive: true, force: true })
        const line = stdout.split('\n').find((candidate) => candidate.startsWith('{'))
        if (code !== 0 || !line) throw new Error(`the chain on Bun did not report (exit ${code}): ${stderr.slice(-600) || stdout.slice(-600)}`)
        const report = JSON.parse(line) as Record<string, unknown>
        expect(report.runtime).toMatch(/^Bun /)
        // The wrapper got its plan…
        expect(report.wrapperHadPlan).toBe(true)
        // …and the mark is gone from its environment, so nothing it starts takes the mark for its own.
        expect(report.markLeftInWrapperEnv).toBe(false)
        expect(report.descendant).toEqual({ descendantGotPastReading: true, descendantHadMark: false })
    }, 60_000)
})
