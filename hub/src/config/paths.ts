import { homedir } from 'node:os'
import { join } from 'node:path'
import { readHubEnv, type HubEnvironment } from './environment'

export function resolveHubHome(env: HubEnvironment = process.env, home = homedir()): string {
    const configured = readHubEnv('BERRY_HOME', env)
    return configured ? configured.replace(/^~/, home) : join(home, '.berry-bot')
}

export function resolveHubDatabase(dataDir = resolveHubHome(), dbPath = process.env.DB_PATH): string {
    return dbPath ? dbPath.replace(/^~/, homedir()) : join(dataDir, 'berry.db')
}
