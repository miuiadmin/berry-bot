import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
    ApplyAgentModelConfigRequestSchema,
    type AgentModelConfigFlavor,
    type AgentModelFlavorApplyResult,
    type ApplyAgentModelConfigRequest,
    type ApplyAgentModelConfigResponse,
    type DshModelConfig,
    type InspectAgentModelConfigResponse,
    type MachineAgentModelConfigFlavorReport,
    type MachineAgentModelConfigReport,
} from '@berry/protocol/agentModelConfig'
import { getClaudeSettingsPath } from '@/claude/utils/claudeSettings'
import { invalidateClaudeModelsCache } from '@/modules/common/claudeModels'
import { invalidateDshModelsCache } from '@/modules/common/dshModels'
import { applyClaudeModelConfig, checkClaudeDrift, inspectClaudeModelConfig } from './claudeWriter'
import {
    applyDshModelConfig,
    checkDshDrift,
    inspectDshModelConfig,
    resolveDshLaunch,
    runDshCommand,
    type DshDriftCache,
    type RunDsh,
} from './dshConfig'
import { managedDshOverlayPath } from './dshEnv'
import { AgentModelConfigStateStore, type AgentModelConfigLocalState, type ClaudeAppliedState } from './state'

type FileStamp = { mtimeMs: number; size: number; ctimeMs: number }

export type AgentModelConfigServiceOptions = {
    baseDir: string
    claudeSettingsPath?: string
    /** Defaults to `<baseDir>/dsh-overlay.yml`. */
    dshOverlayPath?: string
    /** The environment both writers consult: launch arguments, `DSH_HOME`, same-name variables. */
    runnerEnv?: NodeJS.ProcessEnv
    /** Starts dsh for `--dump-config`. A test supplies its own. */
    runDsh?: RunDsh
    now?: () => number
    onCacheInvalidate?: () => void
}

async function readStatStamp(filePath: string): Promise<FileStamp | null> {
    try {
        const st = await stat(filePath)
        return { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs }
    } catch {
        return null
    }
}

function sameStamp(a: FileStamp | null, b: FileStamp | null): boolean {
    if (a === null || b === null) return a === b
    return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ctimeMs === b.ctimeMs
}

function errorText(error: unknown, fallback: string): string {
    return (error instanceof Error ? error.message : fallback).slice(0, 500)
}

/**
 * Where the Claude writer may write. Resolved when first needed (not at
 * construction, so merely building a client never touches a path): a vitest
 * worker has BERRY_HOME in a temp directory but the real HOME, so there the
 * default would be the developer's own settings.json. A test must name its
 * target explicitly; the default is refused there.
 */
function resolveClaudeSettingsTarget(explicit: string | undefined): string {
    if (explicit) return explicit
    if (process.env.VITEST) {
        throw new Error('AgentModelConfigService needs an explicit claudeSettingsPath inside a test')
    }
    return getClaudeSettingsPath()
}

/**
 * Applies the hub's model configuration on this machine and says what the
 * machine holds now. Nothing happens before the first apply.
 */
export class AgentModelConfigService {
    private readonly stateStore: AgentModelConfigStateStore
    private readonly backupBaseDir: string
    private readonly claudeSettingsPath: string | undefined
    private readonly dshOverlayPath: string
    private readonly env: NodeJS.ProcessEnv
    private readonly now: () => number
    private applyQueue: Promise<void> = Promise.resolve()

    // undefined = not read yet; null = nothing ever applied on this machine.
    private cachedState: AgentModelConfigLocalState | null | undefined = undefined
    /** What the last heartbeat carried (undefined before anything was applied). */
    private lastReport: MachineAgentModelConfigReport | undefined = undefined
    // Drift answers are cached per file stat stamp so a 20s heartbeat does no
    // work while nothing on disk changed.
    private claudeDriftCache: {
        filePath: string
        stamp: FileStamp | null
        report: MachineAgentModelConfigFlavorReport
    } | null = null
    private dshDriftCache: DshDriftCache | null = null

    constructor(private readonly options: AgentModelConfigServiceOptions) {
        this.stateStore = new AgentModelConfigStateStore(join(options.baseDir, 'state.json'))
        this.backupBaseDir = join(options.baseDir, 'backups')
        this.claudeSettingsPath = options.claudeSettingsPath
        this.dshOverlayPath = options.dshOverlayPath ?? managedDshOverlayPath(options.baseDir)
        this.env = options.runnerEnv ?? process.env
        this.now = options.now ?? Date.now
        // Warm the in-memory copy so the first heartbeat after a runner start
        // can already say which revision this machine is on.
        void this.loadState().catch(() => undefined)
    }

    private runDsh(): RunDsh {
        if (this.options.runDsh) return this.options.runDsh
        if (process.env.VITEST) {
            throw new Error('AgentModelConfigService needs an injected runDsh inside a test')
        }
        return runDshCommand
    }

    private withApplyQueue<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.applyQueue.then(fn, fn)
        this.applyQueue = run.then(() => undefined, () => undefined)
        return run
    }

    private async loadState(): Promise<AgentModelConfigLocalState | null> {
        if (this.cachedState !== undefined) {
            return this.cachedState
        }
        const loaded = await this.stateStore.read()
        this.cachedState = loaded
        return loaded
    }

    /** The hub's DSH endpoint wins over a `DEEPSEEK_BASE_URL` set for the runner, so name the variable when it differs. */
    private dshEnvConflicts(config: DshModelConfig | undefined): string[] {
        const fromEnv = this.env.DEEPSEEK_BASE_URL
        if (!config?.baseUrl || typeof fromEnv !== 'string' || fromEnv.trim() === '' || fromEnv.trim() === config.baseUrl) {
            return []
        }
        return ['DEEPSEEK_BASE_URL']
    }

    private async getClaudeDriftReport(
        state: AgentModelConfigLocalState
    ): Promise<MachineAgentModelConfigFlavorReport> {
        const claude = state.claude!
        const stamp = await readStatStamp(claude.filePath)
        if (this.claudeDriftCache && this.claudeDriftCache.filePath === claude.filePath && sameStamp(this.claudeDriftCache.stamp, stamp)) {
            return this.claudeDriftCache.report
        }

        const report = await checkClaudeDrift({
            settingsPath: claude.filePath,
            appliedManagedEnv: claude.managedEnv,
            appliedCredentialHash: claude.credentialHash,
            runnerEnv: this.env,
        })
        this.claudeDriftCache = { filePath: claude.filePath, stamp, report }
        return report
    }

    private async getDshDriftReport(
        state: AgentModelConfigLocalState
    ): Promise<MachineAgentModelConfigFlavorReport> {
        let report: MachineAgentModelConfigFlavorReport
        try {
            const checked = await checkDshDrift({ state: state.dsh!, env: this.env, runDsh: this.runDsh() }, this.dshDriftCache)
            this.dshDriftCache = checked.cache
            report = checked.report
        } catch (error) {
            report = { state: 'error', error: errorText(error, 'Could not check the DSH configuration') }
        }
        // The conflict hint is about the environment the runner passes on: the hub's endpoint is in the overlay.
        const conflicts = this.dshEnvConflicts({ baseUrl: state.dsh?.hubBaseUrl ?? undefined })
        return conflicts.length > 0 ? { ...report, envConflicts: conflicts } : report
    }

    /** The report the last heartbeat carried, from memory. Synchronous; undefined before anything was applied. */
    currentReport(): MachineAgentModelConfigReport | undefined {
        return this.lastReport
    }

    /**
     * Re-reads the applied files for drift and returns the fresh report.
     * Cheap while no watched file changed (stat stamp compare only).
     */
    async refreshReport(): Promise<MachineAgentModelConfigReport | undefined> {
        const state = await this.loadState()
        if (!state) {
            this.lastReport = undefined
            return undefined
        }
        const flavors: Partial<Record<AgentModelConfigFlavor, MachineAgentModelConfigFlavorReport>> = {}
        if (state.claude) flavors.claude = await this.getClaudeDriftReport(state)
        if (state.dsh) flavors.dsh = await this.getDshDriftReport(state)
        const report: MachineAgentModelConfigReport = { revision: state.revision, appliedAt: state.appliedAt, flavors }
        this.lastReport = report
        return report
    }

    /** Fresh report for the heartbeat; see {@link refreshReport}. */
    getHeartbeatReport(): Promise<MachineAgentModelConfigReport | undefined> {
        return this.refreshReport()
    }

    /** What the machine holds now, for the owner to look at. Reads only; carries no credential value. */
    async inspect(): Promise<InspectAgentModelConfigResponse> {
        const response: InspectAgentModelConfigResponse = {}
        try {
            response.claude = inspectClaudeModelConfig({ settingsPath: resolveClaudeSettingsTarget(this.claudeSettingsPath) })
        } catch {
            // Refused (a test without an explicit path): nothing to say about Claude.
        }
        try {
            response.dsh = await inspectDshModelConfig({ env: this.env, runDsh: this.runDsh(), overlayPath: this.dshOverlayPath })
        } catch (error) {
            const launch = resolveDshLaunch(this.env)
            response.dsh = {
                supported: false,
                command: launch.command,
                args: launch.supported ? launch.args : [],
                profile: launch.profile,
                overlayActive: false,
                provider: null,
                model: null,
                models: [],
                baseURL: null,
                envBaseUrl: typeof this.env.DEEPSEEK_BASE_URL === 'string' && this.env.DEEPSEEK_BASE_URL.trim() ? this.env.DEEPSEEK_BASE_URL.trim() : null,
                ownProvider: null,
                ownModel: null,
                ownModels: [],
                ownBaseURL: null,
                uncarriableKeys: [],
                error: errorText(error, 'Could not read the DSH configuration'),
            }
        }
        return response
    }

    async apply(rawRequest: unknown): Promise<ApplyAgentModelConfigResponse> {
        const request: ApplyAgentModelConfigRequest = ApplyAgentModelConfigRequestSchema.parse(rawRequest)
        return await this.withApplyQueue(async () => {
            const appliedAt = this.now()
            const flavors: Partial<Record<AgentModelConfigFlavor, AgentModelFlavorApplyResult>> = {}
            let topError: string | undefined

            const previousState = await this.loadState()
            let nextClaudeState: ClaudeAppliedState | undefined = previousState?.claude
            let nextDshState: AgentModelConfigLocalState['dsh'] = previousState?.dsh

            // Claude Code: written into settings.json's env block.
            if (request.profile.claude !== undefined || previousState?.claude !== undefined) {
                try {
                    const outcome = await applyClaudeModelConfig({
                        config: request.profile.claude,
                        backupBaseDir: this.backupBaseDir,
                        settingsPath: resolveClaudeSettingsTarget(this.claudeSettingsPath),
                        runnerEnv: this.env,
                        dryRun: request.dryRun,
                        onCacheInvalidate: this.options.onCacheInvalidate,
                    })
                    flavors.claude = outcome.result
                    if (!request.dryRun) {
                        nextClaudeState = {
                            filePath: outcome.filePath,
                            managedEnv: outcome.managedEnv,
                            fileHash: outcome.fileHash,
                            credentialHash: outcome.credentialHash,
                        }
                    }
                } catch (error) {
                    topError = errorText(error, 'Failed to apply the Claude model configuration')
                    flavors.claude = {
                        flavor: 'claude',
                        state: 'error',
                        changedKeys: [],
                        files: this.claudeSettingsPath ? [this.claudeSettingsPath] : [],
                        error: topError,
                    }
                }
            }

            // DSH: one overlay patch file, composed and checked by dsh itself.
            if (request.profile.dsh !== undefined || previousState?.dsh !== undefined) {
                try {
                    const outcome = await applyDshModelConfig({
                        config: request.profile.dsh,
                        env: this.env,
                        runDsh: this.runDsh(),
                        overlayPath: this.dshOverlayPath,
                        dryRun: request.dryRun === true,
                        previous: previousState?.dsh ?? null,
                    })
                    const conflicts = this.dshEnvConflicts(request.profile.dsh)
                    flavors.dsh = conflicts.length > 0 && outcome.result.state !== 'unsupported'
                        ? { ...outcome.result, envConflicts: conflicts }
                        : outcome.result
                    if (!request.dryRun) {
                        nextDshState = outcome.state ?? undefined
                    }
                } catch (error) {
                    topError ??= errorText(error, 'Failed to apply the DSH model configuration')
                    flavors.dsh = {
                        flavor: 'dsh',
                        state: 'error',
                        changedKeys: [],
                        files: [this.dshOverlayPath],
                        error: errorText(error, 'Failed to apply the DSH model configuration'),
                    }
                }
            }

            const failed = Object.values(flavors).some((result) => result?.state === 'error')
            if (request.dryRun || failed) {
                return {
                    ok: !failed,
                    revision: request.revision,
                    appliedAt,
                    flavors,
                    ...(request.dryRun ? { dryRun: true } : {}),
                    ...(failed ? { error: topError ?? 'A flavor could not be applied' } : {}),
                }
            }

            const nextState: AgentModelConfigLocalState = {
                version: 1,
                revision: request.revision,
                appliedAt,
                ...(nextClaudeState ? { claude: nextClaudeState } : {}),
                ...(nextDshState ? { dsh: nextDshState } : {}),
            }
            await this.stateStore.write(nextState)
            this.cachedState = nextState
            if (flavors.claude?.changedKeys?.length) {
                this.claudeDriftCache = null
            }
            if (flavors.dsh?.changedKeys?.length) {
                // New sessions read the overlay from disk; the model list probe must not answer from before.
                invalidateDshModelsCache()
                this.dshDriftCache = null
            }

            // So the very next heartbeat already carries the new revision.
            try {
                await this.refreshReport()
            } catch {
                // The next heartbeat's re-check fills it in.
            }

            return {
                ok: true,
                revision: request.revision,
                appliedAt,
                flavors,
            }
        })
    }
}
