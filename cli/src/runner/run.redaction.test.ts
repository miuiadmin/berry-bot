import { describe, expect, it } from 'vitest'
import type { SpawnSessionOptions } from '@/modules/common/rpcTypes'
import { redactSpawnOptionsForLog } from './run'

describe('redactSpawnOptionsForLog', () => {
    it('redacts token and launch secrets while keeping diagnostic identifiers', () => {
        const secretToken = 'oauth-secret-token-xyz'
        const claudeSecret = 'sk-claude-launch-secret-123'
        const dshSecret = 'sk-dsh-launch-secret-456'

        const options: SpawnSessionOptions = {
            directory: '/tmp/project',
            agent: 'claude',
            model: 'glm-5.4[1m]',
            token: secretToken,
            launch: {
                catalogRevision: 7,
                claude: {
                    sourceId: 'src_aaaaaaaa',
                    env: {
                        ANTHROPIC_BASE_URL: 'https://gw.example.com',
                        ANTHROPIC_AUTH_TOKEN: claudeSecret,
                    },
                },
                dsh: {
                    routes: [{
                        route: 'berry-bbbbbbbb',
                        displayName: 'Gateway B',
                        baseUrl: 'https://gw-b.example.com',
                        apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb',
                        apiKey: dshSecret,
                        models: [{ id: 'm1' }],
                    }],
                },
            },
        }

        const redacted = redactSpawnOptionsForLog(options)
        const serialized = JSON.stringify(redacted)

        expect(serialized).not.toContain(secretToken)
        expect(serialized).not.toContain(claudeSecret)
        expect(serialized).not.toContain(dshSecret)
        expect(redacted.directory).toBe('/tmp/project')
        expect(redacted.model).toBe('glm-5.4[1m]')
        expect(redacted.token).toBe('[redacted]')
        expect(redacted.launch).toEqual({
            catalogRevision: 7,
            claude: { sourceId: 'src_aaaaaaaa', env: '[redacted]' },
            dsh: { routesCount: 1 },
        })
    })

    it('leaves options without token or launch intact', () => {
        const options: SpawnSessionOptions = {
            directory: '/tmp/project',
            agent: 'dsh',
            model: '["deepseek-official","glm-5.4"]',
        }
        expect(redactSpawnOptionsForLog(options)).toEqual(options)
    })

    it('redacts a plan of this build the same way, and the session token in its relay with it', () => {
        const secretToken = 'oauth-secret-token-xyz'
        const sessionToken = 'sess-token-0123456789abcdef-fedcba'

        const options: SpawnSessionOptions = {
            directory: '/tmp/project',
            agent: 'dsh',
            model: '["berry-bbbbbbbb","m1"]',
            token: secretToken,
            hubEntry: 'https://hub.example.com',
            launch: {
                catalogRevision: 7,
                claude: {
                    sourceId: 'src_aaaaaaaa',
                    baseUrl: 'https://gw.example.com',
                    env: { ANTHROPIC_MODEL: 'glm-5.4[1m]' },
                    keyHere: true,
                },
                dsh: {
                    routes: [
                        { route: 'berry-bbbbbbbb', displayName: 'Gateway B', sourceId: 'src_bbbbbbbb', baseUrl: 'https://gw-b.example.com', apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb', models: [{ id: 'm1' }], keyHere: false },
                        { route: 'berry-cccccccc', displayName: 'Gateway C', sourceId: 'src_cccccccc', baseUrl: 'https://gw-c.example.com', apiKeyEnv: 'BERRY_DSH_KEY_cccccccc', models: [{ id: 'm2' }], keyHere: false },
                    ],
                },
                relay: { token: sessionToken, sources: ['src_bbbbbbbb', 'src_cccccccc'] },
            },
        }

        const redacted = redactSpawnOptionsForLog(options)
        const serialized = JSON.stringify(redacted)

        expect(serialized).not.toContain(secretToken)
        expect(serialized).not.toContain(sessionToken)
        expect(redacted.hubEntry).toBe('https://hub.example.com')
        expect(redacted.launch).toEqual({
            catalogRevision: 7,
            claude: { sourceId: 'src_aaaaaaaa', env: '[redacted]' },
            dsh: { routesCount: 2 },
            // What the token is good for is said as a count; the token itself never.
            relay: { sources: 2 },
        })
    })
})
