import { readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { configuration } from '@/configuration'
import { hookSettingsDir } from '@/modules/common/hooks/generateHookSettings'
import { catalogDshOverlaysDir } from './sessionLaunch'

/**
 * The files a session's wrapper writes under the runner state dir and
 * removes when it closes normally. A wrapper that is killed (`kill -9`, out
 * of memory, the machine losing power) removes nothing, and nothing else
 * did: they collected. They hold no key — only the session proxy's token,
 * dead with the session — so this is housekeeping, not a leak being closed.
 *
 * A file is removed when its name is exactly one of these (the pid is in the
 * name) and that pid is no longer a live process. A live pid is never
 * touched, whatever the file is; a name that does not match exactly is never
 * touched either.
 */
export const STALE_SESSION_FILE_RULES: ReadonlyArray<{ dir: string[]; patterns: RegExp[] }> = [
    { dir: ['tmp', 'hooks'], patterns: [/^session-hook-(\d+)\.json$/, /^session-hook-local-(\d+)\.json$/] },
    { dir: ['tmp', 'dsh-overlays'], patterns: [/^dsh-catalog-(\d+)-[0-9a-f]{8}\.yml$/] },
]

/** Whether a pid is a live process: `process.kill(pid, 0)` throwing ESRCH is the one proof that it is not; any other answer (EPERM: another user's process) means it is. */
export function pidIsAlive(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        return (error as NodeJS.ErrnoException)?.code !== 'ESRCH'
    }
}

export interface SweepStaleSessionFilesOptions {
    homeDir?: string
    isAlive?: (pid: number) => boolean
}

/**
 * Remove what wrappers that are no longer running left behind. Never throws:
 * a directory that is not there is nothing to do, and a file that cannot be
 * removed is left where it is. Says how many were removed.
 */
export async function sweepStaleSessionFiles(options: SweepStaleSessionFilesOptions = {}): Promise<{ removed: number }> {
    const homeDir = options.homeDir ?? configuration.happyHomeDir
    const isAlive = options.isAlive ?? pidIsAlive
    let removed = 0
    for (const rule of STALE_SESSION_FILE_RULES) {
        const dir = join(homeDir, ...rule.dir)
        let names: string[]
        try {
            names = await readdir(dir)
        } catch {
            continue
        }
        for (const name of names) {
            const pid = pidOf(rule.patterns, name)
            if (pid === null) continue
            // Not being able to ask is not an answer that it is gone.
            let alive: boolean
            try {
                alive = isAlive(pid)
            } catch {
                alive = true
            }
            if (alive) continue
            try {
                await unlink(join(dir, name))
                removed += 1
            } catch {
                // Left where it is; the next start asks again.
            }
        }
    }
    return { removed }
}

/** The pid a per-session file name carries, or null when the name is not exactly one of them. */
function pidOf(patterns: readonly RegExp[], name: string): number | null {
    for (const pattern of patterns) {
        const match = pattern.exec(name)
        if (match) return Number.parseInt(match[1]!, 10)
    }
    return null
}
