import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { createKeyPairForTest, signManifest } from './manifestTestUtils'
import { otaAssetNameForThisProcess } from '@berry/protocol/otaManifest'
import { APP_VERSION } from '@berry/protocol/buildInfo'
import { HubUpgradeService, type HubUpgradeServiceOptions } from './service'

/** The next patch above whatever this build is: a target the service must accept as newer. */
function nextPatch(version: string): string {
    const [major, minor, patch] = version.split('.').map(Number)
    return `${major}.${minor}.${(patch ?? 0) + 1}`
}
const TARGET_VERSION = nextPatch(APP_VERSION)
import { Store } from '../store'

function tarWithBerryBot(bytes: Buffer): Buffer {
    const header = Buffer.alloc(512)
    header.write('berry-bot', 0, 'utf8')
    header.write(octal(bytes.length), 124, 'utf8')
    header[156] = 48
    const body = Buffer.concat([bytes, Buffer.alloc(Math.ceil(bytes.length / 512) * 512 - bytes.length)])
    return gzipSync(Buffer.concat([header, body, Buffer.alloc(1024)]))
}

function octal(size: number): string {
    return size.toString(8).padStart(11, '0') + '\0'
}

async function setupService(overrides?: Partial<HubUpgradeServiceOptions> & { manifestVersion?: string }) {
    const dir = mkdtempSync(join(tmpdir(), 'hub-upgrade-service-'))
    const store = new Store(':memory:')
    const { privateKey, publicKey } = createKeyPairForTest()
    const binary = Buffer.from('new-core-binary')
    const archive = tarWithBerryBot(binary)
    const { createHash } = await import('node:crypto')
    const assetName = otaAssetNameForThisProcess(TARGET_VERSION)
    const manifest = signManifest(overrides?.manifestVersion ?? TARGET_VERSION, privateKey, {
        name: assetName,
        size: archive.length,
        sha256: createHash('sha256').update(archive).digest('hex'),
    })
    const launched: Array<{ binaryPath: string; planPath: string }> = []
    const aborted: string[] = []
    const options: HubUpgradeServiceOptions = {
        dataDir: dir,
        databasePath: join(dir, 'berry.db'),
        publicBaseUrl: 'https://berry.example',
        healthUrl: 'http://127.0.0.1:3006/health',
        binaryPath: join(dir, 'berry-bin'),
        serviceName: 'berry-hub',
        gateFile: null,
        store,
        abortSession: async (sessionId) => {
            aborted.push(sessionId)
            // The real stop ends the turn; the drain then sees it closed.
            store.turns.close(sessionId, 2_000, 'idle')
        },
        fetch: (async (url: string) => {
            if (url.endsWith('/ota.json')) return new Response(manifest)
            if (url.endsWith(assetName)) return new Response(archive)
            throw new Error(`unexpected fetch ${url}`)
        }) as typeof fetch,
        launchExecutor: async (binaryPath, planPath) => { launched.push({ binaryPath, planPath }) },
        quietPollIntervalMs: 5,
        forcedDrainPollMs: 1,
        ...overrides,
    }
    const service = new HubUpgradeService({ ...options, manifestKey: publicKey })
    return { service, dir, store, launched, aborted, publicKey, manifest, assetName, archive }
}

describe('HubUpgradeService', () => {
    it('answers a check with the current and target versions from the signed manifest', async () => {
        const { service, dir, store } = await setupService()
        try {
            const check = await service.check({})
            expect(check.currentVersion).toBeTruthy()
            expect(check.targetVersion).toBe(TARGET_VERSION)
        } finally {
            store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('forced mode stops the busy conversations, then hands the swap to the executor', async () => {
        const { service, dir, store, launched, aborted } = await setupService()
        try {
            const session = store.sessions.getOrCreateSession('tag-b', { path: '/tmp/b', host: 'mac' }, null, 'default')
            store.turns.open(session.id, 'default', 1_000, 'hub_prompt')
            const result = await service.start({ mode: 'forced' })
            expect(result.type).toBe('accepted')
            // The stop happens through the caller's abortSession; the staged swap
            // follows asynchronously once the stopped turns have drained.
            for (let i = 0; i < 200 && launched.length === 0; i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 5))
            }
            expect(aborted).toEqual([session.id])
            expect(launched).toHaveLength(1)
            const plan = JSON.parse(readFileSync(launched[0]!.planPath, 'utf8'))
            expect(plan.targetVersion).toBe(TARGET_VERSION)
            expect(plan.mode).toBe('forced')
            expect(plan.binaryPath).toBe(join(dir, 'berry-bin'))
            const staged = readFileSync(join(dir, 'hub-upgrade', 'staging', 'berry-bot'))
            expect(staged.toString()).toBe('new-core-binary')
        } finally {
            store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('idle mode waits for a quiet window before launching the executor', async () => {
        const { service, dir, store, launched } = await setupService()
        try {
            const session = store.sessions.getOrCreateSession('tag-c', { path: '/tmp/c', host: 'mac' }, null, 'default')
            store.turns.open(session.id, 'default', 1_000, 'hub_prompt')
            const result = await service.start({ mode: 'idle' })
            expect(result.type).toBe('accepted')
            // The turn keeps the window busy: no launch while it is open.
            for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
            expect(launched).toHaveLength(0)
            expect(service.status().phase).toBe('waiting_idle')
            // The window turns quiet: the executor is handed the swap.
            store.turns.close(session.id, 2_000, 'idle')
            for (let i = 0; i < 400 && launched.length === 0; i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 5))
            }
            expect(launched).toHaveLength(1)
            expect(service.cancel()).toBe(false)
        } finally {
            store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('refuses a second upgrade while one is already running', async () => {
        const { service, dir, store } = await setupService()
        try {
            const session = store.sessions.getOrCreateSession('tag-d', { path: '/tmp/d', host: 'mac' }, null, 'default')
            store.turns.open(session.id, 'default', 1_000, 'hub_prompt')
            const first = await service.start({ mode: 'idle' })
            expect(first.type).toBe('accepted')
            const second = await service.start({ mode: 'forced' })
            expect(second.type).toBe('refused')
            if (second.type === 'refused') expect(second.code).toBe('already_running')
            expect(service.cancel()).toBe(true)
        } finally {
            store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('reports the last receipt once no upgrade is running', async () => {
        const { service, dir, store, launched } = await setupService()
        try {
            await service.start({ mode: 'forced' })
            for (let i = 0; i < 200 && launched.length === 0; i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 5))
            }
            expect(launched).toHaveLength(1)
            // The executor has the hub's life in its hands from here: the live
            // state keeps saying "switching" until the process goes down.
            expect(service.status().phase).toBe('switching')
            expect(service.inFlight).toBe(true)
        } finally {
            store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('reads the executor receipt as the status after the Core came back', async () => {
        const { service, dir, store } = await setupService()
        try {
            const { mkdirSync, writeFileSync } = await import('node:fs')
            mkdirSync(join(dir, 'hub-upgrade'), { recursive: true })
            writeFileSync(join(dir, 'hub-upgrade', 'last-receipt.json'), JSON.stringify({
                phase: 'done',
                mode: 'idle',
                targetVersion: TARGET_VERSION,
                startedAt: 100,
                finishedAt: 200,
                message: `Core ${APP_VERSION} → ${TARGET_VERSION} verified (idle mode); write path open`,
            }))
            const status = service.status()
            expect(status.phase).toBe('done')
            expect(status.targetVersion).toBe(TARGET_VERSION)
            expect(status.message).toContain('write path open')
        } finally {
            store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
