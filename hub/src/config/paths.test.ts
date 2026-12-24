import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readHubEnv } from './environment'
import { resolveHubDatabase, resolveHubHome } from './paths'

test('hub settings come from BERRY_* environment values', () => {
    const env = { BERRY_HOME: '~/new', BERRY_BUILD_TAG: '' }
    expect(resolveHubHome(env, '/home')).toBe('/home/new')
    expect(readHubEnv('BERRY_BUILD_TAG', env)).toBe('')
    expect(readHubEnv('BERRY_BUILD_TAG', {})).toBeUndefined()
})

test('hub uses ~/.berry-bot and berry.db unless BERRY_HOME or DB_PATH says otherwise', () => {
    const home = mkdtempSync(join(tmpdir(), 'berry-paths-'))
    try {
        expect(resolveHubHome({}, home)).toBe(join(home, '.berry-bot'))
        const dir = join(home, '.berry-bot')
        expect(resolveHubDatabase(dir, '')).toBe(join(dir, 'berry.db'))
        expect(resolveHubDatabase(dir, '/custom.db')).toBe('/custom.db')
    } finally {
        rmSync(home, { recursive: true, force: true })
    }
})
