import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { getClaudeSettingsPath } from '@/claude/utils/claudeSettings'
import { envWithoutSecrets, resolveDshHome, resolveDshLaunch } from './dshConfig'

/**
 * Of the files that hold what a machine uses for Claude Code and dsh, as they
 * are: a fingerprint the runner sends with what it reports about itself and
 * then with every heartbeat. When it changes (another tool such as cc-switch
 * rewrote the dsh profile, or the owner edited Claude Code's settings), the hub
 * reads the machine again.
 *
 * It is taken from each file's contents. Not from size and modification time:
 * dsh saves the model a session picked as the profile's default and rewrites
 * the profile's patch file whole — contents as they were — on every pick, so
 * berry-bot starting a dsh session with a model moved such a fingerprint, and the
 * hub read the machine again for every dsh session opened. A file written
 * again as it was, touched, or copied over by a backup tool leaves the
 * fingerprint as it is; only a real change moves it. A file's contents are
 * read here (every thirty seconds, these files are small), hashed at once and
 * kept nowhere: only the hash leaves the machine.
 */

export type SetupFingerprintDeps = {
    claudeSettingsPath?: string
    dshHome?: string
    env?: NodeJS.ProcessEnv
}

/** The files that hold the machine's own setup. Paths that cannot be named are left out. */
export function setupFiles(deps: SetupFingerprintDeps = {}): string[] {
    const env = deps.env ?? process.env
    const files: string[] = []
    try {
        const claude = deps.claudeSettingsPath
            ?? (deps.env?.CLAUDE_CONFIG_DIR
                ? getClaudeSettingsPath(deps.env)
                : (process.env.VITEST ? undefined : getClaudeSettingsPath(env)))
        if (claude) files.push(claude)
    } catch {
        // no Claude Code settings can be named here: nothing to watch
    }
    try {
        const dshHome = deps.dshHome ?? (process.env.VITEST ? undefined : resolveDshHome(env))
        if (dshHome) {
            let profile = 'acp'
            try {
                const launch = resolveDshLaunch(envWithoutSecrets(env))
                if (launch.supported) profile = launch.profile
            } catch {
                // dsh's launch cannot be resolved here: the default profile's files are watched
            }
            const home = join(dshHome, 'profiles', profile)
            files.push(join(home, 'cordis.patch.yml'), join(dshHome, 'cordis.patch.yml'), join(dshHome, '.credentials.yaml'), join(home, 'cordis.yml'))
        }
    } catch {
        // no dsh home can be named here: nothing to watch
    }
    return files
}

/** The most of a file that is read to fingerprint it: these are configuration files; one larger than this is not read whole every thirty seconds. */
const MAX_READ_BYTES = 16 * 1024 * 1024

function sha256(data: Uint8Array | string): string {
    return createHash('sha256').update(data).digest('hex')
}

/**
 * sha256 over each file's contents, or its absence. A file that cannot be
 * read (not there, no file at all, not allowed) counts as absent; one too
 * large to read whole counts by its size and modification time, as before.
 */
export async function computeSetupFingerprint(files: readonly string[]): Promise<string> {
    const parts: string[] = []
    for (const file of files) {
        try {
            const info = await stat(file)
            parts.push(info.size > MAX_READ_BYTES
                ? `${file}|${sha256(`${file}|${info.size}|${Math.floor(info.mtimeMs)}`)}`
                : `${file}|${sha256(await readFile(file))}`)
        } catch {
            parts.push(`${file}|absent`)
        }
    }
    return sha256(parts.join('\n'))
}

let current: string | undefined

/** The fingerprint as computed most recently in the background; `undefined` until the first computation finished. */
export function currentSetupFingerprint(): string | undefined {
    return current
}

/**
 * Recompute the fingerprint in the background every `intervalMs` and keep the
 * last value for the heartbeat, which must not wait on the disk. Returns a stop function.
 */
export function startSetupFingerprintWatcher(files: readonly string[], intervalMs = 30_000): () => void {
    const tick = async (): Promise<void> => {
        try {
            current = await computeSetupFingerprint(files)
        } catch {
            // kept as it was: the next tick tries again
        }
    }
    void tick()
    const timer = setInterval(() => void tick(), intervalMs)
    timer.unref()
    return () => clearInterval(timer)
}

/** For tests: forget the value the watcher computed. */
export function resetSetupFingerprintForTests(): void {
    current = undefined
}
