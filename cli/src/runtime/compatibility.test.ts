import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { adoptLegacyEnvironment, isWorkbenchBinary, normalizeLegacyFlags, resolveBerryHomeDir } from './compatibility'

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
