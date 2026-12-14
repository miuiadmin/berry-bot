import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildHookSettings, cleanupHookSettingsFile, generateHookSettingsFile, rewriteHookSettingsEnv } from './generateHookSettings'

describe('buildHookSettings', () => {
    it('observes automatic compaction in both remote and local settings', () => {
        const settings = buildHookSettings('forward-cmd')
        expect(Object.keys(settings.hooks)).toEqual(['SessionStart', 'PreCompact'])
        expect(settings.hooks.SessionStart[0].hooks[0].command).toBe('forward-cmd')
        for (const settings of [buildHookSettings('forward-cmd'), buildHookSettings('forward-cmd', undefined, true, true)]) {
            expect(settings.hooks).toHaveProperty('PreCompact', [{
                matcher: 'auto',
                hooks: [{ type: 'command', command: 'forward-cmd' }]
            }])
        }
    })

    it('adds permission-mode-carrying hooks when trackPermissionMode is set', () => {
        const settings = buildHookSettings('forward-cmd', undefined, true)
        expect(settings.hooks.UserPromptSubmit?.[0].hooks[0].command).toBe('forward-cmd')
        expect(settings.hooks.PreToolUse?.[0].matcher).toBe('*')
        expect(settings.hooks.PreToolUse?.[0].hooks[0].command).toBe('forward-cmd')
        expect(settings.hooks.PostModelSwitch?.[0].hooks[0].command).toBe('forward-cmd')
    })
})

describe('buildHookSettings local approvals', () => {
    it('adds a long-lived PermissionRequest hook and observation-only lifecycle hooks', () => {
        const settings = buildHookSettings('forward-cmd', undefined, false, true)
        expect(settings.hooks.PermissionRequest?.[0].matcher).toBe('*')
        expect(settings.hooks.PreToolUse?.[0].hooks[0].timeout).toBeUndefined()
        expect(settings.hooks.PostToolUse).toBeDefined()
        expect(settings.hooks.PostToolUseFailure).toBeDefined()
        expect(settings.hooks.SessionEnd).toBeDefined()
        expect(settings.hooks.Stop).toBeDefined()
        expect(settings.hooks.StopFailure).toBeDefined()
        expect(buildHookSettings('forward-cmd', undefined, true, false).hooks.Stop).toBeUndefined()
        expect(settings.hooks.PermissionRequest?.[0].hooks[0]).toEqual({
            type: 'command',
            command: 'forward-cmd',
            timeout: 3600
        })
    })
})

describe('hook settings env and permissions', () => {
    const createdFiles: string[] = []
    const dirs: string[] = []

    afterEach(() => {
        while (createdFiles.length > 0) {
            cleanupHookSettingsFile(createdFiles.pop()!, 'test')
        }
        while (dirs.length > 0) {
            rmSync(dirs.pop()!, { recursive: true, force: true })
        }
    })

    it('includes env in buildHookSettings only when non-empty', () => {
        expect(buildHookSettings('forward-cmd')).not.toHaveProperty('env')
        expect(buildHookSettings('forward-cmd', undefined, false, false, {})).not.toHaveProperty('env')
        expect(buildHookSettings('forward-cmd', undefined, false, false, {
            ANTHROPIC_BASE_URL: 'https://gw.example.com',
            ANTHROPIC_AUTH_TOKEN: 'sk-fake',
        }).env).toEqual({
            ANTHROPIC_BASE_URL: 'https://gw.example.com',
            ANTHROPIC_AUTH_TOKEN: 'sk-fake',
        })
    })

    it('writes 0600 files inside a 0700 directory and atomically rewrites env via rewriteHookSettingsEnv', () => {
        const filepath = generateHookSettingsFile(4123, 'hook-token', {
            filenamePrefix: 'test-model-launch',
            logLabel: 'test',
            hooksEnabled: true,
            env: {
                ANTHROPIC_BASE_URL: 'https://gw-a.example.com',
                ANTHROPIC_AUTH_TOKEN: 'sk-key-a',
            },
        })
        createdFiles.push(filepath)

        if (process.platform !== 'win32') {
            expect(statSync(dirname(filepath)).mode & 0o777).toBe(0o700)
            expect(statSync(filepath).mode & 0o777).toBe(0o600)
        }

        const initial = JSON.parse(readFileSync(filepath, 'utf8'))
        expect(initial.hooksConfig).toEqual({ enabled: true })
        expect(initial.hooks.SessionStart).toHaveLength(1)
        expect(initial.env).toEqual({
            ANTHROPIC_BASE_URL: 'https://gw-a.example.com',
            ANTHROPIC_AUTH_TOKEN: 'sk-key-a',
        })

        rewriteHookSettingsEnv(filepath, {
            ANTHROPIC_BASE_URL: 'https://gw-b.example.com',
            ANTHROPIC_API_KEY: 'sk-key-b',
        })

        if (process.platform !== 'win32') {
            expect(statSync(filepath).mode & 0o777).toBe(0o600)
        }
        const rewritten = JSON.parse(readFileSync(filepath, 'utf8'))
        expect(rewritten.hooksConfig).toEqual({ enabled: true })
        expect(rewritten.hooks).toEqual(initial.hooks)
        expect(rewritten.env).toEqual({
            ANTHROPIC_BASE_URL: 'https://gw-b.example.com',
            ANTHROPIC_API_KEY: 'sk-key-b',
        })

        rewriteHookSettingsEnv(filepath, {})
        const cleared = JSON.parse(readFileSync(filepath, 'utf8'))
        expect(cleared.env).toBeUndefined()
    })

    it('throws a generic error without leaking secrets when rewriteHookSettingsEnv cannot read the file', () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-hook-err-'))
        dirs.push(dir)
        const secret = 'sk-must-not-leak-in-error'
        expect(() => rewriteHookSettingsEnv(join(dir, 'missing.json'), { ANTHROPIC_AUTH_TOKEN: secret }))
            .toThrow('Could not read hook settings file')
    })
})
