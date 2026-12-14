import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { preflightCatalogOverlayBeforeHandoff, readCatalogOverlayInfo } from './dshOverlayPreflight'

const table = (providers: Record<string, Record<string, unknown>>) => [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    ...Object.entries(providers).flatMap(([route, config]) => [
        `      ${route}:`,
        ...Object.entries(config).map(([key, value]) => `        ${key}: ${value}`),
    ]),
].join('\n')

const CATALOG_ROUTE = 'berry-8a1cdb8b'
const MODEL = (route: string) => JSON.stringify([route, 'some-model'])

describe('the catalog route table, read before a handoff', () => {
    const dirs: string[] = []
    const dir = () => { const d = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-preflight-')); dirs.push(d); return d }
    afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })

    it('says which plugins the table replaces and which llm-pi-ai routes it carries, with the name of each key variable and no key', async () => {
        const d = dir()
        const path = join(d, 'overlay.yml')
        writeFileSync(path, [
            '- id: llm-deepseek',
            '  config:',
            '    baseURL: http://127.0.0.1:1/fixed',
            '    apiKeyEnv: BERRY_DSH_KEY_FIXED',
            table({ super: { apiKeyEnv: 'CC_SWITCH_DSH_SUPER' }, [CATALOG_ROUTE]: { apiKeyEnv: 'BERRY_DSH_KEY_8a1cdb8b' } }),
        ].join('\n'))
        const info = await readCatalogOverlayInfo(path)
        expect([info.hasLlm, info.hasPiAi, [...info.piAiProviders.entries()]]).toEqual([
            true,
            true,
            [['super', { apiKeyEnv: 'CC_SWITCH_DSH_SUPER' }], [CATALOG_ROUTE, { apiKeyEnv: 'BERRY_DSH_KEY_8a1cdb8b' }]],
        ])
    })

    it('refuses a table that cannot be read: unreadable, not a list, a row without an id, a providers row that is no mapping', async () => {
        const d = dir()
        await expect(readCatalogOverlayInfo(join(d, 'missing.yml'))).rejects.toThrow('unreadable')
        for (const [text, why] of [
            ['- a\n- b', 'invalid plugin patch entry'],
            ['id: llm-pi-ai', 'must be a YAML plugin patch list'],
            [table({}).replace('    providers:', '    providers: 7'), 'providers must be a mapping'],
            ['- id: llm-pi-ai\n  config:\n    providers:\n      super: 7', 'must be a mapping'],
        ] as const) {
            const path = join(d, `bad-${why.replace(/\W+/g, '-')}.yml`)
            writeFileSync(path, text)
            await expect(readCatalogOverlayInfo(path)).rejects.toThrow(why)
        }
    })

    describe('refused before the running process is closed', () => {
        const base = (providers: Record<string, Record<string, unknown>>) => {
            const d = dir()
            const path = join(d, 'overlay.yml')
            writeFileSync(path, table(providers))
            return path
        }

        it('a table that replaces llm-pi-ai without the route of the catalog the session is on (2026-12-09, live: no adapter registered for provider)', async () => {
            const path = base({ super: { apiKeyEnv: 'CC_SWITCH_DSH_SUPER' } })
            await expect(preflightCatalogOverlayBeforeHandoff({
                targetOverlayPath: path,
                launchedPiAiRoutes: new Set([CATALOG_ROUTE, 'super']),
                activeModel: MODEL(CATALOG_ROUTE),
                env: { BERRY_DSH_KEY_8a1cdb8b: 'token' },
            })).rejects.toThrow(`Updated DSH route table omits active provider "${CATALOG_ROUTE}"`)
        })

        it('a table of the catalog whose key variable this wrapper was not given', async () => {
            const path = base({ [CATALOG_ROUTE]: { apiKeyEnv: 'BERRY_DSH_KEY_8a1cdb8b' } })
            await expect(preflightCatalogOverlayBeforeHandoff({
                targetOverlayPath: path,
                launchedPiAiRoutes: new Set([CATALOG_ROUTE]),
                activeModel: MODEL(CATALOG_ROUTE),
                env: {},
            })).rejects.toThrow('Missing credential environment variable "BERRY_DSH_KEY_8a1cdb8b"')
        })

        it('a table that replaces llm-pi-ai without one of the machine\'s own routes the session is on', async () => {
            const path = base({ [CATALOG_ROUTE]: { apiKeyEnv: 'BERRY_DSH_KEY_8a1cdb8b' } })
            await expect(preflightCatalogOverlayBeforeHandoff({
                targetOverlayPath: path,
                launchedPiAiRoutes: new Set([CATALOG_ROUTE, 'super']),
                activeModel: MODEL('super'),
                env: {},
            })).rejects.toThrow('Updated DSH route table omits active provider "super"')
        })

        it('lets the rest through: the fixed route (the table does not replace its row), a table that leaves llm-pi-ai alone, a route of the machine\'s own that dsh reads its key itself, no session model, no table', async () => {
            const both = base({ [CATALOG_ROUTE]: { apiKeyEnv: 'BERRY_DSH_KEY_8a1cdb8b' }, super: { apiKeyEnv: 'CC_SWITCH_DSH_SUPER' } })
            // The session is on the machine's own fixed route: whatever llm-pi-ai says, that route is dsh's own and keeps its models.
            expect(await preflightCatalogOverlayBeforeHandoff({ targetOverlayPath: both, launchedPiAiRoutes: new Set(), activeModel: MODEL('deepseek-official'), env: {} })).toMatchObject({ hasPiAi: true })
            // On one of the machine's own routes: its key is where dsh's profile says, not in this wrapper's environment.
            expect(await preflightCatalogOverlayBeforeHandoff({ targetOverlayPath: both, launchedPiAiRoutes: new Set(['super']), activeModel: MODEL('super'), env: {} })).toMatchObject({ hasPiAi: true })
            // On a route of the catalog, with the key this wrapper gives: through.
            expect(await preflightCatalogOverlayBeforeHandoff({ targetOverlayPath: both, launchedPiAiRoutes: new Set([CATALOG_ROUTE]), activeModel: MODEL(CATALOG_ROUTE), env: { BERRY_DSH_KEY_8a1cdb8b: 'token' } })).toMatchObject({ hasPiAi: true })
            // A route that says nothing of a key variable: nothing to look for.
            const bare = base({ [CATALOG_ROUTE]: { api: 'anthropic-messages' } })
            expect(await preflightCatalogOverlayBeforeHandoff({ targetOverlayPath: bare, launchedPiAiRoutes: new Set([CATALOG_ROUTE]), activeModel: MODEL(CATALOG_ROUTE), env: {} })).toMatchObject({ hasPiAi: true })

            const d = dir()
            const fixedOnly = join(d, 'fixed.yml')
            writeFileSync(fixedOnly, '- id: llm-deepseek\n  config:\n    apiKeyEnv: BERRY_DSH_KEY_FIXED\n')
            // A table that replaces no llm-pi-ai row leaves every route of it as it is.
            expect(await preflightCatalogOverlayBeforeHandoff({ targetOverlayPath: fixedOnly, launchedPiAiRoutes: new Set([CATALOG_ROUTE]), activeModel: MODEL(CATALOG_ROUTE), env: {} })).toMatchObject({ hasPiAi: false, hasLlm: true })
            // No session model to speak of, or no table at all.
            expect(await preflightCatalogOverlayBeforeHandoff({ targetOverlayPath: both, launchedPiAiRoutes: new Set([CATALOG_ROUTE]), activeModel: null, env: {} })).toMatchObject({ hasPiAi: true })
            expect(await preflightCatalogOverlayBeforeHandoff({ targetOverlayPath: null, launchedPiAiRoutes: new Set([CATALOG_ROUTE]), activeModel: MODEL(CATALOG_ROUTE), env: {} })).toBeNull()
        })
    })
})
