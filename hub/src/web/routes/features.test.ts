import { describe, expect, it } from 'bun:test'
import { DEFAULT_PR_CHIP_DISPLAY } from '@berry/protocol'
import { Hono } from 'hono'
import type { WebAppEnv } from '../middleware/auth'
import { createFeaturesRoutes, type FeaturesRouteDeps } from './features'

function createApp(
    deps: Partial<FeaturesRouteDeps> & Pick<FeaturesRouteDeps, 'getGithubPrAwareness' | 'setGithubPrAwareness'>,
    namespace = 'default'
) {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        await next()
    })
    app.route('/api', createFeaturesRoutes({
        getPrChipDisplay: () => DEFAULT_PR_CHIP_DISPLAY,
        ...deps
    }))
    return app
}

describe('features routes', () => {
    it('negotiates the same display-only catalog on GET and PATCH, gated by exact opt-in', async () => {
        const previous = process.env.BERRY_TOOL_SEMANTICS
        const app = createApp({
            getGithubPrAwareness: () => ({ enabled: false, source: 'default' }),
            setGithubPrAwareness: async () => {}
        })
        try {
            process.env.BERRY_TOOL_SEMANTICS = 'true'
            expect(await (await app.request('/api/features')).json()).not.toHaveProperty('toolSemantics')
            process.env.BERRY_TOOL_SEMANTICS = '1'
            const get = await (await app.request('/api/features')).json() as { toolSemantics: unknown }
            const patch = await app.request('/api/features', { method: 'PATCH', body: '{"githubPrAwareness":true}' })
            expect(await patch.json()).toHaveProperty('toolSemantics', get.toolSemantics)
            expect(get.toolSemantics).toMatchObject({ version: 1, tools: expect.arrayContaining([
                expect.objectContaining({ canonicalName: 'Bash', category: 'shell' })
            ]) })
            expect(JSON.stringify(get.toolSemantics)).not.toMatch(/"(input|args|result|output|callId)"/)
        } finally {
            if (previous === undefined) delete process.env.BERRY_TOOL_SEMANTICS
            else process.env.BERRY_TOOL_SEMANTICS = previous
        }
    })

    it('returns githubPrAwareness default off plus generic prChipDisplay', async () => {
        const app = createApp({
            getGithubPrAwareness: () => ({ enabled: false, source: 'default' }),
            setGithubPrAwareness: async () => {
                throw new Error('should not write')
            }
        })

        const response = await app.request('/api/features')
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            githubPrAwareness: { enabled: false, source: 'default' },
            prChipDisplay: DEFAULT_PR_CHIP_DISPLAY,
            telemetry: true,
            telemetryLevel: 0,
            inputTranslation: { available: false }
        })
    })

    it('patches githubPrAwareness when not env-pinned', async () => {
        let enabled = false
        let source: 'default' | 'file' | 'env' = 'default'
        const app = createApp({
            getGithubPrAwareness: () => ({ enabled, source }),
            setGithubPrAwareness: async (next) => {
                enabled = next
                source = 'file'
            }
        })

        const response = await app.request('/api/features', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ githubPrAwareness: true })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            githubPrAwareness: { enabled: true, source: 'file' },
            prChipDisplay: DEFAULT_PR_CHIP_DISPLAY,
            telemetry: true,
            telemetryLevel: 0,
            inputTranslation: { available: false }
        })
        expect(enabled).toBe(true)
    })

    it('reports input translation availability from deps', async () => {
        const app = createApp({
            getGithubPrAwareness: () => ({ enabled: false, source: 'default' }),
            setGithubPrAwareness: async () => {},
            isInputTranslationAvailable: () => true
        })
        const body = await (await app.request('/api/features')).json() as { inputTranslation: unknown }
        expect(body.inputTranslation).toEqual({ available: true })
    })

    it('refuses patch when pinned by env', async () => {
        const app = createApp({
            getGithubPrAwareness: () => ({ enabled: true, source: 'env' }),
            setGithubPrAwareness: async () => {
                throw new Error('should not write')
            }
        })

        const response = await app.request('/api/features', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ githubPrAwareness: false })
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ code: 'feature_pinned_by_env' })
    })

    it('rejects empty patch body', async () => {
        const app = createApp({
            getGithubPrAwareness: () => ({ enabled: false, source: 'default' }),
            setGithubPrAwareness: async () => {}
        })

        const response = await app.request('/api/features', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        expect(response.status).toBe(400)
    })

    it('rejects non-default namespaces on PATCH', async () => {
        const app = createApp({
            getGithubPrAwareness: () => ({ enabled: false, source: 'default' }),
            setGithubPrAwareness: async () => {
                throw new Error('should not write')
            }
        }, 'tenant')

        const response = await app.request('/api/features', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ githubPrAwareness: true })
        })

        expect(response.status).toBe(403)
        expect(await response.json()).toEqual({
            error: 'Feature settings are only available to the hub owner'
        })
    })
})
