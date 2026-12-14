import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createMachinesRoutes } from './machines'

describe('POST /machines/:id/upgrade-runner', () => {
    function buildApp(engine: Partial<SyncEngine>) {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))
        return app
    }

    it('returns upgrade outcome on success and maps unsupported/offline errors', async () => {
        const machine = { id: 'machine-1', namespace: 'default', active: true } as any
        const app = buildApp({
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            upgradeMachineRunner: async (_id, _ns, req) => {
                if (req?.version === '0.0.1') {
                    return { type: 'error', message: 'Runner does not support OTA yet', code: 'upgrade_unsupported' }
                }
                return {
                    type: 'success',
                    result: {
                        status: 'upgraded',
                        currentVersion: '0.1.6',
                        targetVersion: '0.1.7',
                        message: 'Runner upgraded to 0.1.7; handing over cleanly',
                        handoffTriggered: true,
                    },
                }
            },
        })

        const ok = await app.request('/api/machines/machine-1/upgrade-runner', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
        })
        expect(ok.status).toBe(200)
        expect(await ok.json()).toEqual({
            status: 'upgraded',
            currentVersion: '0.1.6',
            targetVersion: '0.1.7',
            message: 'Runner upgraded to 0.1.7; handing over cleanly',
            handoffTriggered: true,
        })

        const unsupported = await app.request('/api/machines/machine-1/upgrade-runner', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ version: '0.0.1' }),
        })
        expect(unsupported.status).toBe(409)

        const bad = await app.request('/api/machines/machine-1/upgrade-runner', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ unknownField: 1 }),
        })
        expect(bad.status).toBe(400)
    })
})
