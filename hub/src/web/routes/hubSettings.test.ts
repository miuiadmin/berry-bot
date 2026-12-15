import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { STOCK_PEER_SPAWN_DEFAULTS } from '@berry/protocol/peerSpawnDefaults'
import type { WebAppEnv } from '../middleware/auth'
import { createHubSettingsRoutes } from './hubSettings'
import { writeAutoBridgeTransientModelErrorsEnabled } from '../../config/autoBridgeTransientModelErrors'
import { writeSessionSummaryContractEnabled } from '../../config/sessionSummaryContract'
import { writeSessionSummaryInChatEnabled } from '../../config/sessionSummaryInChat'
import { Store } from '../../store'

const directories: string[] = []
const stockPeerSpawnDefaults = {
    ...STOCK_PEER_SPAWN_DEFAULTS,
    permissionMode: 'bypassPermissions' as const
}

afterEach(async () => {
    await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

/** Minimal store stand-in for cases that never reach the lock clear. */
function fakeStore(cleared: () => number = () => 0): Store {
    return { sessions: { clearSessionNameLocks: cleared } } as unknown as Store
}

describe('GET/PUT /api/hub-settings', () => {
    async function createApp(namespace = 'default', store: Store = fakeStore()) {
        const dataDir = await mkdtemp(join(tmpdir(), 'berry-hub-settings-'))
        directories.push(dataDir)
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', namespace)
            await next()
        })
        app.route('/api', createHubSettingsRoutes(dataDir, undefined, store))
        return { app, dataDir }
    }

    it('returns default off for emit, chat display, auto-bridge, and stock peer spawn defaults', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings')
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(await response.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoTitlePerTurn: false,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevel: 0,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists emit toggle for owner without changing display or auto-bridge', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryContract: true })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: false,
            autoTitlePerTurn: false,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevel: 0,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: stockPeerSpawnDefaults
        })

        const get = await app.request('/api/hub-settings')
        expect(await get.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: false,
            autoTitlePerTurn: false,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevel: 0,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists chat display toggle for owner without changing emit', async () => {
        const { app, dataDir } = await createApp()
        await writeSessionSummaryContractEnabled(dataDir, true)

        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryInChat: true })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: true,
            autoTitlePerTurn: false,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevel: 0,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists the per-turn title toggle on its own', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ autoTitlePerTurn: true })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoTitlePerTurn: true,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            telemetryLevel: 0,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: stockPeerSpawnDefaults
        })

        const get = await app.request('/api/hub-settings')
        expect(await get.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoTitlePerTurn: true,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            telemetryLevel: 0,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: stockPeerSpawnDefaults
        })

        const off = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ autoTitlePerTurn: false })
        })
        expect(off.status).toBe(200)
        expect(await off.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoTitlePerTurn: false,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            telemetryLevel: 0,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('clears all name locks when per-turn mode is re-enabled', async () => {
        const store = new Store(':memory:')
        store.sessions.getOrCreateSession(
            'locked-a',
            { path: '/tmp/a', host: 'h', name: 'Manual A', nameLocked: true },
            null,
            'default'
        )
        store.sessions.getOrCreateSession(
            'unlocked-b',
            { path: '/tmp/b', host: 'h', name: 'Agent B' },
            null,
            'default'
        )
        let cleared = -1
        const { app } = await createApp('default', {
            sessions: {
                clearSessionNameLocks: () => (cleared = store.sessions.clearSessionNameLocks())
            }
        } as unknown as Store)

        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ autoTitlePerTurn: true })
        })
        expect(put.status).toBe(200)
        expect(cleared).toBe(1)

        const sessions = store.sessions.getSessions()
        const locked = sessions.find((s) => s.tag === 'locked-a')
        const unlocked = sessions.find((s) => s.tag === 'unlocked-b')
        expect(locked?.metadata).toMatchObject({ name: 'Manual A' })
        expect((locked?.metadata as Record<string, unknown> | null)?.nameLocked).toBeUndefined()
        expect(unlocked?.metadata).toMatchObject({ name: 'Agent B' })
    })

    it('does not touch name locks for other setting writes', async () => {
        let clearCalls = 0
        const store = fakeStore(() => {
            clearCalls += 1
            return 0
        })
        const { app } = await createApp('default', store)
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryContract: true })
        })
        expect(put.status).toBe(200)
        expect(clearCalls).toBe(0)

        const off = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ autoTitlePerTurn: false })
        })
        expect(off.status).toBe(200)
        expect(clearCalls).toBe(0)
    })

    it('rejects empty body', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        expect(response.status).toBe(400)
    })

    it('persists autoBridgeTransientModelErrors toggle for owner', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ autoBridgeTransientModelErrors: true })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoTitlePerTurn: false,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: true,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevel: 0,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists peer spawn defaults', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                peerSpawnDefaults: {
                    agent: 'cursor',
                    permissionMode: 'yolo',
                    models: { cursor: 'auto' }
                }
            })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoTitlePerTurn: false,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevel: 0,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: {
                agent: 'cursor',
                permissionMode: 'yolo',
                models: {
                    claude: 'sonnet',
                    cursor: 'auto'
                }
            }
        })
    })

    it('clears a saved peer spawn model override with an empty string', async () => {
        const { app } = await createApp()
        await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                peerSpawnDefaults: {
                    agent: 'codex',
                    permissionMode: 'default',
                    models: { codex: 'gpt-5' }
                }
            })
        })

        const clear = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                peerSpawnDefaults: {
                    agent: 'codex',
                    permissionMode: 'default',
                    models: { codex: '' }
                }
            })
        })
        expect(clear.status).toBe(200)
        expect(await clear.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoTitlePerTurn: false,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevel: 0,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: {
                agent: 'codex',
                permissionMode: 'default',
                models: {
                    claude: 'sonnet'
                }
            }
        })
    })

    it('rejects invalid body', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryContract: 'yes' })
        })
        expect(response.status).toBe(400)
    })

    it('rejects combined two-field updates', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                sessionSummaryContract: true,
                autoBridgeTransientModelErrors: true
            })
        })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'Update one hub setting per request' })
    })

    it('rejects retired gemini as peer spawn default agent', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                peerSpawnDefaults: { agent: 'gemini' }
            })
        })
        expect(response.status).toBe(400)
    })

    it('rejects empty body', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        expect(response.status).toBe(400)
    })

    it('rejects non-default namespaces for PUT but allows GET', async () => {
        const { app, dataDir } = await createApp('default')
        await writeSessionSummaryInChatEnabled(dataDir, true)

        const tenantApp = new Hono<WebAppEnv>()
        tenantApp.use('*', async (c, next) => {
            c.set('namespace', 'tenant')
            await next()
        })
        tenantApp.route('/api', createHubSettingsRoutes(dataDir, undefined, fakeStore()))

        const get = await tenantApp.request('/api/hub-settings')
        expect(get.status).toBe(200)
        expect(await get.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: true,
            autoTitlePerTurn: false,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevel: 0,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: stockPeerSpawnDefaults
        })

        const put = await tenantApp.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryContract: true })
        })
        expect(put.status).toBe(403)
    })

    it('persists peer-tools toggle alone without touching other settings', async () => {
        const { app, dataDir } = await createApp()
        await writeSessionSummaryContractEnabled(dataDir, true)
        await writeSessionSummaryInChatEnabled(dataDir, true)

        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ disablePeerTools: true })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: true,
            autoTitlePerTurn: false,
            disablePeerTools: true,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            telemetryLevel: 0,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: stockPeerSpawnDefaults
        })

        const get = await app.request('/api/hub-settings')
        expect(await get.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: true,
            autoTitlePerTurn: false,
            disablePeerTools: true,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            telemetryLevel: 0,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists the bots-only exemption on its own, and reports it as stored', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ peerToolsBotsOnly: true })
        })
        expect(put.status).toBe(200)
        const body = await put.json() as { disablePeerTools: boolean; peerToolsBotsOnly: boolean }
        // The flag is stored as given; it takes effect once the tools are disabled.
        expect(body).toMatchObject({ disablePeerTools: false, peerToolsBotsOnly: true })

        const get = await app.request('/api/hub-settings')
        expect(await get.json()).toMatchObject({ disablePeerTools: false, peerToolsBotsOnly: true })

        // One field per request, like the other settings.
        const both = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ peerToolsBotsOnly: false, disablePeerTools: true })
        })
        expect(both.status).toBe(400)
    })

    it('survives a prior write via settings helpers', async () => {
        const { app, dataDir } = await createApp()
        await writeSessionSummaryContractEnabled(dataDir, true)
        await writeSessionSummaryInChatEnabled(dataDir, true)
        await writeAutoBridgeTransientModelErrorsEnabled(dataDir, true)
        const response = await app.request('/api/hub-settings')
        expect(await response.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: true,
            autoTitlePerTurn: false,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: true,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
                agentAutoUpgrade: true,
            telemetryLevel: 0,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists the translation default for the owner', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ translateInputByDefault: true })
        })
        expect(put.status).toBe(200)
        expect(((await put.json()) as { translateInputByDefault: boolean }).translateInputByDefault).toBe(true)
        const get = await app.request('/api/hub-settings')
        expect(((await get.json()) as { translateInputByDefault: boolean }).translateInputByDefault).toBe(true)
    })

    it('refuses to turn the translation default on without a provider', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'berry-hub-settings-'))
        directories.push(dataDir)
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const engine = { isInputTranslationAvailable: () => false }
        app.route('/api', createHubSettingsRoutes(dataDir, () => engine as never))
        const on = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ translateInputByDefault: true })
        })
        expect(on.status).toBe(400)
        const off = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ translateInputByDefault: false })
        })
        expect(off.status).toBe(200)
    })

    it('opts into developer mode via a single-field telemetryLevel patch', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ telemetryLevel: 2 })
        })
        expect(put.status).toBe(200)
        const body = await put.json() as { telemetryLevel?: number; telemetryLevelSource?: string }
        expect(body.telemetryLevel).toBe(2)
        expect(body.telemetryLevelSource).toBe('file')
        const get = await app.request('/api/hub-settings')
        expect(((await get.json()) as { telemetryLevel?: number }).telemetryLevel).toBe(2)
    })

    it('refuses a telemetryLevel write while the env pin holds', async () => {
        process.env.BERRY_TELEMETRY_LEVEL = '1'
        try {
            const { app } = await createApp()
            const put = await app.request('/api/hub-settings', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ telemetryLevel: 2 })
            })
            expect(put.status).toBe(409)
            expect(((await put.json()) as { code?: string }).code).toBe('telemetry_level_pinned_by_env')
        } finally {
            delete process.env.BERRY_TELEMETRY_LEVEL
        }
    })

    it('keeps telemetryLevel inside the one-field-per-request discipline', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ telemetryLevel: 1, sessionSummaryContract: true })
        })
        expect(put.status).toBe(400)
        expect(((await put.json()) as { error?: string }).error).toBe('Update one hub setting per request')
    })

    it('rejects out-of-range levels via the shared schema', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ telemetryLevel: 9 })
        })
        expect(put.status).toBe(400)
    })

    it('keeps the telemetryLevel patch owner-only', async () => {
        const { app } = await createApp('tenant')
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ telemetryLevel: 1 })
        })
        expect(put.status).toBe(403)
    })

    it('persists the automatic agent-quota refresh toggle', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agentQuotaAutoRefresh: false })
        })
        expect(put.status).toBe(200)
        expect(((await put.json()) as { agentQuotaAutoRefresh: boolean }).agentQuotaAutoRefresh).toBe(false)
        const get = await app.request('/api/hub-settings')
        expect(((await get.json()) as { agentQuotaAutoRefresh: boolean }).agentQuotaAutoRefresh).toBe(false)
    })
    it('refuses a body that carries the auto-upgrade flag beside another setting', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agentAutoUpgrade: false, agentQuotaAutoRefresh: false })
        })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'Update one hub setting per request' })
    })

    it('accepts the auto-upgrade flag on its own', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agentAutoUpgrade: false })
        })
        expect(response.status).toBe(200)
        expect(((await response.json()) as { agentAutoUpgrade: boolean }).agentAutoUpgrade).toBe(false)
    })

})
