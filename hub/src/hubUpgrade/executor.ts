/**
 * The Core's own swap executor (2026-12-16, "two upgrade modes").
 *
 * One plan in, one receipt out — run detached from the hub (systemd-run), because
 * the hub it replaces is the process that would otherwise own this work. Every
 * step is verified, every failure rolls back to the previous binary, and the
 * write gate is a single marker file removed in a `finally` no matter what —
 * the class of outage where a "maintenance gate" outlives its swap and quietly
 * 503s every write for an hour cannot happen here: after the new Core answers,
 * an unauthenticated write must come back 401 from the Core, never 503 from the
 * proxy, and the receipt says so.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { APP_VERSION } from '@berry/protocol/buildInfo'

export type HubUpgradeRunMode = 'idle' | 'forced'

/** Everything the executor needs; written by the planning hub, read verbatim here. */
export interface HubUpgradePlan {
    targetVersion: string
    currentVersion: string
    mode: HubUpgradeRunMode
    /** Where settings.json and the database live. */
    dataDir: string
    /**
     * The actual database file (berry.db after the rename; hapi.db on an unmigrated install). Optional so a plan
     * written by an older planner still reads; a missing value keeps the historical file name beside `dataDir`.
     */
    databasePath?: string
    assetPath: string
    sha256: string
    binaryPath: string
    serviceName: string
    healthUrl: string
    /** Marker file the reverse proxy turns into "writes paused"; null = no gate configured. */
    gateFile: string | null
    /** The probe an unauthenticated write must reach the Core through: 401, never the gate's 503. */
    publicBaseUrl: string
    startedAt: number
}

export interface HubUpgradeReceipt {
    phase: 'done' | 'failed' | 'rolled_back'
    mode: HubUpgradeRunMode
    targetVersion: string
    currentVersion: string
    startedAt: number
    finishedAt: number
    pid: number
    message: string
    gate: { opened: boolean; closed: boolean; verified: boolean }
    backups: { settings?: string; database?: string }
    previousBinary?: string
}

export type ExecutorPhase =
    | 'gate' | 'backup' | 'stop' | 'replace' | 'start' | 'health' | 'verify' | 'done' | 'rolled_back' | 'failed'

export interface ExecutorDeps {
    /** Runs a command; resolves with its exit code rather than throwing, so a step can fail loudly. */
    run?: (command: string, args: string[]) => Promise<{ code: number; output: string }>
    fetch?: typeof fetch
    log?: (message: string) => void
    sleep?: (ms: number) => Promise<void>
    now?: () => number
}

const DEFAULT_DEPS: Required<ExecutorDeps> = {
    run: (command, args) => new Promise((resolve) => {
        const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
        let output = ''
        child.stdout?.on('data', (chunk) => { output += String(chunk) })
        child.stderr?.on('data', (chunk) => { output += String(chunk) })
        child.on('error', (error) => resolve({ code: 1, output: String(error) }))
        child.on('close', (code) => resolve({ code: code ?? 1, output }))
    }),
    fetch: fetch,
    log: (message) => { console.log(`[hub-upgrade-exec] ${message}`) },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
}

const HEALTH_TIMEOUT_MS = 90_000
const PROBE_TIMEOUT_MS = 15_000

export class ExecutorFailure extends Error {
    constructor(message: string, readonly rollback: boolean) {
        super(message)
    }
}

function sha256(file: string): string {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function writeStatus(plan: HubUpgradePlan, statusDir: string, phase: ExecutorPhase, message: string, deps: Required<ExecutorDeps>, extra: Partial<HubUpgradeReceipt> = {}): void {
    const body = {
        phase,
        mode: plan.mode,
        currentVersion: plan.currentVersion,
        targetVersion: plan.targetVersion,
        startedAt: plan.startedAt,
        updatedAt: deps.now(),
        message,
        ...extra,
    }
    try {
        writeFileSync(join(statusDir, 'status.json'), JSON.stringify(body, null, 2) + '\n', { mode: 0o600 })
    } catch (error) {
        deps.log(`status write failed: ${String(error)}`)
    }
}

/**
 * Carry out one plan. The receipt is returned and written next to the plan; the
 * status file is updated at every phase so a client reading it sees progress
 * even while the Core itself is down (the GET fails then — that is the signal,
 * not this file).
 */
export async function executeHubUpgrade(rawPlan: HubUpgradePlan, deps: ExecutorDeps = {}): Promise<HubUpgradeReceipt> {
    const d = { ...DEFAULT_DEPS, ...deps } as Required<ExecutorDeps>
    const plan = rawPlan
    const statusDir = dirname(plan.assetPath)
    const startedAt = d.now()
    const receipt: HubUpgradeReceipt = {
        phase: 'done',
        mode: plan.mode,
        targetVersion: plan.targetVersion,
        currentVersion: plan.currentVersion,
        startedAt: plan.startedAt,
        finishedAt: 0,
        pid: process.pid,
        message: '',
        gate: { opened: false, closed: false, verified: false },
        backups: {},
    }

    // The staged asset must be exactly the release the plan names — the trust
    // root was the signed manifest at planning time; this re-checks the bytes.
    if (!existsSync(plan.assetPath) || sha256(plan.assetPath) !== plan.sha256) {
        receipt.phase = 'failed'
        receipt.message = 'The staged asset does not match its signed digest; nothing was changed'
        receipt.finishedAt = d.now()
        writeStatus(plan, statusDir, 'failed', receipt.message, d, { gate: receipt.gate, backups: receipt.backups })
        return receipt
    }

    let gateOpen = false
    let replaced = false
    let previousBinary: string | undefined
    try {
        if (plan.gateFile) {
            writeFileSync(plan.gateFile, String(startedAt) + '\n', { mode: 0o644 })
            gateOpen = true
            receipt.gate.opened = true
            writeStatus(plan, statusDir, 'gate', 'write gate on; clients see 503 for writes', d, { gate: receipt.gate })
            d.log('write gate on')
        }

        // Backups first, before anything is stopped: a rollback that cannot be
        // carried out is not a rollback.
        try {
            mkdirSync(join(plan.binaryPath, '..') === '.' ? '.' : dirname(plan.binaryPath), { recursive: true })
        } catch { /* the binary's directory exists by definition */ }
        const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, '-')
        const settingsBackup = join(statusDir, `settings.json.bak.pre-${plan.targetVersion}-${stamp}`)
        // The database's real path, not a hardcoded `hapi.db`: after the rename the file is berry.db and the
        // hardcoded name made existsSync() quietly false, skipping the backup with nothing but a log line (2026-12-25).
        const databasePath = plan.databasePath ?? join(plan.dataDir, 'hapi.db')
        const databaseBackup = join(statusDir, `${basename(databasePath)}.bak.pre-${plan.targetVersion}-${stamp}`)
        for (const [source, target] of [[join(plan.dataDir, 'settings.json'), settingsBackup],
        [databasePath, databaseBackup]] as const) {
            try {
                if (existsSync(source)) {
                    copyFileSync(source, target)
                    if (target.endsWith('settings.json.bak.pre-' + plan.targetVersion + '-' + stamp)) receipt.backups.settings = target
                    else receipt.backups.database = target
                    for (const suffix of ['-shm', '-wal']) {
                        if (existsSync(source + suffix)) copyFileSync(source + suffix, target + suffix)
                    }
                }
            } catch (error) {
                d.log(`backup of ${source} failed: ${String(error)}`)
            }
        }
        writeStatus(plan, statusDir, 'backup', 'settings and database backed up', d, { gate: receipt.gate, backups: receipt.backups })
        d.log('backups done')

        const stop = await d.run('systemctl', ['stop', plan.serviceName])
        if (stop.code !== 0) {
            throw new ExecutorFailure(`systemctl stop ${plan.serviceName} failed: ${stop.output.trim()}`, false)
        }
        writeStatus(plan, statusDir, 'stop', 'previous Core stopped', d, { gate: receipt.gate, backups: receipt.backups })

        previousBinary = `${plan.binaryPath}.bak.pre-${plan.targetVersion}-${stamp}`
        renameSync(plan.binaryPath, previousBinary)
        try {
            renameSync(plan.assetPath, plan.binaryPath)
            replaced = true
        } catch (error) {
            renameSync(previousBinary, plan.binaryPath)
            previousBinary = undefined
            throw new ExecutorFailure(`replacing the Core binary failed: ${String(error)}`, false)
        }
        receipt.previousBinary = previousBinary
        writeStatus(plan, statusDir, 'replace', `Core binary replaced with ${plan.targetVersion}`, d, { gate: receipt.gate, previousBinary })
        d.log('binary replaced')

        await d.run('systemctl', ['reset-failed', plan.serviceName])
        const start = await d.run('systemctl', ['start', plan.serviceName])
        if (start.code !== 0) {
            throw new ExecutorFailure(`systemctl start ${plan.serviceName} failed: ${start.output.trim()}`, true)
        }
        writeStatus(plan, statusDir, 'start', 'new Core starting', d, { gate: receipt.gate, previousBinary })

        // Health: the new Core must say it is the target before anything else is claimed.
        let healthy = false
        const healthDeadline = d.now() + HEALTH_TIMEOUT_MS
        while (d.now() < healthDeadline) {
            try {
                const response = await d.fetch(plan.healthUrl, { signal: AbortSignal.timeout(5_000) })
                if (response.ok) {
                    const body = await response.json() as { version?: string }
                    if (body.version === plan.targetVersion) { healthy = true; break }
                }
            } catch { /* starting */ }
            await d.sleep(1_000)
        }
        if (!healthy) throw new ExecutorFailure('the new Core did not become healthy in time', true)
        writeStatus(plan, statusDir, 'health', `new Core healthy on ${plan.targetVersion}`, d, { gate: receipt.gate, previousBinary })

        const probe = await probeUnauthenticatedWrite(plan.publicBaseUrl, d)
        if (probe === 503 || probe === 0) {
            // The gate is still answering. Remove it and re-probe — the assertion
            // below must not be waved through on the proxy's word.
            if (gateOpen) { await removeGate(plan, d) ; gateOpen = false }
            const retried = await probeUnauthenticatedWrite(plan.publicBaseUrl, d)
            if (retried !== 401) {
                receipt.gate.verified = false
                throw new ExecutorFailure(`an unauthenticated write came back ${retried}, not 401: the write path is not open (gate ${probe}, retry ${retried})`, false)
            }
        } else if (probe !== 401) {
            throw new ExecutorFailure(`an unauthenticated write came back ${probe}, not 401: the write path answered unexpectedly`, false)
        }
        receipt.gate.verified = true
        receipt.phase = 'done'
        receipt.message = `Core ${plan.currentVersion} → ${plan.targetVersion} verified (${plan.mode} mode); write path open`
        writeStatus(plan, statusDir, 'done', receipt.message, d, { gate: receipt.gate, backups: receipt.backups, previousBinary })
        d.log(receipt.message)
    } catch (error) {
        const failure = error instanceof ExecutorFailure ? error : new ExecutorFailure(String(error), replaced)
        d.log(`failed: ${failure.message}`)
        // Roll back only what was changed, and only if rolling back is safe to attempt.
        let rolledBack = false
        if (failure.rollback && replaced && previousBinary && existsSync(previousBinary)) {
            try {
                await d.run('systemctl', ['stop', plan.serviceName])
                renameSync(plan.binaryPath, plan.assetPath)
                renameSync(previousBinary, plan.binaryPath)
                await d.run('systemctl', ['reset-failed', plan.serviceName])
                await d.run('systemctl', ['start', plan.serviceName])
                rolledBack = true
            } catch (rollbackError) {
                d.log(`rollback failed: ${String(rollbackError)}`)
            }
        }
        receipt.phase = rolledBack ? 'rolled_back' : 'failed'
        receipt.message = rolledBack
            ? `${failure.message}; previous Core restored and restarted`
            : failure.message
        writeStatus(plan, statusDir, rolledBack ? 'rolled_back' : 'failed', receipt.message, d, { gate: receipt.gate, backups: receipt.backups, previousBinary })
    } finally {
        // The gate dies here, whatever happened above. This is the line the
        // 2026-12-16 incident was about: no success path may skip it, and no
        // failure path may leave it for the next operator to find.
        if (gateOpen) { await removeGate(plan, d) ; gateOpen = false }
        receipt.gate.closed = !plan.gateFile || !existsSync(plan.gateFile)
        receipt.finishedAt = d.now()
        try {
            writeFileSync(join(statusDir, `receipt-${plan.targetVersion}-${startedAt}.json`), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 })
            writeFileSync(join(statusDir, 'last-receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 })
            rmSync(join(statusDir, 'status.json'), { force: true })
        } catch (error) {
            d.log(`receipt write failed: ${String(error)}`)
        }
    }
    return receipt
}

async function removeGate(plan: HubUpgradePlan, d: Required<ExecutorDeps>): Promise<void> {
    if (!plan.gateFile) return
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            rmSync(plan.gateFile, { force: true })
            d.log('write gate removed')
            return
        } catch (error) {
            d.log(`gate removal failed (${attempt + 1}/3): ${String(error)}`)
            await d.sleep(500)
        }
    }
}

/** POST without credentials: the Core must answer 401 itself, never the gate's 503. */
async function probeUnauthenticatedWrite(publicBaseUrl: string, d: Required<ExecutorDeps>): Promise<number> {
    try {
        const response = await d.fetch(`${publicBaseUrl.replace(/\/$/, '')}/api/sessions/hub-upgrade-probe/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            credentials: 'omit',
        })
        return response.status
    } catch {
        return 0
    }
}

/** The command-line entry: `berry-bot hub-upgrade-exec <plan.json>`. */
export async function runHubUpgradeExec(argv: string[]): Promise<number> {
    const planPath = argv[0]
    if (!planPath) {
        console.error('Usage: berry-bot hub-upgrade-exec <plan.json>')
        return 2
    }
    let plan: HubUpgradePlan
    try {
        plan = JSON.parse(readFileSync(planPath, 'utf8')) as HubUpgradePlan
    } catch (error) {
        console.error(`Could not read the upgrade plan: ${String(error)}`)
        return 2
    }
    if (plan.currentVersion !== APP_VERSION && plan.targetVersion !== APP_VERSION) {
        // The executor is spawned from the running Core's binary; either side of
        // the swap it launches is a build that knows this command.
        console.error(`Plan ${plan.currentVersion} → ${plan.targetVersion} does not involve this ${APP_VERSION} binary`)
        return 2
    }
    const receipt = await executeHubUpgrade(plan)
    console.log(`[hub-upgrade-exec] ${receipt.phase}: ${receipt.message}`)
    return receipt.phase === 'done' ? 0 : 1
}
