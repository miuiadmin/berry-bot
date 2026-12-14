import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readHubEnv, type HubEnvironment } from './environment'

// Never move or copy a live database; older installs may have an active WAL and locks.
function preferExisting(root: string, name: string, legacyName: string): string {
    const current = join(root, name)
    const legacy = join(root, legacyName)
    return !existsSync(current) && existsSync(legacy) ? legacy : current
}

export function resolveHubHome(env: HubEnvironment = process.env, home = homedir()): string {
    const configured = readHubEnv('BERRY_HOME', env)
    return configured ? configured.replace(/^~/, home) : preferExisting(home, '.berry-bot', '.hapi')
}

export function resolveHubDatabase(dataDir = resolveHubHome(), dbPath = process.env.DB_PATH): string {
    return dbPath ? dbPath.replace(/^~/, homedir()) : preferExisting(dataDir, 'berry.db', 'hapi.db')
}
