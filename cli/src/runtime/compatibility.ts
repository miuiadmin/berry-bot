import { homedir } from 'node:os'
import { join } from 'node:path'

/** Data directory: `BERRY_HOME` (with `~` expanded) or `~/.berry-bot`. */
export function resolveBerryHomeDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
    const configured = env.BERRY_HOME
    return configured ? configured.replace(/^~/, home) : join(home, '.berry-bot')
}

export function isWorkbenchBinary(cmd: string, name: string): boolean {
    // The agent may be launched from a directory named berry-bot.
    if (/^berry(?:\.exe)?$/.test(name)) return false
    return /^berry-bot(?:\.exe)?$/.test(name) || /\bberry-bot(?:\.exe)?\b/.test(cmd)
}
