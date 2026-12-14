import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configuration } from '@/configuration'
import { startRunnerControlServer } from './controlServer'
import { performRunnerUpgrade, runRunnerRollback } from './upgrade'
import {
    acknowledgeDesktopUpdate, bindRunnerInstallation, checkRunnerStartup, configureRunnerInstallation, markRunnerStopped,
    readRunnerInstallation, resumeRunnerInstallation, runnerManuallyStopped, runnerScope,
    transferRunnerInstallation, withRunnerUpdate
} from './installation'

const original = configuration.runnerStateFile
let home: string
beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'runner-owner-'))
    Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.state.json'), configurable: true })
    vi.stubEnv('BERRY_AGENT_DISTRIBUTION', 'headless')
})
afterEach(() => {
    Object.defineProperty(configuration, 'runnerStateFile', { value: original, configurable: true })
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
})

const transfer = (expectedGeneration: number, to: 'headless' | 'desktop' = 'desktop') => ({
    scope: runnerScope('device'), expectedGeneration, to, confirmed: true, rollbackPath: '/original',
    verify: async () => true
})

describe('runner installation arbitration', () => {
    it('binds the device, Core and namespace without storing credentials', async () => {
        expect(runnerScope('d', 'core', 'secret:a')).toBe(runnerScope('d', 'core', 'new:a'))
        expect(runnerScope('d', 'core', 'secret:a')).not.toBe(runnerScope('d', 'core', 'secret:b'))
        expect(runnerScope('d', 'core', 'secret:a')).not.toBe(runnerScope('d', 'other', 'secret:a'))
        await bindRunnerInstallation('device')
        await expect(bindRunnerInstallation('different')).rejects.toThrow(/scope/)
        expect(readFileSync(`${configuration.runnerStateFile}.installation.json`, 'utf8')).not.toContain('device')
    })

    it('requires independent desktop installation, enablement and remote approval', async () => {
        vi.stubEnv('BERRY_AGENT_DISTRIBUTION', 'desktop')
        expect(checkRunnerStartup).toThrow()
        const setup = { scope: runnerScope('device'), owner: 'desktop' as const, enabled: true }
        await configureRunnerInstallation({ ...setup, remoteAccess: false, expectedGeneration: 0 })
        expect(checkRunnerStartup).toThrow()
        await configureRunnerInstallation({ ...setup, remoteAccess: true, expectedGeneration: 1 })
        expect(checkRunnerStartup).not.toThrow()
        await expect(performRunnerUpgrade({ asset: 'never-read', force: true })).resolves.toMatchObject({ status: 'error', message: expect.stringContaining('desktop') })
        await expect(runRunnerRollback()).rejects.toThrow(/desktop/)
    })

    it('forwards updates to Desktop exactly once until durable acknowledgement', async () => {
        await bindRunnerInstallation('device')
        await transferRunnerInstallation(transfer(1))
        const options = { version: 'v1.2.3' }
        const result = await performRunnerUpgrade(options)
        expect(result).toMatchObject({ status: 'check', phase: 'pending', handoffTriggered: false })
        expect(await performRunnerUpgrade(options)).toEqual(result)
        const pending = readRunnerInstallation()?.updateRequest
        expect(pending?.version).toBe('1.2.3')
        await expect(acknowledgeDesktopUpdate('stale')).rejects.toThrow(/Stale/)
        await acknowledgeDesktopUpdate(pending!.id)
        expect(readRunnerInstallation()?.updateRequest).toBeUndefined()
    })

    it('preserves a manual stop across both transfers and rejects stale owners', async () => {
        await bindRunnerInstallation('device')
        markRunnerStopped()
        await transferRunnerInstallation(transfer(1))
        await expect(withRunnerUpdate('headless', async () => true)).rejects.toThrow(/desktop/)
        await expect(transferRunnerInstallation(transfer(1, 'headless'))).rejects.toThrow(/stale/)
        await transferRunnerInstallation(transfer(2, 'headless'))
        expect(checkRunnerStartup).toThrow(/manually/)
        await resumeRunnerInstallation()
        expect(checkRunnerStartup).not.toThrow()
    })

    it('does not transfer live services and restores the prior owner on failed verification', async () => {
        await bindRunnerInstallation('device')
        const lock = `${configuration.runnerStateFile}.lock`
        writeFileSync(lock, String(process.pid))
        await expect(transferRunnerInstallation(transfer(1))).rejects.toThrow(/busy/)
        rmSync(lock)
        await expect(transferRunnerInstallation({ ...transfer(1), verify: async () => false })).rejects.toThrow(/verification/)
        expect(readRunnerInstallation()).toMatchObject({ owner: 'headless', generation: 2 })
    })

    it('recovers interrupted preparation only with no live service and fails closed on corrupt state', async () => {
        const old = await bindRunnerInstallation('device')
        const path = `${configuration.runnerStateFile}.installation.json`
        writeFileSync(path, JSON.stringify({ ...old, transfer: { id: 'ac2a94e9-dce9-470f-a533-680b24f6aa60', pid: 2147483647,
            from: 'headless', to: 'desktop', phase: 'prepared', rollbackPath: '/original' } }))
        expect(checkRunnerStartup).not.toThrow()
        expect(readRunnerInstallation()).toMatchObject({ owner: 'headless', generation: 2 })
        writeFileSync(path, '{')
        expect(checkRunnerStartup).toThrow()
    })

    it('serializes concurrent update entry points', async () => {
        await bindRunnerInstallation('device')
        let active = 0
        const work = async () => {
            expect(++active).toBe(1)
            await new Promise(resolve => setTimeout(resolve, 20))
            active--
        }
        await Promise.all([withRunnerUpdate('headless', work), withRunnerUpdate('headless', work)])
    })

    it('rejects stale or missing local capabilities before invoking control handlers', async () => {
        const server = await startRunnerControlServer({ controlKey: 'current', canManage: () => !runnerManuallyStopped(),
            getChildren: () => [], stopSession: vi.fn(), spawnSession: vi.fn(), requestShutdown: markRunnerStopped,
            onHappySessionWebhook: vi.fn() })
        try {
            const stop = (authorization: string) => fetch(`http://127.0.0.1:${server.port}/stop`, { method: 'POST', headers: { authorization } })
            expect((await stop('')).status).toBe(403)
            expect((await stop('Bearer stale')).status).toBe(403)
            expect(runnerManuallyStopped()).toBe(false)
            expect((await stop('Bearer current')).status).toBe(200)
            expect(runnerManuallyStopped()).toBe(true)
            expect((await stop('Bearer current')).status).toBe(409)
        } finally { await server.stop() }
    })
})

describe('desktop activation transaction', () => {
    it('retains the original owner on failed activation and requires renewed consent', async () => {
        const install = await import('./installation')
        const before = await bindRunnerInstallation('device')
        await install.authorizeDesktopTransfer(before.scope, before.generation)
        const input = { generation: 2, scope: before.scope, root: '/project' }
        expect(readRunnerInstallation()?.owner).toBe('headless')
        const undo = vi.fn(async () => {})
        await expect(install.withDesktopStart(input, async () => { throw new Error('registration failed') }, undo)).rejects.toThrow('registration failed')
        expect(undo).toHaveBeenCalledOnce()
        expect(readRunnerInstallation()).toMatchObject({ owner: 'headless', scope: before.scope })
        expect(readRunnerInstallation()?.desktopConsent).toBeUndefined()
        expect(runnerManuallyStopped()).toBe(true)
    })
    it('keeps workspace and generation only after the background process was checked', async () => {
        const install = await import('./installation')
        await install.withDesktopStart({ scope: runnerScope('desktop'), generation: 0, root: '/chosen' }, async generation => {
            expect(readRunnerInstallation()?.generation).toBe(generation)
        }, async () => { throw new Error('unexpected') })
        expect(readRunnerInstallation()).toMatchObject({ owner: 'desktop', workspaceRoot: '/chosen', generation: 1 })
    })
})
