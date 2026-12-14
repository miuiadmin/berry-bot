import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readHubEnv } from './environment'
import { resolveHubDatabase, resolveHubHome } from './paths'

test('Berry settings override legacy values, including an explicit empty value', () => {
    const env = { HAPI_HOME: '~/old', HAPI_BUILD_TAG: 'previous' }
    expect(resolveHubHome(env, '/home')).toBe('/home/old')
    expect(resolveHubHome({ ...env, BERRY_HOME: '~/new' }, '/home')).toBe('/home/new')
    expect(readHubEnv('BERRY_BUILD_TAG', env)).toBe('previous')
    expect(readHubEnv('BERRY_BUILD_TAG', { ...env, BERRY_BUILD_TAG: '' })).toBe('')
})

test('new installs use Berry paths; upgrades reuse existing data without moving it', () => {
    const home = mkdtempSync(join(tmpdir(), 'berry-paths-'))
    try {
        const current = join(home, '.berry-bot')
        const legacy = join(home, '.hapi')
        expect(resolveHubHome({}, home)).toBe(current)
        mkdirSync(legacy)
        expect(resolveHubHome({}, home)).toBe(legacy)
        mkdirSync(current)
        expect(resolveHubHome({}, home)).toBe(current)

        const db = join(current, 'berry.db')
        const oldDb = join(current, 'hapi.db')
        expect(resolveHubDatabase(current, '')).toBe(db)
        writeFileSync(oldDb, '')
        expect(resolveHubDatabase(current, '')).toBe(oldDb)
        writeFileSync(db, '')
        expect(resolveHubDatabase(current, '')).toBe(db)
        expect(resolveHubDatabase(current, '/custom.db')).toBe('/custom.db')
    } finally {
        rmSync(home, { recursive: true, force: true })
    }
})
