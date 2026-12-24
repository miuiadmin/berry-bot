import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileCatalogCache, type CatalogCacheIo } from '../catalogCache'
import {
    classifyClaudeSlashCatalog,
    extractSDKMetadata,
    filterCatalogAffectingClaudeArgs
} from './metadataExtractor'

const probes = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('./query', () => ({ query: probes.query }))

describe('Claude skill catalog', () => {
    const discoveredSkills = [
        { name: 'berry-bot', description: 'Manage Berry Bot' },
        { name: 'ponytail', description: 'Keep code simple' },
        { name: 'scanner-only', description: 'Not loaded by Claude' }
    ]

    it('separates native skills from slash commands and keeps plugin namespaces', () => {
        expect(classifyClaudeSlashCatalog(
            ['help', 'berry-bot', 'url-plugin:url-skill', 'ponytail:ponytail', 'review'],
            discoveredSkills,
            ['berry-bot', 'url-plugin:url-skill', 'ponytail:ponytail']
        )).toEqual({
            commands: ['help', 'review'],
            skills: [
                { name: 'berry-bot', description: 'Manage Berry Bot' },
                { name: 'url-plugin:url-skill', description: undefined },
                { name: 'ponytail:ponytail', description: 'Keep code simple' }
            ]
        })
    })

    it('keeps only launch arguments that affect the command catalog', () => {
        expect(filterCatalogAffectingClaudeArgs([
            '--resume', 'session-id',
            '--plugin-dir', '/tmp/my plugin',
            '--settings=/tmp/settings.json',
            '--add-dir', '/tmp/one', '/tmp/two',
            '--disable-slash-commands',
            '--model', 'sonnet'
        ])).toEqual([
            '--plugin-dir', '/tmp/my plugin',
            '--settings=/tmp/settings.json',
            '--add-dir', '/tmp/one', '/tmp/two',
            '--disable-slash-commands'
        ])
    })

})

describe('asking Claude for its catalog', () => {
    const cacheDirectories: string[] = []
    afterEach(() => {
        for (const directory of cacheDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
    })

    const answer = async function* (): AsyncGenerator<unknown> {
        yield { type: 'system', subtype: 'init', tools: ['Bash', 'Read'], skills: ['berry-bot'], slash_commands: ['help', 'review'] }
    }

    it('starts one Claude for the sessions of a project that start close together, not one each', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'berry-catalog-probe-'))
        cacheDirectories.push(directory)
        const cache: CatalogCacheIo = fileCatalogCache({ directory: join(directory, 'cache') })
        probes.query.mockReturnValue(answer())
        vi.stubEnv('CLAUDE_CONFIG_DIR', join(directory, 'claude-config'))

        const first = await extractSDKMetadata({ cwd: directory, claudeArgs: ['--model', 'sonnet'] }, cache)
        expect(first).toEqual({ tools: ['Bash', 'Read'], skills: ['berry-bot'], slashCommands: ['help', 'review'] })
        expect(probes.query).toHaveBeenCalledTimes(1)
        // Asked for the catalog only: what does not shape it is not passed on.
        expect(probes.query.mock.calls[0]![0].options.additionalArgs).toEqual([])

        // Another session of the project: no Claude started for it.
        expect(await extractSDKMetadata({ cwd: directory, claudeArgs: ['--model', 'opus'] }, cache)).toEqual(first)
        expect(probes.query).toHaveBeenCalledTimes(1)

        // A session of another project asks for itself.
        await extractSDKMetadata({ cwd: join(directory, 'elsewhere'), claudeArgs: [] }, cache)
        expect(probes.query).toHaveBeenCalledTimes(2)
        vi.unstubAllEnvs()
    })
})
