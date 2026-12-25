import { afterEach, describe, expect, it } from 'bun:test'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { publishEmbeddedWeb, publishedWebBuild, webBuildId } from './publishEmbeddedWeb'

/**
 * The web half follows the hub half: a compiled Core writes the page it embeds and turns `current` to it, so nginx
 * serves the page of the build that answers `/api` — there is no second step to forget (2026-12-17, 2026-12-25).
 */
describe('publishEmbeddedWeb', () => {
    const roots: string[] = []
    afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

    async function root(): Promise<string> {
        const dir = await mkdtemp(join(tmpdir(), 'berry-web-publish-'))
        roots.push(dir)
        return dir
    }

    /** A build's files beside the publish dir, as the embedded manifest names them. */
    async function build(base: string, name: string, files: Record<string, string>) {
        const dir = join(base, 'source', name)
        await mkdir(dir, { recursive: true })
        const assets = []
        for (const [path, content] of Object.entries(files)) {
            const sourcePath = join(dir, path.replace(/^\//, '').replaceAll('/', '__'))
            await writeFile(sourcePath, content)
            assets.push({ path, sourcePath })
        }
        return assets
    }

    const age = async (path: string, daysAgo: number) => {
        const at = new Date(Date.UTC(2026, 11, 25, 12) - daysAgo * 86_400_000)
        await utimes(path, at, at)
    }

    it('writes the build whole, turns current to it, and the next build turns current again', async () => {
        const base = await root()
        const dir = join(base, 'published')
        const first = await build(base, 'first', { '/index.html': '<html>first</html>', '/assets/index-a.js': 'a' })
        const result = await publishEmbeddedWeb({ assets: first, dir, buildTag: '078-aaaaaaa', log: () => {} })
        expect(result).toEqual({ id: '078-aaaaaaa', dir: join(dir, '078-aaaaaaa'), published: true, files: 2 })
        expect(publishedWebBuild()).toEqual(result)
        expect(await readFile(join(dir, 'current', 'index.html'), 'utf8')).toBe('<html>first</html>')
        expect(await readFile(join(dir, 'current', 'assets', 'index-a.js'), 'utf8')).toBe('a')
        expect((await readdir(dir)).sort()).toEqual(['078-aaaaaaa', 'current'])

        const second = await build(base, 'second', { '/index.html': '<html>second</html>', '/assets/index-b.js': 'b' })
        expect(await publishEmbeddedWeb({ assets: second, dir, buildTag: '079-bbbbbbb', log: () => {} }))
            .toMatchObject({ id: '079-bbbbbbb', published: true })
        expect(await readFile(join(dir, 'current', 'index.html'), 'utf8')).toBe('<html>second</html>')
        // Both stay: an older tab still asks for the chunks of the build it loaded.
        expect((await readdir(dir)).sort()).toEqual(['078-aaaaaaa', '079-bbbbbbb', 'current'])
    })

    it('the page is readable by the web server whatever umask the Core runs with', async () => {
        const base = await root()
        const dir = join(base, 'published')
        const before = process.umask(0o077)
        try {
            const assets = await build(base, 'closed', { '/index.html': '<html>closed</html>', '/assets/index-c.js': 'c' })
            expect(await publishEmbeddedWeb({ assets, dir, buildTag: 'v0.2.79', log: () => {} })).toMatchObject({ published: true })
            // The chain takes nothing away from the directory an operator made; the build's own files are set outright.
            expect((await lstat(dir)).mode & 0o777).toBe(0o705)
            expect((await lstat(join(dir, 'v0.2.79'))).mode & 0o777).toBe(0o755)
            expect((await lstat(join(dir, 'v0.2.79', 'assets'))).mode & 0o777).toBe(0o755)
            expect((await lstat(join(dir, 'v0.2.79', 'index.html'))).mode & 0o777).toBe(0o644)
            expect((await lstat(join(dir, 'v0.2.79', 'assets', 'index-c.js'))).mode & 0o777).toBe(0o644)
        } finally {
            process.umask(before)
        }
    })

    it('a restart of the same build writes nothing, and turns current back to it after another ran', async () => {
        const base = await root()
        const dir = join(base, 'published')
        const a = await build(base, 'a', { '/index.html': 'a' })
        const b = await build(base, 'b', { '/index.html': 'b' })
        await publishEmbeddedWeb({ assets: a, dir, buildTag: 'a', log: () => {} })
        await publishEmbeddedWeb({ assets: b, dir, buildTag: 'b', log: () => {} })
        await writeFile(join(dir, 'a', 'left-by-a-restart-check'), 'still here')
        await age(join(dir, 'a'), 5)
        // The hub was rolled back to `a`: it is on disk whole, so nothing is written — and nothing of it is tidied.
        expect(await publishEmbeddedWeb({ assets: a, dir, buildTag: 'a', keep: 1, log: () => {} })).toMatchObject({ published: true })
        expect(await readFile(join(dir, 'a', 'left-by-a-restart-check'), 'utf8')).toBe('still here')
        expect(await readFile(join(dir, 'current', 'index.html'), 'utf8')).toBe('a')
        // The build `current` names is never the one dropped, however old it is.
        expect((await readdir(dir)).sort()).toEqual(['a', 'b', 'current'])
    })

    it('keeps the newest builds only', async () => {
        const base = await root()
        const dir = join(base, 'published')
        for (const name of ['one', 'two', 'three', 'four']) {
            await publishEmbeddedWeb({ assets: await build(base, name, { '/index.html': name }), dir, buildTag: name, keep: 3, log: () => {} })
            await age(join(dir, name), { one: 4, two: 3, three: 2, four: 1 }[name]!)
        }
        expect((await readdir(dir)).sort()).toEqual(['current', 'four', 'three', 'two'])
        expect(await readFile(join(dir, 'current', 'index.html'), 'utf8')).toBe('four')
    })

    it('a write that never finished is cleaned up after a day, and left alone before', async () => {
        const base = await root()
        const dir = join(base, 'published')
        await publishEmbeddedWeb({ assets: await build(base, 'one', { '/index.html': 'one' }), dir, buildTag: 'one', log: () => {} })
        await mkdir(join(dir, '.incoming-one-999'))
        await mkdir(join(dir, '.incoming-old-999'))
        await age(join(dir, '.incoming-old-999'), 3)
        await publishEmbeddedWeb({ assets: await build(base, 'one', { '/index.html': 'one' }), dir, buildTag: 'one', log: () => {} })
        expect((await readdir(dir)).sort()).toEqual(['.incoming-one-999', 'current', 'one'])
    })

    it('never throws: the page is still the Core\'s own to serve, and the reason is on record', async () => {
        const base = await root()
        const dir = join(base, 'published')
        const broken = [{ path: '/index.html', sourcePath: join(base, 'nowhere', 'index.html') }]
        const lines: string[] = []
        const result = await publishEmbeddedWeb({ assets: broken, dir, buildTag: 'broken', log: (line) => { lines.push(line) } })
        expect(result.published).toBe(false)
        expect(result.error).toBeTruthy()
        expect(publishedWebBuild()).toEqual(result)
        expect(lines.join('\n')).toContain('was not published')
        expect(await readdir(join(dir, 'broken')).catch(() => null)).toBeNull()

        // `current` is a real directory someone made: it cannot be turned, and that is said too.
        const dir2 = join(base, 'other')
        await mkdir(join(dir2, 'current'), { recursive: true })
        const good = await build(base, 'good', { '/index.html': 'good' })
        expect(await publishEmbeddedWeb({ assets: good, dir: dir2, buildTag: 'good', log: () => {} })).toMatchObject({ published: false })
        expect(await readFile(join(dir2, 'good', 'index.html'), 'utf8')).toBe('good')
    })

    it('names a build by its tag, or by what was built when nothing set one', () => {
        expect(webBuildId('078-3bd2b34', [])).toBe('078-3bd2b34')
        expect(webBuildId('../../etc', [])).toBe('etc')
        expect(webBuildId('', [{ path: '/index.html', size: 3 }])).toMatch(/^web-[0-9a-f]{12}$/)
        const assets = [{ path: '/b.js', size: 2 }, { path: '/a.js', size: 1 }]
        expect(webBuildId(null, assets)).toBe(webBuildId(undefined, [...assets].reverse()))
        // What was built, not merely what it is called: another byte is another build.
        expect(webBuildId(null, assets)).not.toBe(webBuildId(null, [{ path: '/a.js', size: 1 }, { path: '/b.js', size: 3 }]))
    })

    it('a symlink named like a build is left alone', async () => {
        const base = await root()
        const dir = join(base, 'published')
        await publishEmbeddedWeb({ assets: await build(base, 'one', { '/index.html': 'one' }), dir, buildTag: 'one', log: () => {} })
        await age(join(dir, 'one'), 2)
        await symlink('one', join(dir, 'alias'))
        await publishEmbeddedWeb({ assets: await build(base, 'two', { '/index.html': 'two' }), dir, buildTag: 'two', keep: 1, log: () => {} })
        // The link itself is nobody's to remove (it is not a build); the build it named was past its time like any other.
        expect((await lstat(join(dir, 'alias'))).isSymbolicLink()).toBe(true)
        expect((await readdir(dir)).sort()).toEqual(['alias', 'current', 'two'])
    })
})
