import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { z } from 'zod'
import { withSettingsFileLock } from '@berry/protocol/settingsFileLock'
import { configuration } from '@/configuration'

const distribution = z.enum(['headless', 'desktop'])
export type RunnerDistribution = z.infer<typeof distribution>
const installation = z.object({
    format: z.literal(1),
    scope: z.string().regex(/^[a-f0-9]{64}$/),
    owner: distribution,
    generation: z.number().int().positive(),
    enabled: z.boolean(),
    remoteAccess: z.boolean(),
    workspaceRoot: z.string().min(1).optional(),
    desktopConsent: z.boolean().optional(),
    updateRequest: z.object({
        id: z.string().uuid(), requestedAt: z.number().int().positive(),
        version: z.string().regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/).max(96).optional()
    }).strict().optional(),
    transfer: z.object({
        id: z.string().uuid(), from: distribution, to: distribution,
        phase: z.literal('prepared'), rollbackPath: z.string().min(1), pid: z.number().int().positive()
    }).optional()
}).strict()
export type RunnerInstallation = z.infer<typeof installation>

// One service home for both packages. No bearer tokens or platform credentials in the journal.
export function runnerScope(machineId: string, core = configuration.apiUrl, token = configuration.cliApiToken): string {
    if (!machineId.trim() || !core.trim()) throw new Error('Unknown runner management scope')
    const user = userInfo()
    const trimmed = token?.trim() ?? ''
    const separator = trimmed.lastIndexOf(':')
    const namespace = separator < 0 ? 'default' : trimmed.slice(separator + 1)
    if (separator === 0 || !namespace || namespace.trim() !== namespace) throw new Error('Unknown runner namespace')
    return createHash('sha256').update(JSON.stringify([core, namespace, user.uid, user.username, machineId])).digest('hex')
}

const journal = () => `${configuration.runnerStateFile}.installation.json`
const stopped = () => `${configuration.runnerStateFile}.stopped`
export const runnerManuallyStopped = () => existsSync(stopped())
export function markRunnerStopped(): void {
    try {
        writeFileSync(stopped(), String(Date.now()), { flag: 'wx', mode: 0o600, flush: true })
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
}

export function withServiceLock<T>(work: () => Promise<T>): Promise<T> {
    return withSettingsFileLock(journal(), work)
}

export function resumeRunnerInstallation(): Promise<void> {
    return withServiceLock(async () => {
        const found = readRunnerInstallation()
        const state = found && recover(found)
        if (state && (!state.enabled || !state.remoteAccess || state.owner !== (process.env.BERRY_AGENT_DISTRIBUTION ?? 'headless'))) throw new Error('Service not authorized or transfer pending')
        rmSync(stopped(), { force: true })
    })
}

export function readRunnerInstallation(): RunnerInstallation | null {
    if (!existsSync(journal())) return null
    return installation.parse(JSON.parse(readFileSync(journal(), 'utf8')))
}

function persist(state: RunnerInstallation): RunnerInstallation {
    const checked = installation.parse(state)
    const tmp = `${journal()}.${randomUUID()}`
    try {
        writeFileSync(tmp, JSON.stringify(checked), { mode: 0o600, flag: 'wx', flush: true })
        renameSync(tmp, journal())
    } finally {
        rmSync(tmp, { force: true })
    }
    return checked
}

function live(pid: number): boolean {
    try { process.kill(pid, 0); return true } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
        throw error
    }
}

// A suspended updater can outlive the library's mtime lease. A live PID is a veto,
// never proof that the process is ours. Only a confirmed exit permits reclamation.
function withUpdateLock<T>(work: () => Promise<T>): Promise<T> {
    const path = `${journal()}.update`
    return withSettingsFileLock(path, async () => {
        if (existsSync(path)) {
            const holder = Number(readFileSync(path, 'utf8'))
            if (!Number.isSafeInteger(holder) || holder <= 0 || live(holder)) throw new Error('Update ownership uncertain')
            rmSync(path)
        }
        writeFileSync(path, String(process.pid), { mode: 0o600, flag: 'wx' })
        try { return await work() } finally { rmSync(path, { force: true }) }
    })
}

function verifyIdle(): void {
    const path = configuration.runnerStateFile
    for (const file of [path, `${path}.lock`]) {
        if (!existsSync(file)) continue
        const raw = readFileSync(file, 'utf8')
        const pid = file === path ? JSON.parse(raw).pid : Number(raw)
        if (!Number.isSafeInteger(pid) || pid <= 0 || live(pid)) throw new Error('Service busy or ownership uncertain; defer transfer')
    }
}

function recover(state: RunnerInstallation): RunnerInstallation {
    if (!state.transfer) return state
    if (state.owner !== state.transfer.from || live(state.transfer.pid)) throw new Error('Installation transfer pending')
    verifyIdle()
    // Only the final atomic rename changes owner. An interrupted preparation leaves the original package intact.
    return persist({ ...state, transfer: undefined, generation: state.generation + 1 })
}

/** Called by the privileged installer, not the window. No implicit grant on first installation. */
export function configureRunnerInstallation(input: {
    scope: string, owner: RunnerDistribution, enabled: boolean, remoteAccess: boolean, expectedGeneration: number
}): Promise<RunnerInstallation> {
    return withUpdateLock(() => withServiceLock(async () => {
        verifyIdle()
        const old = readRunnerInstallation()
        if (old && (old.scope !== input.scope || old.owner !== input.owner || old.transfer)) throw new Error('Installation owner mismatch')
        if ((old?.generation ?? 0) !== input.expectedGeneration) throw new Error('Stale installation generation')
        return persist({ format: 1, generation: input.expectedGeneration + 1, owner: input.owner, scope: input.scope,
            enabled: input.enabled, remoteAccess: input.remoteAccess, updateRequest: old?.updateRequest })
    }))
}

/** Stage the signed target beside the old package first; verify must not remove the rollback point. */
export function transferRunnerInstallation(input: {
    scope: string, to: RunnerDistribution, expectedGeneration: number, confirmed: boolean, rollbackPath: string,
    verify: () => Promise<boolean>
}): Promise<RunnerInstallation> {
    return withUpdateLock(() => withServiceLock(async () => {
        const old = readRunnerInstallation()
        if (!input.confirmed || !old || old.scope !== input.scope || old.generation !== input.expectedGeneration
            || old.owner === input.to || old.transfer || old.updateRequest) throw new Error('Unconfirmed or stale installation transfer')
        verifyIdle()
        const generation = old.generation + 1
        persist({ ...old, generation, transfer: { id: randomUUID(), from: old.owner, to: input.to,
            phase: 'prepared', rollbackPath: input.rollbackPath, pid: process.pid } })
        try {
            if (!await input.verify()) throw new Error('Target installation verification failed')
            verifyIdle()
            return persist({ ...old, generation, owner: input.to, workspaceRoot: undefined, desktopConsent: undefined })
        } catch (error) {
            persist({ ...old, generation })
            throw error
        }
    }))
}

/** Run before acquiring the legacy PID lock, under withServiceLock. */
export function checkRunnerStartup(): void {
    if (runnerManuallyStopped()) throw new Error('Runner manually stopped; explicit resume required')
    const found = readRunnerInstallation()
    const state = found && recover(found)
    const owner = distribution.parse(process.env.BERRY_AGENT_DISTRIBUTION ?? 'headless')
    if ((state?.owner ?? 'headless') !== owner || (state && (!state.enabled || !state.remoteAccess))) {
        throw new Error('Runner distribution not enabled for remote access')
    }
}

/** The first legacy headless start already has CLI authorization and a registered machine. */
export function bindRunnerInstallation(machineId: string): Promise<RunnerInstallation> {
    return withServiceLock(async () => {
        checkRunnerStartup()
        const scope = runnerScope(machineId)
        const old = readRunnerInstallation()
        if (old && old.scope !== scope) throw new Error('Runner management scope mismatch')
        return old ?? persist({ format: 1, scope, generation: 1, owner: 'headless', enabled: true, remoteAccess: true })
    })
}

export function withRunnerUpdate<T>(owner: RunnerDistribution, work: () => Promise<T>): Promise<T> {
    return withUpdateLock(async () => {
        await withServiceLock(async () => {
            const found = readRunnerInstallation()
            const state = found && recover(found)
            if ((state?.owner ?? 'headless') !== owner || (!state && process.env.BERRY_AGENT_DISTRIBUTION === 'desktop')) throw new Error(`Update managed by ${state?.owner ?? 'headless'} installer`)
        })
        return work()
    })
}

/** Only a release hint crosses to Desktop. The coordinator owns channel, signature and policy. */
export function requestDesktopUpdate(version?: string): Promise<string | null> {
    return withServiceLock(async () => {
        const found = readRunnerInstallation()
        const state = found && recover(found)
        if (state?.owner !== 'desktop') return null
        if (state.updateRequest) {
            if (state.updateRequest.version !== version) throw new Error('Another Desktop update is pending')
            return state.updateRequest.id
        }
        const updateRequest = { id: randomUUID(), requestedAt: Date.now(), version }
        persist({ ...state, updateRequest })
        return updateRequest.id
    })
}

/** Acknowledge only after the coordinator has durably taken responsibility for this exact request. */
export function acknowledgeDesktopUpdate(id: string): Promise<void> {
    return withServiceLock(async () => {
        const state = readRunnerInstallation()
        if (state?.owner !== 'desktop' || state.transfer || state.updateRequest?.id !== id) {
            throw new Error('Stale Desktop update request')
        }
        persist({ ...state, updateRequest: undefined })
    })
}

// Transfer authorization alone never changes the service owner. Commit only after a verified start.
export function authorizeDesktopTransfer(scope: string, generation: number): Promise<void> {
    return withUpdateLock(() => withServiceLock(async () => {
        verifyIdle()
        const old = readRunnerInstallation()
        if (!old || old.scope !== scope || old.owner !== 'headless' || old.transfer || old.generation !== generation) {
            throw new Error('Stale transfer request')
        }
        persist({ ...old, generation: generation + 1, desktopConsent: true })
    }))
}

const startBackup = () => `${journal()}.start-rollback`
export function withDesktopStart(input: { scope: string; generation: number; root: string },
    start: (generation: number) => Promise<void>, undo: () => Promise<void>): Promise<void> {
    return withUpdateLock(async () => {
        const generation = await withServiceLock(async () => {
            verifyIdle()
            const old = readRunnerInstallation()
            if (old?.transfer || (old && old.scope !== input.scope) || (old?.generation ?? 0) !== input.generation
                || (old?.owner === 'headless' && !old.desktopConsent)) throw new Error('Stale or unapproved desktop activation')
            if (existsSync(startBackup())) throw new Error('Interrupted desktop activation; stop the service to roll back first')
            writeFileSync(startBackup(), JSON.stringify(old), { mode: 0o600, flag: 'wx', flush: true })
            const active = persist({ format: 1, owner: 'desktop', scope: input.scope, generation: input.generation + 1,
                enabled: true, remoteAccess: true, workspaceRoot: input.root, updateRequest: old?.updateRequest })
            rmSync(stopped(), { force: true })
            return active.generation
        })
        try {
            await start(generation)
            await withServiceLock(async () => {
                if (readRunnerInstallation()?.generation !== generation || runnerManuallyStopped()) throw new Error('Service start superseded')
                rmSync(startBackup())
            })
        } catch (error) {
            markRunnerStopped()
            await undo()
            await rollbackInterruptedDesktopStart()
            throw error
        }
    })
}

// Caller owns the update lock; an uncertain live process always prevents a transfer.
export function rollbackInterruptedDesktopStart(): Promise<void> {
    return withServiceLock(async () => {
        if (!existsSync(startBackup())) return
        verifyIdle()
        const old = installation.nullable().parse(JSON.parse(readFileSync(startBackup(), 'utf8')))
        const current = readRunnerInstallation()
        if (old && current && old.scope !== current.scope) throw new Error('Unexpected scope during recovery')
        if (old) persist({ ...old, generation: (current?.generation ?? old.generation) + 1, desktopConsent: undefined })
        else rmSync(journal(), { force: true })
        rmSync(startBackup())
    })
}
