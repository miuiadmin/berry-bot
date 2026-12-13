import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

interface Outcome { code: number | null; stdout: string; stderr: string }

/** What became of a process of our own that installed the net and then ran into what `scenario` says. */
async function run(scenario: string): Promise<Outcome> {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'lockSafetyNet.fixture.ts'), scenario], { stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { code, stdout, stderr }
}
const lines = (out: Outcome): string[] => out.stdout.split('\n').filter((line) => line.startsWith('LINE ')).map((line) => line.slice(5))
const result = (out: Outcome): { scenario: string; how: string; lines: number; told: string[] } | null => {
    const line = out.stdout.split('\n').find((candidate) => candidate.startsWith('RESULT '))
    return line ? JSON.parse(line.slice(7)) as { scenario: string; how: string; lines: number; told: string[] } : null
}

describe('the hub\'s last line of defence against a lock error', () => {
    it('a lock error thrown where nothing catches it is written down, told to the gate, and the hub goes on', async () => {
        const out = await run('lock-in-timer')
        expect(out.code).toBe(0)
        expect(result(out)).toEqual({ scenario: 'lock-in-timer', how: 'after three lock errors in timers', lines: 3, told: ['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_BUSY'] })
        expect(lines(out)[0]).toBe('[STORE] a lock error nothing caught (SQLITE_BUSY, uncaughtException); the hub goes on — 1 in the last 600 s, 20 is the limit')
        expect(lines(out)[2]).toContain('(SQLITE_BUSY, uncaughtException); the hub goes on — 3 in the last 600 s, 20 is the limit')
    })

    it('the same for one that nothing catches as a rejected promise', async () => {
        const out = await run('lock-rejection')
        expect(out.code).toBe(0)
        expect(result(out)).toMatchObject({ how: 'wrongly', lines: 1, told: ['SQLITE_LOCKED'] })
        expect(lines(out)[0]).toContain('(SQLITE_LOCKED, unhandledRejection); the hub goes on')
    })

    it('any other error nothing catches still ends the hub, reported as before', async () => {
        const out = await run('other-in-timer')
        expect(out.code).toBe(1)
        expect(result(out)).toBeNull()
        expect(out.stdout).toContain('REPORTED TypeError: a bug')
        expect(lines(out)).toEqual(['[STORE] an error nothing caught, and not about a lock (uncaughtException): exiting, as the hub always did'])
    })

    it('twenty lock errors in ten minutes escaping even the gate: the hub exits for systemd to start it again', async () => {
        const out = await run('too-many')
        expect(out.code).toBe(1)
        expect(result(out)).toBeNull()
        expect(lines(out)).toHaveLength(20)
        expect(lines(out)[18]).toContain('the hub goes on — 19 in the last 600 s, 20 is the limit')
        expect(lines(out)[19]).toBe('[STORE] 20 lock errors in the last 600 s escaped even the write gate (SQLITE_BUSY, uncaughtException): exiting, for the hub to be started again')
    })

    it('taken out, the process dies of a lock error as it did before there was a net', async () => {
        const out = await run('net-removed')
        expect(out.code).toBe(1)
        expect(result(out)).toBeNull()
        expect(lines(out)).toEqual([])
        expect(out.stderr).toContain('database is locked')
    })
})
