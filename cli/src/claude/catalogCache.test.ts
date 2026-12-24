import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    CATALOG_CACHE_TTL_MS,
    CATALOG_LOCK_PATIENCE_MS,
    CATALOG_LOCK_STALE_MS,
    answerCatalog,
    catalogCacheKey,
    catalogPlaces,
    claudeConfigDir,
    fileCatalogCache,
    type CatalogCacheIo,
    type CatalogMetadata
} from './catalogCache'

/**
 * What Claude says about itself at start is asked once for the sessions of a project that start close together, not
 * once per session.
 */

const ANSWER: CatalogMetadata = { tools: ['Bash', 'Read'], skills: ['berry-bot'], slashCommands: ['help', 'review'] }

function scratch(): string {
    return mkdtempSync(join(tmpdir(), 'berry-catalog-cache-'))
}

function project(root: string): { cwd: string; claudePath: string; configDir: string } {
    const cwd = join(root, 'project')
    const configDir = join(root, 'claude-config')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(join(configDir, 'commands'), { recursive: true })
    const claudePath = join(root, 'claude')
    writeFileSync(claudePath, 'binary')
    return { cwd, claudePath, configDir }
}

describe('the name a catalog is asked under', () => {
    let root: string
    afterEach(() => { rmSync(root, { recursive: true, force: true }) })

    it('is the same for the same project, arguments, Claude and config directory', () => {
        root = scratch()
        const place = project(root)
        const key = (): string => catalogCacheKey({ ...place, catalogArgs: ['--add-dir', '/tmp/one'] })
        expect(key()).toBe(key())
    })

    it('changes with what the answer depends on', () => {
        root = scratch()
        const place = project(root)
        const key = (change: Partial<Parameters<typeof catalogCacheKey>[0]> = {}): string =>
            catalogCacheKey({ ...place, catalogArgs: [], ...change })
        const base = key()
        expect(key({ cwd: join(root, 'elsewhere') })).not.toBe(base)
        expect(key({ configDir: join(root, 'other-config') })).not.toBe(base)
        expect(key({ catalogArgs: ['--disable-slash-commands'] })).not.toBe(base)
        // Another Claude installed.
        utimesSync(place.claudePath, new Date(), new Date(Date.now() + 5_000))
        expect(key()).not.toBe(base)
    })

    it('changes with a command or a skill added, in the project or in the config directory', () => {
        root = scratch()
        const place = project(root)
        mkdirSync(join(place.cwd, '.claude', 'commands'), { recursive: true })
        const base = catalogCacheKey({ ...place, catalogArgs: [] })
        writeFileSync(join(place.cwd, '.claude', 'commands', 'review.md'), 'x')
        const withCommand = catalogCacheKey({ ...place, catalogArgs: [] })
        expect(withCommand).not.toBe(base)
        mkdirSync(join(place.configDir, 'skills', 'ponytail'), { recursive: true })
        expect(catalogCacheKey({ ...place, catalogArgs: [] })).not.toBe(withCommand)
    })

    it('sees a command added in a folder of commands', () => {
        root = scratch()
        const place = project(root)
        mkdirSync(join(place.cwd, '.claude', 'commands', 'git'), { recursive: true })
        const base = catalogCacheKey({ ...place, catalogArgs: [] })
        writeFileSync(join(place.cwd, '.claude', 'commands', 'git', 'commit.md'), 'x')
        expect(catalogCacheKey({ ...place, catalogArgs: [] })).not.toBe(base)
    })

    it('does not see a file edited in place: no file is opened. The answer stands for its ten minutes', () => {
        root = scratch()
        const place = project(root)
        mkdirSync(join(place.cwd, '.claude', 'commands', 'git'), { recursive: true })
        writeFileSync(join(place.cwd, '.claude', 'commands', 'git', 'commit.md'), 'before')
        const base = catalogCacheKey({ ...place, catalogArgs: [] })
        writeFileSync(join(place.cwd, '.claude', 'commands', 'git', 'commit.md'), 'after')
        expect(catalogCacheKey({ ...place, catalogArgs: [] })).toBe(base)
    })

    it('covers the places the launch arguments name', () => {
        expect(catalogPlaces([
            '--plugin-dir', '/plugins/one',
            '--settings=/tmp/settings.json',
            '--add-dir', '/tmp/one', '/tmp/two',
            '--disable-slash-commands',
            '--settings', '/tmp/other.json',
        ])).toEqual([
            { flag: '--plugin-dir', place: '/plugins/one' },
            { flag: '--settings', place: '/tmp/settings.json' },
            { flag: '--add-dir', place: '/tmp/one' },
            { flag: '--add-dir', place: '/tmp/two' },
            { flag: '--settings', place: '/tmp/other.json' },
        ])
    })

    it('does not change with what Claude writes while it runs: its plugin store, or work in an added directory', () => {
        root = scratch()
        const place = project(root)
        mkdirSync(join(place.configDir, 'plugins'), { recursive: true })
        const key = (): string => catalogCacheKey({ ...place, catalogArgs: ['--add-dir', join(root, 'workspace')] })
        const base = key()
        // A first start: the store appears and is written to.
        mkdirSync(join(place.configDir, 'plugins', 'store', 'one'), { recursive: true })
        mkdirSync(join(root, 'workspace', 'src'), { recursive: true })
        writeFileSync(join(root, 'workspace', 'src', 'main.ts'), 'x')
        expect(key()).toBe(base)
        // A plugin installed, a skill dropped into the added directory: another catalog.
        writeFileSync(join(place.configDir, 'plugins', 'installed_plugins.json'), '{}')
        const withPlugin = key()
        expect(withPlugin).not.toBe(base)
        mkdirSync(join(root, 'workspace', '.claude', 'skills', 'ponytail'), { recursive: true })
        expect(key()).not.toBe(withPlugin)
    })

    it('reads where Claude keeps its config from the environment, and says so when it is not told', () => {
        expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: '/config/elsewhere' } as NodeJS.ProcessEnv)).toBe('/config/elsewhere')
        expect(claudeConfigDir({} as NodeJS.ProcessEnv)).toBe(join(process.env.HOME ?? '', '.claude'))
    })
})

describe('asking for a catalog', () => {
    let root: string
    let io: CatalogCacheIo
    const probe = async (): Promise<CatalogMetadata> => { asked += 1; return ANSWER }
    let asked: number

    beforeEach(() => {
        root = scratch()
        io = fileCatalogCache({ directory: join(root, 'cache') })
        asked = 0
    })
    afterEach(() => { rmSync(root, { recursive: true, force: true }) })

    const entryPath = (key: string): string => join(root, 'cache', `${key}.json`)
    const entry = (key: string): unknown => existsSync(entryPath(key)) ? JSON.parse(readFileSync(entryPath(key), 'utf8')) : null

    it('asks once for the sessions of one catalog', async () => {
        expect(await answerCatalog('one', probe, { io })).toEqual({ metadata: ANSWER, from: 'probe' })
        expect(await answerCatalog('one', probe, { io })).toEqual({ metadata: ANSWER, from: 'cache' })
        expect(asked).toBe(1)
        // Another catalog is another ask.
        await answerCatalog('two', probe, { io })
        expect(asked).toBe(2)
    })

    it('asks again once the answer has stood for its ten minutes', async () => {
        await answerCatalog('one', probe, { io })
        const kept = entry('one') as { metadata: CatalogMetadata }
        writeFileSync(entryPath('one'), JSON.stringify({ at: Date.now() - CATALOG_CACHE_TTL_MS - 1, metadata: kept.metadata }))
        expect(await answerCatalog('one', probe, { io })).toEqual({ metadata: ANSWER, from: 'probe' })
        expect(asked).toBe(2)
    })

    it('keeps only a whole answer', async () => {
        const cutShort = async (): Promise<CatalogMetadata> => ({ tools: ['Bash'] })
        expect(await answerCatalog('one', cutShort, { io })).toEqual({ metadata: { tools: ['Bash'] }, from: 'probe' })
        expect(entry('one')).toBeNull()
        expect(await answerCatalog('one', probe, { io })).toEqual({ metadata: ANSWER, from: 'probe' })
        expect(asked).toBe(1)
    })

    it('takes the answer of a probe another session is making, instead of making one too', async () => {
        io.takeLock('one', process.pid, Date.now())
        setTimeout(() => { io.keep('one', ANSWER, Date.now()) }, 40)
        expect(await answerCatalog('one', probe, { io, pollMs: 10 })).toEqual({ metadata: ANSWER, from: 'another probe' })
        expect(asked).toBe(0)
    })

    it('does not wait the whole time when the other probe came back with nothing', async () => {
        const started = Date.now()
        const answers = await Promise.all([
            answerCatalog('one', async () => ({ tools: ['Bash'] }), { io, pollMs: 5 }),
            answerCatalog('one', probe, { io, pollMs: 5 }),
        ])
        // The first was cut short: the second asks for itself, at once, and its whole answer is kept.
        expect(answers[1]).toEqual({ metadata: ANSWER, from: 'probe' })
        expect(Date.now() - started).toBeLessThan(CATALOG_LOCK_PATIENCE_MS)
        expect(entry('one')).not.toBeNull()
    })

    it('does not wait on a probe that has been running longer than a slow one', async () => {
        // Held by a live process for six seconds already: longer than a probe takes, shorter than a lock stands.
        io.takeLock('one', process.pid, Date.now() - CATALOG_LOCK_PATIENCE_MS - 1_000)
        const started = Date.now()
        expect(await answerCatalog('one', probe, { io, pollMs: 5 })).toEqual({ metadata: ANSWER, from: 'probe' })
        expect(Date.now() - started).toBeLessThan(500)
    })

    it('asks for itself when the other probe has not answered in time', async () => {
        io.takeLock('one', process.pid, Date.now())
        expect(await answerCatalog('one', probe, { io, waitMs: 30, pollMs: 10 })).toEqual({ metadata: ANSWER, from: 'probe' })
        expect(asked).toBe(1)
    })

    it('takes over the lock of a probe that is gone, by its age or by its process', async () => {
        // Gone by age, whoever holds it.
        io.takeLock('one', process.pid, Date.now() - CATALOG_LOCK_STALE_MS - 1)
        expect(await answerCatalog('one', probe, { io })).toEqual({ metadata: ANSWER, from: 'probe' })
        // A lock that names no process is no lock either.
        writeFileSync(join(root, 'cache', 'two.lock'), 'not json')
        expect(await answerCatalog('two', probe, { io })).toEqual({ metadata: ANSWER, from: 'probe' })
        expect(asked).toBe(2)
    })

    it('leaves the lock with nobody when the probe is done, or when it failed', async () => {
        await answerCatalog('one', probe, { io })
        expect(io.lockHolder('one')).toBeNull()
        await expect(answerCatalog('two', async () => { throw new Error('claude did not start') }, { io })).rejects.toThrow('claude did not start')
        expect(io.lockHolder('two')).toBeNull()
    })

    it('asks all the same when nothing of the cache can be read, locked or kept', async () => {
        const nothing: CatalogCacheIo = {
            read: () => { throw new Error('unreadable') },
            lockHolder: () => null,
            takeLock: () => false,
            releaseLock: () => {},
            keep: () => { throw new Error('unwritable') },
        }
        expect(await answerCatalog('one', probe, { io: nothing, waitMs: 10, pollMs: 5 })).toEqual({ metadata: ANSWER, from: 'probe' })
        expect(asked).toBe(1)
    })

    it('drops answers nobody has used for a day when it keeps another', async () => {
        io.keep('old', ANSWER, Date.now() - 24 * 60 * 60_000 - 1)
        utimesSync(join(root, 'cache', 'old.json'), new Date(0), new Date(0))
        io.keep('one', ANSWER, Date.now())
        expect(readdirSync(join(root, 'cache')).sort()).toEqual(['one.json'])
    })

    it('makes one probe of sessions that start at the same moment', async () => {
        const answers = await Promise.all([
            answerCatalog('one', async () => { asked += 1; await new Promise((resolve) => setTimeout(resolve, 30)); return ANSWER }, { io, pollMs: 10 }),
            answerCatalog('one', async () => { asked += 1; return { ...ANSWER, tools: ['another'] } }, { io, pollMs: 10 }),
            answerCatalog('one', async () => { asked += 1; return { ...ANSWER, tools: ['another'] } }, { io, pollMs: 10 }),
        ])
        expect(asked).toBe(1)
        expect(answers.every((answer) => answer.metadata.tools?.[0] === 'Bash')).toBe(true)
        expect(answers.map((answer) => answer.from)).toEqual(['probe', 'another probe', 'another probe'])
    })
})
