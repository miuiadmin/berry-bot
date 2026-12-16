import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { APP_VERSION } from '@berry/protocol/buildInfo'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createMachinesRoutes } from './machines'

/**
 * The devices page asks one read for the hosts it cannot upgrade over the wire. It must not be cached (a version change
 * is exactly what makes a row appear) and must not be folded into `{ machines }`, whose weak ETag would let a 304 hide
 * the fact.
 */
describe('GET /machines/attended-upgrade', () => {
    function buildApp(engine: Partial<SyncEngine> | null) {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine | null))
        return app
    }

    const old = { id: 'old', namespace: 'default', active: true, metadata: { happyCliVersion: '0.1.9', capabilities: ['workspace-file-access'] } }
    const capable = { id: 'capable', namespace: 'default', active: true, metadata: { happyCliVersion: '0.1.9', capabilities: ['upgrade-runner'] } }

    it('lists only the devices an operator has to visit, with the hub’s own release', async () => {
        const app = buildApp({ getOnlineMachinesByNamespace: () => [old, capable] as any })
        const response = await app.request('/api/machines/attended-upgrade')
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(await response.json()).toEqual({
            targetVersion: APP_VERSION,
            machines: [{
                machineId: 'old',
                fromVersion: '0.1.9',
                targetVersion: APP_VERSION,
                reason: 'no-upgrade-runner',
                command: `berry-bot runner upgrade --version ${APP_VERSION}`,
            }],
        })
    })

    it('asks the namespace it was authorised for, not every machine the hub holds', async () => {
        const asked: string[] = []
        const app = buildApp({ getOnlineMachinesByNamespace: (namespace: string) => { asked.push(namespace); return [old] as any } })
        await app.request('/api/machines/attended-upgrade')
        expect(asked).toEqual(['default'])
    })

    it('says the hub is not connected rather than answering an empty list', async () => {
        const app = buildApp(null)
        const response = await app.request('/api/machines/attended-upgrade')
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({ error: 'Not connected' })
    })
})
