import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    readAgentModelConfig,
    readAgentModelConfigStrict,
    writeAgentModelConfig,
} from './agentModelConfig'
import { getSettingsFile, readSettingsOrThrow, __resetSettingsReadCacheForTests } from './settings'

describe('hub config agentModelConfig', () => {
    const dirs: string[] = []

    function createTempDir(): string {
        const dir = mkdtempSync(join(tmpdir(), 'berry-agent-model-config-'))
        dirs.push(dir)
        return dir
    }

    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) {
            rmSync(dirs.pop()!, { recursive: true, force: true })
        }
    })

    it('returns null when never configured', async () => {
        const dir = createTempDir()
        expect(await readAgentModelConfig(dir)).toBeNull()
        expect(await readAgentModelConfigStrict(dir)).toBeNull()
    })

    it('bumps revision monotonically and preserves unrelated settings fields', async () => {
        const dir = createTempDir()
        writeFileSync(getSettingsFile(dir), JSON.stringify({
            cliApiToken: 'test-token-do-not-touch',
            listenPort: 3006,
        }, null, 2))

        const v1 = await writeAgentModelConfig(dir, {
            defaults: {
                claude: {
                    baseUrl: 'https://llm.example.com',
                    model: 'glm-5.4[1m]',
                    aliases: {
                        opus: { model: 'glm-5.4[1m]', name: 'glm-5.4' },
                    },
                },
            },
        }, () => 1000)

        expect(v1.revision).toBe(1)
        expect(v1.updatedAt).toBe(1000)
        expect(await readAgentModelConfig(dir)).toEqual(v1)

        const v2 = await writeAgentModelConfig(dir, {
            defaults: {
                claude: {
                    baseUrl: 'https://llm2.example.com',
                },
            },
            machineOverrides: {
                // Names Claude Code and sets nothing: kept, so this machine stops following the default.
                'machine-blank': { claude: { model: '   ' } },
                'machine-work': { claude: { model: 'work-model' } },
                // Names neither agent: dropped.
                'machine-none': {},
            },
        }, () => 2000)

        expect(v2.revision).toBe(2)
        expect(v2.updatedAt).toBe(2000)
        expect(v2.machineOverrides).toEqual({
            'machine-blank': { claude: {} },
            'machine-work': { claude: { model: 'work-model' } },
        })

        const raw = await readSettingsOrThrow(getSettingsFile(dir))
        expect(raw.cliApiToken).toBe('test-token-do-not-touch')
        expect(raw.listenPort).toBe(3006)
        expect(raw.agentModelConfig).toEqual(v2)
    })
})
