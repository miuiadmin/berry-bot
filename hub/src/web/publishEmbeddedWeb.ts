import { chmod, lstat, mkdir, readdir, rename, rm, stat, symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * The web half of a build follows the hub half.
 *
 * The Core embeds its own web app and nginx answers `/assets/` from a directory under `/var/www`. Nothing kept the
 * two in step: a hub swap alone left the new HTML asking for chunks the static side did not have (2026-12-17), and
 * the half was swapped by hand, hours later, or by a script whose check asked the Core rather than nginx
 * (2026-12-25). A build is one file, and the page is in it — so the hub is the one to publish the page.
 *
 * With `BERRY_WEB_PUBLISH_DIR` set, a compiled Core writes the web app it embeds to `<dir>/<build id>/` at startup
 * and turns a `<dir>/current` symlink to it (an atomic rename). nginx's first `/assets/` root is that symlink
 * (`swap-web.sh --adopt-core`), so from then on every hub swap carries its own page: there is no second step to
 * forget, and no way for the page to be another build than the one answering `/api`.
 */

/** How many published builds stay on disk: the one `current` points at, and the two before it. */
export const WEB_PUBLISH_KEEP = 3

/** A build's directory name: the tag the installer set, or — when nothing set one — a hash of what was built. */
export function webBuildId(buildTag: string | null | undefined, assets: readonly { path: string; size: number }[]): string {
    const tag = buildTag?.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '')
    if (tag) return tag.slice(0, 80)
    const hash = new Bun.CryptoHasher('sha256')
    for (const asset of [...assets].sort((a, b) => a.path.localeCompare(b.path))) hash.update(`${asset.path}\0${asset.size}\n`)
    return `web-${hash.digest('hex').slice(0, 12)}`
}

export type WebBuildInfo = {
    id: string
    /** The directory the build was written to. */
    dir: string
    published: boolean
    files: number
    /** Why it is not published, when it is not: said on `/health`, not only in a log nobody reads. */
    error?: string
}

let published: WebBuildInfo | null = null

/** This process's publish attempt, for `/health`. Null when publishing is off or the Core runs from source. */
export function publishedWebBuild(): WebBuildInfo | null {
    return published
}

export type PublishEmbeddedWebOptions = {
    /** The embedded web app: its request path, and where the bytes are (a file embedded in the executable). */
    assets: readonly { path: string; sourcePath: string }[]
    dir: string
    buildTag?: string | null
    keep?: number
    log?: (line: string) => void
}

/** Every file under `root`, by request path, with its size. */
async function fileSizes(root: string): Promise<Map<string, number>> {
    const sizes = new Map<string, number>()
    const walk = async (relative: string): Promise<void> => {
        for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
            const child = relative ? `${relative}/${entry.name}` : entry.name
            if (entry.isDirectory()) await walk(child)
            else if (entry.isFile()) sizes.set(`/${child}`, (await stat(join(root, child))).size)
        }
    }
    await walk('')
    return sizes
}

/**
 * Readable by the web server, whatever the Core's own umask: nginx runs as another user and reads these files
 * through the directory chain. A restrictive umask would otherwise publish a page that exists and answers 403.
 * `makeReadable` is for a build just written (its files are this process's own, so their modes are set outright);
 * `openToReaders` adds the bits the directory chain needs and takes none away.
 */
async function makeReadable(root: string): Promise<void> {
    const walk = async (relative: string): Promise<void> => {
        await chmod(relative ? join(root, relative) : root, 0o755)
        for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
            const child = relative ? `${relative}/${entry.name}` : entry.name
            if (entry.isDirectory()) await walk(child)
            else if (entry.isFile()) await chmod(join(root, child), 0o644)
        }
    }
    await walk('')
}

async function openToReaders(path: string): Promise<void> {
    await chmod(path, ((await stat(path)).mode & 0o777) | 0o505)
}

/**
 * Write the embedded web app to `<dir>/<build id>/`, turn `current` to it, and drop builds past the newest `keep`.
 *
 * Never throws. A Core whose page could not be published still serves the page itself, so it starts, and `/health`
 * says what went wrong (`webBuild`).
 */
export async function publishEmbeddedWeb(options: PublishEmbeddedWebOptions): Promise<WebBuildInfo> {
    const { assets, dir } = options
    const log = options.log ?? ((line: string) => console.log(line))
    const keep = Math.max(1, options.keep ?? WEB_PUBLISH_KEEP)
    let info: WebBuildInfo = { id: 'unknown', dir, published: false, files: assets.length }
    try {
        const sized = await Promise.all(assets.map(async (asset) => ({ path: asset.path, size: Bun.file(asset.sourcePath).size })))
        const id = webBuildId(options.buildTag, sized)
        const target = join(dir, id)
        info = { id, dir: target, published: false, files: assets.length }
        await mkdir(dir, { recursive: true })
        await openToReaders(dir)

        // Already there, whole: a restart of the same build writes nothing.
        const onDisk = await fileSizes(target).catch(() => null)
        const whole = onDisk !== null && sized.every((asset) => onDisk.get(asset.path) === asset.size)
        if (!whole) {
            // Written beside its place and renamed in: a build's directory is absent or whole, never half of it.
            const staging = join(dir, `.incoming-${id}-${process.pid}`)
            await rm(staging, { recursive: true, force: true })
            await mkdir(staging, { recursive: true })
            for (const asset of assets) {
                const out = join(staging, asset.path)
                await mkdir(dirname(out), { recursive: true })
                await Bun.write(out, Bun.file(asset.sourcePath))
            }
            const written = await fileSizes(staging)
            const short = sized.find((asset) => written.get(asset.path) !== asset.size)
            if (short) throw new Error(`${short.path} was not written whole`)
            await makeReadable(staging)
            await rm(target, { recursive: true, force: true })
            await rename(staging, target)
        }

        // `current` is replaced by renaming a fresh symlink over it: a reader sees one build or the other.
        const turning = join(dir, `.current-${process.pid}`)
        await rm(turning, { force: true })
        await symlink(id, turning)
        await rename(turning, join(dir, 'current'))

        // Builds nobody serves any more: the newest `keep` stay, and whatever `current` names.
        const entries = await readdir(dir, { withFileTypes: true })
        const builds = await Promise.all(entries
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
            .map(async (entry) => ({ name: entry.name, at: (await stat(join(dir, entry.name))).mtimeMs })))
        builds.sort((a, b) => b.at - a.at)
        for (const build of builds.slice(keep)) {
            if (build.name !== id) await rm(join(dir, build.name), { recursive: true, force: true })
        }
        // A write that never finished (a restart mid-copy): a day old, it is nobody's.
        const day = 24 * 60 * 60 * 1000
        for (const entry of entries) {
            if (!entry.name.startsWith('.incoming-') && !entry.name.startsWith('.current-')) continue
            const at = (await lstat(join(dir, entry.name))).mtimeMs
            if (Date.now() - at > day) await rm(join(dir, entry.name), { recursive: true, force: true })
        }
        info.published = true
        log(`[web-publish] ${assets.length} files of build ${id} → ${target}; current → ${id}`)
    } catch (error) {
        info.error = error instanceof Error ? error.message : String(error)
        log(`[web-publish] the embedded web app was not published: ${info.error}`)
    }
    published = info
    return info
}
