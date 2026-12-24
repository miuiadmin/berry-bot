import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, existsSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeHubUpgrade, type ExecutorDeps, type HubUpgradePlan } from './executor'

function setup(overrides?: { probeStatus?: number }) {
    const dir = mkdtempSync(join(tmpdir(), 'hub-upgrade-exec-'))
    const dataDir = join(dir, 'home')
    mkdirSync(dataDir)
    writeFileSync(join(dataDir, 'settings.json'), '{"token":"x"}')
    writeFileSync(join(dataDir, 'berry.db'), 'database')
    const staging = join(dataDir, 'hub-upgrade', 'staging')
    mkdirSync(staging, { recursive: true })
    writeFileSync(join(staging, 'berry-bot'), 'new-binary-bytes', { mode: 0o755 })
    const binaryPath = join(dir, 'hapi-bin')
    writeFileSync(binaryPath, 'old-binary-bytes', { mode: 0o755 })
    const gateFile = join(dir, 'write-gate')
    const plan: HubUpgradePlan = {
        targetVersion: '0.2.11',
        currentVersion: '0.2.10',
        mode: 'forced',
        dataDir,
        databasePath: join(dataDir, 'berry.db'),
        assetPath: join(staging, 'berry-bot'),
        sha256: '', // filled by the helper below
        binaryPath,
        serviceName: 'hapi-hub',
        healthUrl: 'http://127.0.0.1:3006/health',
        gateFile,
        publicBaseUrl: 'https://berry.example',
        startedAt: 1_000,
    }
    return { dir, dataDir, staging, plan, gateFile, binaryPath }
}

function depsFor(plan: HubUpgradePlan, options: {
    startFails?: boolean
    healthVersion?: string
    probeStatus?: number
    calls?: Array<{ command: string; args: string[] }>
}): ExecutorDeps {
    const sha = { current: 0 }
    return {
        run: async (command, args) => {
            options.calls?.push({ command, args: [...args] })
            if (command === 'systemctl' && args[0] === 'start' && options.startFails) {
                return { code: 1, output: 'unit failed' }
            }
            return { code: 0, output: '' }
        },
        fetch: (async (url: string) => {
            if (url === plan.healthUrl) {
                return new Response(JSON.stringify({ status: 'ok', version: options.healthVersion ?? plan.targetVersion }), { status: 200 })
            }
            return new Response('no', { status: options.probeStatus ?? 401 })
        }) as typeof fetch,
        sleep: async () => { /* no waiting in tests */ },
        now: () => 1_000 + (sha.current += 1),
        log: () => { /* quiet */ },
    }
}

describe('executeHubUpgrade', () => {
    it('swaps the binary, verifies the write path, and always closes the gate', async () => {
        const { dir, plan, gateFile, binaryPath, dataDir } = setup()
        try {
            const { createHash } = await import('node:crypto')
            plan.sha256 = createHash('sha256').update(readFileSync(plan.assetPath)).digest('hex')
            const receipt = await executeHubUpgrade(plan, depsFor(plan, { probeStatus: 401 }))
            expect(receipt.phase).toBe('done')
            expect(receipt.gate).toEqual({ opened: true, closed: true, verified: true })
            expect(readFileSync(binaryPath, 'utf8')).toBe('new-binary-bytes')
            expect(existsSync(gateFile)).toBe(false)
            expect(receipt.backups.settings).toBeTruthy()
            expect(receipt.backups.database).toBeTruthy()
            expect(existsSync(join(dataDir, 'hub-upgrade', 'staging', 'last-receipt.json'))).toBe(true)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('falls back to hapi.db for a plan written before databasePath existed', async () => {
        const { dir, plan, dataDir } = setup()
        try {
            const { createHash } = await import('node:crypto')
            rmSync(join(dataDir, 'berry.db'))
            writeFileSync(join(dataDir, 'hapi.db'), 'legacy-database')
            plan.sha256 = createHash('sha256').update(readFileSync(plan.assetPath)).digest('hex')
            const { databasePath: _dropped, ...legacyPlan } = plan
            const receipt = await executeHubUpgrade(legacyPlan as HubUpgradePlan, depsFor(plan, { probeStatus: 401 }))
            expect(receipt.phase).toBe('done')
            expect(receipt.backups.database).toContain('hapi.db.bak.pre-')
            expect(existsSync(receipt.backups.database!)).toBe(true)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('rolls back to the previous binary when the new Core does not start', async () => {
        const { dir, plan, gateFile, binaryPath } = setup()
        try {
            const { createHash } = await import('node:crypto')
            plan.sha256 = createHash('sha256').update(readFileSync(plan.assetPath)).digest('hex')
            const receipt = await executeHubUpgrade(plan, depsFor(plan, { startFails: true }))
            expect(receipt.phase).toBe('rolled_back')
            expect(readFileSync(binaryPath, 'utf8')).toBe('old-binary-bytes')
            expect(existsSync(gateFile)).toBe(false)
            expect(receipt.gate.closed).toBe(true)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('refuses an asset that does not match the plan digest, changing nothing', async () => {
        const { dir, plan, gateFile, binaryPath } = setup()
        try {
            plan.sha256 = '0'.repeat(64)
            const receipt = await executeHubUpgrade(plan, depsFor(plan, {}))
            expect(receipt.phase).toBe('failed')
            expect(receipt.gate.opened).toBe(false)
            expect(readFileSync(binaryPath, 'utf8')).toBe('old-binary-bytes')
            expect(existsSync(gateFile)).toBe(false)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('removes the gate and fails loudly when the proxy still answers 503 after the swap', async () => {
        // 2026-12-16: a maintenance gate outlived its swap and quietly 503'd
        // every write for an hour. Here the proxy answers 503 on the first
        // probe (the gate file could not be removed in one shot): the executor
        // must still end with no gate on disk, and the receipt must say the
        // write path was not verified rather than claim success.
        const { dir, plan, gateFile, binaryPath } = setup()
        try {
            const { createHash } = await import('node:crypto')
            plan.sha256 = createHash('sha256').update(readFileSync(plan.assetPath)).digest('hex')
            const receipt = await executeHubUpgrade(plan, depsFor(plan, { probeStatus: 503 }))
            expect(receipt.phase).toBe('failed')
            expect(receipt.gate.verified).toBe(false)
            expect(receipt.gate.closed).toBe(true)
            expect(existsSync(gateFile)).toBe(false)
            expect(readFileSync(binaryPath, 'utf8')).toBe('new-binary-bytes')
            expect(receipt.message).toContain('not 401')
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('leaves no gate behind when stopping the service fails before anything changed', async () => {
        const { dir, plan, gateFile, binaryPath } = setup()
        try {
            const { createHash } = await import('node:crypto')
            plan.sha256 = createHash('sha256').update(readFileSync(plan.assetPath)).digest('hex')
            const calls: Array<{ command: string; args: string[] }> = []
            const deps = depsFor(plan, { calls })
            const failing: ExecutorDeps = {
                ...deps,
                run: async (command, args) => {
                    if (command === 'systemctl' && args[0] === 'stop') return { code: 1, output: 'busy' }
                    return { code: 0, output: '' }
                },
            }
            const receipt = await executeHubUpgrade(plan, failing)
            expect(receipt.phase).toBe('failed')
            expect(existsSync(gateFile)).toBe(false)
            expect(readFileSync(binaryPath, 'utf8')).toBe('old-binary-bytes')
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
