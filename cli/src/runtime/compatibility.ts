import { existsSync } from 'node:fs'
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
