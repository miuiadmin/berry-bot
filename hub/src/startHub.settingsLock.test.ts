import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SETTINGS_LOCK_MIN_STALE_MS, settingsLockStaleMs, setSettingsLockMaxAttemptsForTests, setSettingsLockStaleMsForTests, withSettingsFileLock } from '@berry/protocol/settingsFileLock'
import { _resetConfigurationForTests } from './configuration'
import { getSettingsFile } from './config/settings'
import { startHub } from './startHub'

/**
 * The hub's start and the lock on its settings file. A hub that is killed
 * while it writes its settings (`kill -9`, OOM, a power cut) leaves the lock
 * directory behind, and systemd restarts the hub within seconds — long
 * before the lock is stale. The first thing a start does with the settings is
 * take that lock, so without more the new hub dies at start, again and again.
 */

/** A threshold for the tests: below the lock library's floor it is not what the library goes by, so this is the floor. */
const STALE_MS = SETTINGS_LOCK_MIN_STALE_MS
/** The hub's start waits this much longer than the threshold, so that it has surely passed. */
const LEFTOVER_MARGIN_MS = 1_000

const dirs: string[] = []
const savedEnv: Record<string, string | undefined> = {}
const ENV_KEYS = ['BERRY_HOME', 'BERRY_LISTEN_PORT', 'BERRY_LISTEN_HOST', 'BERRY_TEXT_SNAPSHOT_BACKFILL', 'BERRY_TELEMETRY_LEVEL'] as const

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer()
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address() as { port: number }
            server.close(() => resolve(port))
        })
        server.on('error', reject)
    })
}

/** A data directory as a killed hub leaves it: settings written, the lock directory still there. */
function homeOfAKilledHub(): { dir: string; lockPath: string } {
    const dir = mkdtempSync(join(tmpdir(), 'berry-start-lock-'))
    dirs.push(dir)
    writeFileSync(getSettingsFile(dir), JSON.stringify({ listenHost: '127.0.0.1' }, null, 2))
    // The lock directory, with the mtime of "just now" — the killed hub was alive a moment ago.
    const lockPath = `${getSettingsFile(dir)}.berry.lock`
    mkdirSync(lockPath)
    writeFileSync(join(dir, '.settings.00000000-0000-4000-8000-000000000000.tmp'), '{"listenHost": "127.0.0.1", "list')
    return { dir, lockPath }
}

describe('the hub starting with a leftover lock on its settings file', () => {
    let said: string[]
    const spies: Array<{ mockRestore(): void }> = []

    beforeEach(() => {
        _resetConfigurationForTests()
        for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
        said = []
        for (const level of ['log', 'warn', 'error'] as const) {
            spies.push(spyOn(console, level).mockImplementation((...args: unknown[]) => { said.push(args.map(String).join(' ')) }))
        }
    })

    afterEach(() => {
        for (const spy of spies) spy.mockRestore()
        spies.length = 0
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) delete process.env[key]
            else process.env[key] = savedEnv[key]
        }
        setSettingsLockStaleMsForTests(undefined)
        setSettingsLockMaxAttemptsForTests(undefined)
        _resetConfigurationForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    async function start(dir: string): Promise<Awaited<ReturnType<typeof startHub>>> {
        process.env.BERRY_HOME = dir
        process.env.BERRY_LISTEN_PORT = String(await freePort())
        process.env.BERRY_LISTEN_HOST = '127.0.0.1'
        process.env.BERRY_TEXT_SNAPSHOT_BACKFILL = '0'
        process.env.BERRY_TELEMETRY_LEVEL = '0'
        return await startHub({ args: ['--no-relay'] })
    }

    it('waits for a lock a killed hub left behind until it counts as stale, and then starts', async () => {
        setSettingsLockStaleMsForTests(STALE_MS)
        // As on a real hub, where the lock is tried for five seconds and goes stale after thirty: tried for far less time than it
        // needs to go stale — without a wait, the start dies.
        setSettingsLockMaxAttemptsForTests(5)
        const { dir } = homeOfAKilledHub()
        const startedAt = Date.now()
        const hub = await start(dir)
        try {
            const after = Date.now() - startedAt
            expect(said.join('\n')).toContain('Berry Bot Hub is ready!')
            // Said in plain words, before the wait.
            expect(said.join('\n')).toMatch(/settings\.json is locked by another process \(a hub that was killed while writing it\?\); waiting up to \d+s/)
            // It waited about as long as the lock needed to grow stale (and not much longer).
            expect(after).toBeGreaterThanOrEqual(STALE_MS - 300)
            expect(after).toBeLessThan(STALE_MS + LEFTOVER_MARGIN_MS + 5_000)
        } finally {
            await hub.stop()
        }
    }, 60_000)

    it('does not wait when there is no lock', async () => {
        setSettingsLockStaleMsForTests(STALE_MS)
        const dir = mkdtempSync(join(tmpdir(), 'berry-start-nolock-'))
        dirs.push(dir)
        const startedAt = Date.now()
        const hub = await start(dir)
        try {
            expect(said.join('\n')).toContain('Berry Bot Hub is ready!')
            expect(said.join('\n')).not.toContain('waiting up to')
            expect(Date.now() - startedAt).toBeLessThan(STALE_MS)
        } finally {
            await hub.stop()
        }
    }, 60_000)

    it('gives up waiting on a lock another process keeps, leaves it alone, and the start fails saying which step and which file', async () => {
        setSettingsLockStaleMsForTests(1_000)
        const stale = settingsLockStaleMs()
        // The operation that wants the lock gives up quickly once the wait is over (the hub's own setting: five seconds).
        setSettingsLockMaxAttemptsForTests(3)
        const dir = mkdtempSync(join(tmpdir(), 'berry-start-held-'))
        dirs.push(dir)
        writeFileSync(getSettingsFile(dir), JSON.stringify({ listenHost: '127.0.0.1' }, null, 2))
        const lockPath = `${getSettingsFile(dir)}.berry.lock`
        // Another process holds the lock for as long as the test does: it keeps the lock's mtime fresh, as a live holder does.
        let release: () => void = () => undefined
        const held = withSettingsFileLock(getSettingsFile(dir), () => new Promise<void>((resolve) => { release = resolve }))
        // Let the holder take the lock before the hub starts.
        await new Promise((resolve) => setTimeout(resolve, 200))
        try {
            const startedAt = Date.now()
            const failure = await start(dir).then(() => null, (error: unknown) => error as Error)
            const after = Date.now() - startedAt
            expect(failure).not.toBeNull()
            // Which step, which file, and what to do about it.
            expect(failure!.message).toContain('could not start')
            expect(failure!.message).toContain('configuration')
            expect(failure!.message).toContain(getSettingsFile(dir))
            expect(failure!.message).toContain('another process holds it')
            // It waited about until the lock would have been stale, not longer.
            expect(after).toBeGreaterThanOrEqual(stale)
            expect(after).toBeLessThan(stale + LEFTOVER_MARGIN_MS + 2_500)
            expect(said.join('\n')).toMatch(/still locked after \d+s/)
            // The lock was not deleted: it is the other process's, and it is still there.
            expect(existsSync(lockPath)).toBe(true)
        } finally {
            release()
            await held
        }
        // Once the other process let go of it, the hub starts.
        const hub = await start(dir)
        await hub.stop()
    }, 60_000)
})
