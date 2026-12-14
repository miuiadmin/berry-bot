import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { CLAUDE_MANAGED_ENV_KEYS, type ClaudeManagedEnvKey } from '@berry/protocol/agentModelConfig'
import type { DshModelPlugins, Stamp } from './dshConfig'

const StampSchema = z.object({
    mtimeMs: z.number(),
    size: z.number(),
    ctimeMs: z.number(),
})

const PluginConfigSchema = z.record(z.string(), z.unknown()).nullable()

const ClaudeAppliedStateSchema = z.object({
    filePath: z.string().min(1),
    managedEnv: z.record(z.string(), z.string()),
    fileHash: z.string().nullable(),
    /** SHA-256 of the credential key at apply time (never the credential itself). */
    credentialHash: z.string().nullable(),
})

const DshAppliedStateSchema = z.object({
    overlayPath: z.string().min(1),
    fileHash: z.string(),
    launch: z.string(),
    watchFiles: z.array(z.string()),
    source: z.object({
        llm: PluginConfigSchema,
        acp: PluginConfigSchema,
        defaultModel: PluginConfigSchema,
    }),
    overlayStamp: StampSchema.nullable(),
    watchStamps: z.array(StampSchema.nullable()),
    hubBaseUrl: z.string().nullable().optional(),
})

/**
 * What this runner has applied, kept in `state.json` (0600). It holds no
 * credential: only the non-secret values berry-bot wrote and, for Claude, a hash
 * that says whether the credential key changed since.
 */
export const AgentModelConfigLocalStateSchema = z.object({
    version: z.literal(1),
    /** The revision at which every managed flavor was last applied. */
    revision: z.number().int().min(1),
    appliedAt: z.number().int().min(0),
    claude: ClaudeAppliedStateSchema.optional(),
    dsh: DshAppliedStateSchema.optional(),
})

export type ClaudeAppliedState = {
    filePath: string
    managedEnv: Partial<Record<ClaudeManagedEnvKey, string>>
    fileHash: string | null
    credentialHash: string | null
}

export type AgentModelConfigLocalState = {
    version: 1
    revision: number
    appliedAt: number
    claude?: ClaudeAppliedState
    dsh?: {
        overlayPath: string
        fileHash: string
        launch: string
        watchFiles: string[]
        source: DshModelPlugins
        overlayStamp: Stamp | null
        watchStamps: (Stamp | null)[]
        hubBaseUrl: string | null
    }
}

const CLAUDE_KEY_SET: ReadonlySet<string> = new Set(CLAUDE_MANAGED_ENV_KEYS)

function filterManagedEnv(raw: Record<string, string>): Partial<Record<ClaudeManagedEnvKey, string>> {
    const out: Partial<Record<ClaudeManagedEnvKey, string>> = {}
    for (const [key, value] of Object.entries(raw)) {
        if (CLAUDE_KEY_SET.has(key) && typeof value === 'string' && value.length > 0) {
            out[key as ClaudeManagedEnvKey] = value
        }
    }
    return out
}

export class AgentModelConfigStateStore {
    private writeQueue: Promise<void> = Promise.resolve()

    constructor(private readonly stateFile: string) {}

    /** Null when nothing was ever applied or the file cannot be understood. */
    async read(): Promise<AgentModelConfigLocalState | null> {
        let raw: string
        try {
            raw = await readFile(this.stateFile, 'utf8')
        } catch {
            return null
        }
        try {
            const parsed = AgentModelConfigLocalStateSchema.safeParse(JSON.parse(raw))
            if (!parsed.success) return null
            const claude = parsed.data.claude
            const dsh = parsed.data.dsh
            return {
                version: 1,
                revision: parsed.data.revision,
                appliedAt: parsed.data.appliedAt,
                ...(claude
                    ? {
                        claude: {
                            filePath: claude.filePath,
                            managedEnv: filterManagedEnv(claude.managedEnv),
                            fileHash: claude.fileHash,
                            credentialHash: claude.credentialHash,
                        },
                    }
                    : {}),
                ...(dsh
                    ? {
                        dsh: {
                            overlayPath: dsh.overlayPath,
                            fileHash: dsh.fileHash,
                            launch: dsh.launch,
                            watchFiles: dsh.watchFiles,
                            source: dsh.source as DshModelPlugins,
                            overlayStamp: dsh.overlayStamp,
                            watchStamps: dsh.watchStamps,
                            hubBaseUrl: dsh.hubBaseUrl ?? null,
                        },
                    }
                    : {}),
            }
        } catch {
            return null
        }
    }

    async write(state: AgentModelConfigLocalState): Promise<void> {
        const run = this.writeQueue.then(() => this.writeAtomic(state), () => this.writeAtomic(state))
        this.writeQueue = run.then(() => undefined, () => undefined)
        return await run
    }

    private async writeAtomic(state: AgentModelConfigLocalState): Promise<void> {
        const dir = dirname(this.stateFile)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const tmpPath = `${this.stateFile}.tmp-${randomUUID()}`
        const content = JSON.stringify(state, null, 2) + '\n'
        try {
            await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
            await chmod(tmpPath, 0o600)
            await rename(tmpPath, this.stateFile)
        } catch (error) {
            await unlink(tmpPath).catch(() => undefined)
            throw error
        }
    }
}
