import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { adoptLegacyEnvironment, isWorkbenchBinary, migrateLegacyHomeIfSafe, normalizeLegacyFlags, resolveBerryHomeDir } from './compatibility'

describe('Berry Bot upgrade', () => {
    it('prefers the new home while reusing an existing old home in place', () => {
        const home = mkdtempSync(join(tmpdir(), 'berry-bot-upgrade-'))
        try {
            const current = join(home, '.berry-bot')
            const legacy = join(home, '.hapi')
            expect(resolveBerryHomeDir({}, home)).toBe(current)
            mkdirSync(legacy)
            expect(resolveBerryHomeDir({}, home)).toBe(legacy)
            mkdirSync(current)
            expect(resolveBerryHomeDir({}, home)).toBe(current)
            expect(resolveBerryHomeDir({ HAPI_HOME: '~/old' }, home)).toBe(join(home, 'old'))
            expect(resolveBerryHomeDir({ BERRY_HOME: '~/new', HAPI_HOME: '~/old' }, home)).toBe(join(home, 'new'))
        } finally {
            rmSync(home, { recursive: true, force: true })
        }
    })

    it('consumes old aliases only once without overwriting current settings or DSH keys', () => {
        const env = {
            HAPI_BERRY_ACP_COMMAND: 'agent', HAPI_BOT_ID: 'old', BERRY_BOT_ID: 'new', HAPI_API_URL: 'http://localhost:3006',
            HAPI_DSH_KEY_FIXED: 'test', BERRY_AGENT_MODEL: 'agent-model'
        }
        adoptLegacyEnvironment(env)
        expect(env).toEqual({
            BERRY_AGENT_ACP_COMMAND: 'agent', BERRY_BOT_ID: 'new', BERRY_API_URL: 'http://localhost:3006',
            HAPI_DSH_KEY_FIXED: 'test', BERRY_AGENT_MODEL: 'agent-model'
        })
    })

    it('accepts old runner flags without rewriting passthrough arguments', () => {
        expect(normalizeLegacyFlags(['claude', '--hapi-session-id', 'id', '--hapi-starting-mode=remote', '--', '--hapi-session-id']))
            .toEqual(['claude', '--berry-session-id', 'id', '--berry-starting-mode=remote', '--', '--hapi-session-id'])
    })

    it('distinguishes the independent Berry agent from current and previous workbenches', () => {
        expect(isWorkbenchBinary('/opt/berry-bot/bin/berry acp', 'berry')).toBe(false)
        expect(isWorkbenchBinary('/usr/bin/berry-bot runner', 'berry-bot')).toBe(true)
        expect(isWorkbenchBinary('/usr/bin/hapi runner', 'hapi')).toBe(true)
    })
})

describe('migrateLegacyHomeIfSafe', () => {
    it('moves a pre-rename ~/.hapi into ~/.berry-bot and leaves ~/.hapi as a relative symlink', () => {
        const home = mkdtempSync(join(tmpdir(), 'berry-bot-home-migrate-'))
        try {
            const legacy = join(home, '.hapi')
            mkdirSync(legacy)
            writeFileSync(join(legacy, 'settings.json'), '{"token":"x"}')
            expect(migrateLegacyHomeIfSafe({}, home)).toBe(join(home, '.berry-bot'))
            expect(readFileSync(join(home, '.berry-bot', 'settings.json'), 'utf8')).toBe('{"token":"x"}')
            expect(lstatSync(legacy).isSymbolicLink()).toBe(true)
            // Old paths keep resolving — a launchd plist's StandardOutPath or a running session's --patch still works.
            expect(readFileSync(join(legacy, 'settings.json'), 'utf8')).toBe('{"token":"x"}')
            expect(resolveBerryHomeDir({}, home)).toBe(join(home, '.berry-bot'))
            // Idempotent: a second call does nothing.
            expect(migrateLegacyHomeIfSafe({}, home)).toBeNull()
        } finally {
            rmSync(home, { recursive: true, force: true })
        }
    })

    it('leaves an explicit home, an already-migrated machine and the opt-out alone', () => {
        const home = mkdtempSync(join(tmpdir(), 'berry-bot-home-migrate-'))
        try {
            mkdirSync(join(home, '.hapi'))
            expect(migrateLegacyHomeIfSafe({ BERRY_HOME: '/other' }, home)).toBeNull()
            expect(migrateLegacyHomeIfSafe({ HAPI_HOME: '/other' }, home)).toBeNull()
            expect(migrateLegacyHomeIfSafe({ BERRY_HOME_MIGRATE: '0' }, home)).toBeNull()
            expect(existsSync(join(home, '.hapi'))).toBe(true)
            // Both directories present: never merge, the new one already wins.
            mkdirSync(join(home, '.berry-bot'))
            expect(migrateLegacyHomeIfSafe({}, home)).toBeNull()
            expect(lstatSync(join(home, '.hapi')).isSymbolicLink()).toBe(false)
            // Already a symlink (previously migrated): no-op.
            rmSync(join(home, '.berry-bot'), { recursive: true, force: true })
            rmSync(join(home, '.hapi'), { recursive: true, force: true })
            mkdirSync(join(home, '.berry-bot'))
            symlinkSync('.berry-bot', join(home, '.hapi'))
            expect(migrateLegacyHomeIfSafe({}, home)).toBeNull()
        } finally {
            rmSync(home, { recursive: true, force: true })
        }
    })

    it('does nothing when there is no legacy home', () => {
        const home = mkdtempSync(join(tmpdir(), 'berry-bot-home-migrate-'))
        try {
            expect(migrateLegacyHomeIfSafe({}, home)).toBeNull()
        } finally {
            rmSync(home, { recursive: true, force: true })
        }
    })
})
