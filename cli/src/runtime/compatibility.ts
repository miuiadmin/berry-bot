import { existsSync, lstatSync, renameSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Normalize once before loading the CLI. Remove aliases from the inherited
// environment so that clearing a session variable cannot revive a stale one.
export function adoptLegacyEnvironment(env: NodeJS.ProcessEnv): void {
    for (const key of Object.keys(env)) {
        // DSH catalog overlays persist the key name verbatim.
        if (!key.startsWith('HAPI_') || key.startsWith('HAPI_DSH_KEY_')) continue
        const current = key.startsWith('HAPI_BERRY_ACP_')
            ? key.replace('HAPI_BERRY_ACP_', 'BERRY_AGENT_ACP_')
            : `BERRY_${key.slice(5)}`
        if (env[current] === undefined && env[key] !== undefined) env[current] = env[key]
        delete env[key]
    }
}

// Match the hub's preference without migrating a live database or locks.
export function resolveBerryHomeDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
    const configured = env.BERRY_HOME ?? env.HAPI_HOME
    if (configured) return configured.replace(/^~/, home)
    const current = join(home, '.berry-bot')
    const legacy = join(home, '.hapi')
    return !existsSync(current) && existsSync(legacy) ? legacy : current
}

/**
 * One-time move of the pre-rename home (`~/.hapi`) to `~/.berry-bot`, leaving `~/.hapi` as a relative symlink so every
 * old path — a launchd plist's StandardOutPath, a running session's `--patch ~/.hapi/...`, the watchdog script — keeps
 * resolving into the new directory. Runs only when no explicit home is configured, `~/.berry-bot` does not exist yet
 * and `~/.hapi` is a real directory (not already a link); `BERRY_HOME_MIGRATE=0` opts out. Fail-open and idempotent:
 * any failure leaves the two names exactly as they were, and a machine that already migrated (or has neither) is a
 * no-op. Callers stop the service lock / are the only writer before calling it (runner start, runner upgrade).
 */
export function migrateLegacyHomeIfSafe(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
    if (env.BERRY_HOME_MIGRATE === '0') return null
    if (env.BERRY_HOME || env.HAPI_HOME) return null
    const current = join(home, '.berry-bot')
    const legacy = join(home, '.hapi')
    try {
        if (existsSync(current)) return null
        let stat
        try {
            stat = lstatSync(legacy)
        } catch {
            return null
        }
        if (!stat.isDirectory() || stat.isSymbolicLink()) return null
        renameSync(legacy, current)
        try {
            symlinkSync('.berry-bot', legacy)
        } catch {
            // No link: the old paths would stop resolving, so put the directory back where it was.
            try { renameSync(current, legacy) } catch { /* the data is intact under the new name */ }
            return null
        }
        return current
    } catch {
        return null
    }
}

export function normalizeLegacyFlags(args: string[]): string[] {
    for (let i = 0; i < args.length && args[i] !== '--'; i++) {
        args[i] = args[i].replace(/^--hapi-(session-id|starting-mode)(?==|$)/, '--berry-$1')
    }
    return args
}

export function isWorkbenchBinary(cmd: string, name: string): boolean {
    // The agent may be launched from a directory named berry-bot.
    if (/^berry(?:\.exe)?$/.test(name)) return false
    return /^(?:berry-bot|hapi)(?:\.exe)?$/.test(name) || /\b(?:berry-bot|hapi)(?:\.exe)?\b/.test(cmd)
}
