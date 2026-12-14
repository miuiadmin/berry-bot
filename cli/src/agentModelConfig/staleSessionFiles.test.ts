import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const log = vi.hoisted(() => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn() }))
vi.mock('@/ui/logger', () => ({ logger: log }))

import { STALE_SESSION_FILE_RULES, pidIsAlive, sweepStaleSessionFiles } from './staleSessionFiles'

/** A pid that was alive a moment ago and is gone now. */
function deadPid(): number {
    const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
    return child.pid ?? -1
}

describe('the files a killed wrapper leaves behind', () => {
    const homes: string[] = []

    function home(): string {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-stale-session-files-'))
        homes.push(dir)
        return dir
    }

    afterEach(() => {
        while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true })
        log.debug.mockClear()
    })

    const names = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : [])

    it('names only the per-session files: a hook settings file by its prefix and pid, a dsh route table by its pid and suffix', async () => {
        const patterns = STALE_SESSION_FILE_RULES.flatMap((rule) => rule.patterns.map((pattern) => [rule.dir.join('/'), pattern.source]))
        expect(patterns).toEqual(expect.arrayContaining([
            ['tmp/hooks', '^session-hook-(\\d+)\\.json$'],
            ['tmp/hooks', '^session-hook-local-(\\d+)\\.json$'],
            ['tmp/dsh-overlays', '^dsh-catalog-(\\d+)-[0-9a-f]{8}\\.yml$'],
        ]))
        expect(STALE_SESSION_FILE_RULES).toHaveLength(2)
    })

    it('are removed once their pid is no longer a live process; those of a live pid, and names that do not match, are not touched', async () => {
        const dir = home()
        const hooks = join(dir, 'tmp', 'hooks')
        const overlays = join(dir, 'tmp', 'dsh-overlays')
        mkdirSync(hooks, { recursive: true })
        mkdirSync(overlays, { recursive: true })
        const gone = deadPid()
        expect(() => process.kill(gone, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
        const alive = process.pid
        const write = (path: string) => writeFileSync(path, '{}', { mode: 0o600 })

        // Gone: three per-session files of a wrapper that was killed.
        write(join(hooks, `session-hook-${gone}.json`))
        write(join(hooks, `session-hook-local-${gone}.json`))
        write(join(overlays, `dsh-catalog-${gone}-0a1b2c3d.yml`))
        // Alive: this process's own.
        write(join(hooks, `session-hook-${alive}.json`))
        write(join(hooks, `session-hook-local-${alive}.json`))
        write(join(overlays, `dsh-catalog-${alive}-0a1b2c3d.yml`))
        // Names that do not match, with the dead pid in them or not: not touched.
        write(join(hooks, `session-hook-${gone}-extra.json`))
        write(join(hooks, `session-hook-0.json`))
        write(join(hooks, `codex-hook-${gone}.json`))
        write(join(hooks, `session-hook-${gone}.json.tmp-0a1b2c3d-0a1b-4c3d-9e8f-0a1b2c3d4e5f`))
        write(join(overlays, `dsh-catalog-${gone}-XYZ.yml`))
        write(join(overlays, `dsh-catalog-${gone}-0a1b2c3d.yml.tmp-0a1b2c3d`))
        write(join(overlays, 'catalog-dsh-overlay.yml'))

        expect(await sweepStaleSessionFiles({ homeDir: dir })).toEqual({ removed: 3 })

        expect(names(hooks)).toEqual([
            `codex-hook-${gone}.json`,
            `session-hook-0.json`,
            `session-hook-${alive}.json`,
            `session-hook-${gone}-extra.json`,
            `session-hook-${gone}.json.tmp-0a1b2c3d-0a1b-4c3d-9e8f-0a1b2c3d4e5f`,
            `session-hook-local-${alive}.json`,
        ].sort())
        expect(names(overlays)).toEqual([
            'catalog-dsh-overlay.yml',
            `dsh-catalog-${alive}-0a1b2c3d.yml`,
            `dsh-catalog-${gone}-XYZ.yml`,
            `dsh-catalog-${gone}-0a1b2c3d.yml.tmp-0a1b2c3d`,
        ].sort())
    })

    it('a pid that cannot be asked about (another user\'s process) counts as alive: only ESRCH says it is gone', async () => {
        const kill = vi.spyOn(process, 'kill')
        try {
            kill.mockImplementation((() => { throw Object.assign(new Error('not yours'), { code: 'EPERM' }) }) as never)
            expect(pidIsAlive(4242)).toBe(true)
            kill.mockImplementation((() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) }) as never)
            expect(pidIsAlive(4242)).toBe(false)
            kill.mockImplementation((() => true) as never)
            expect(pidIsAlive(4242)).toBe(true)
        } finally {
            kill.mockRestore()
        }
        // And a check that itself blows up is not an answer that the process is gone.
        const dir = home()
        const hooks = join(dir, 'tmp', 'hooks')
        mkdirSync(hooks, { recursive: true })
        writeFileSync(join(hooks, 'session-hook-4242.json'), '{}')
        expect(await sweepStaleSessionFiles({ homeDir: dir, isAlive: () => { throw new Error('cannot ask') } })).toEqual({ removed: 0 })
        expect(existsSync(join(hooks, 'session-hook-4242.json'))).toBe(true)
        expect(await sweepStaleSessionFiles({ homeDir: dir, isAlive: () => false })).toEqual({ removed: 1 })
        expect(existsSync(join(hooks, 'session-hook-4242.json'))).toBe(false)
    })

    it('with neither directory there is nothing to do, and nothing is created', async () => {
        const dir = home()
        expect(await sweepStaleSessionFiles({ homeDir: dir })).toEqual({ removed: 0 })
        expect(readdirSync(dir)).toEqual([])
        // One of them, empty.
        mkdirSync(join(dir, 'tmp', 'hooks'), { recursive: true })
        expect(await sweepStaleSessionFiles({ homeDir: dir })).toEqual({ removed: 0 })
        expect(readdirSync(join(dir, 'tmp'))).toEqual(['hooks'])
    })

    it('a file that cannot be removed is left, and the rest is still swept', async () => {
        const dir = home()
        const hooks = join(dir, 'tmp', 'hooks')
        mkdirSync(hooks, { recursive: true })
        const gone = deadPid()
        // A directory where the file should be: unlink says EISDIR (or EPERM) and it stays.
        mkdirSync(join(hooks, `session-hook-${gone}.json`))
        writeFileSync(join(hooks, `session-hook-local-${gone}.json`), '{}')
        expect(await sweepStaleSessionFiles({ homeDir: dir })).toEqual({ removed: 1 })
        expect(existsSync(join(hooks, `session-hook-${gone}.json`))).toBe(true)
        expect(existsSync(join(hooks, `session-hook-local-${gone}.json`))).toBe(false)
    })
})
