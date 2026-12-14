import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
    CLAUDE_MANAGED_ENV_KEYS,
    CLAUDE_MANAGED_ENV_KEY_SET,
    claudeConfigToManagedEnv,
    type AgentModelFlavorApplyResult,
    type ClaudeManagedEnvKey,
    type ClaudeModelConfig,
    type InspectedClaudeModelConfig,
    type MachineAgentModelConfigFlavorReport,
} from '@berry/protocol/agentModelConfig'
import { getClaudeSettingsPath } from '@/claude/utils/claudeSettings'
import { invalidateClaudeModelsCache } from '@/modules/common/claudeModels'
import { atomicUpdateFile, sha256Hex } from './atomicFile'

const CREDENTIAL_HASH_PREFIX = 'claude-cred-v1:'

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a Claude credential key is set. The value itself stays in the file. */
export function hasClaudeCredential(envObj: Record<string, unknown> | undefined): boolean {
    if (!envObj) return false
    const token = envObj.ANTHROPIC_AUTH_TOKEN
    const apiKey = envObj.ANTHROPIC_API_KEY
    return (typeof token === 'string' && token.length > 0) || (typeof apiKey === 'string' && apiKey.length > 0)
}

/**
 * One-way fingerprint of Claude's credential key (`ANTHROPIC_AUTH_TOKEN` or
 * `ANTHROPIC_API_KEY`) used only to detect whether another tool (e.g. cc-switch)
 * swapped endpoint + key together. Raw credentials never leave this function.
 */
export function hashClaudeCredentialFromEnv(envObj: Record<string, unknown> | undefined): string | null {
    if (!envObj) return null
    const raw = typeof envObj.ANTHROPIC_AUTH_TOKEN === 'string' && envObj.ANTHROPIC_AUTH_TOKEN.length > 0
        ? `auth:${envObj.ANTHROPIC_AUTH_TOKEN}`
        : typeof envObj.ANTHROPIC_API_KEY === 'string' && envObj.ANTHROPIC_API_KEY.length > 0
            ? `api:${envObj.ANTHROPIC_API_KEY}`
            : null
    if (!raw) return null
    return sha256Hex(`${CREDENTIAL_HASH_PREFIX}${raw}`)
}

/**
 * Detect managed Claude env keys set in the runner's own process.env that
 * differ from (or shadow) the hub profile. Claude Code's `settings.json` `env`
 * block takes precedence over process.env, so this is surfaced as an advisory
 * `conflict` hint without mutating runner environment or launchd plists.
 */
export function detectClaudeEnvConflicts(
    managedEnv: Partial<Record<ClaudeManagedEnvKey, string>>,
    runnerEnv: NodeJS.ProcessEnv = process.env
): string[] {
    const conflicts: string[] = []
    for (const key of CLAUDE_MANAGED_ENV_KEYS) {
        const processVal = runnerEnv[key]
        if (typeof processVal !== 'string' || processVal.length === 0) {
            continue
        }
        const hubVal = managedEnv[key]
        if (hubVal !== processVal) {
            conflicts.push(key)
        }
    }
    return conflicts
}

export function parseClaudeSettingsJson(raw: string): Record<string, unknown> {
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch (error) {
        const msg = error instanceof Error ? error.message : 'invalid JSON'
        throw new Error(`Cannot parse Claude settings.json: ${msg}`)
    }
    if (!isPlainObject(parsed)) {
        throw new Error('Claude settings.json root must be a JSON object')
    }
    if (parsed.env !== undefined && !isPlainObject(parsed.env)) {
        throw new Error('Claude settings.json "env" field must be an object')
    }
    return parsed
}

export type ApplyClaudeModelConfigOptions = {
    config: ClaudeModelConfig | undefined
    backupBaseDir: string
    settingsPath?: string
    runnerEnv?: NodeJS.ProcessEnv
    dryRun?: boolean
    onCacheInvalidate?: () => void
    beforeToctouCheckForTests?: () => Promise<void> | void
}

export type ApplyClaudeModelConfigOutcome = {
    result: AgentModelFlavorApplyResult
    filePath: string
    managedEnv: Partial<Record<ClaudeManagedEnvKey, string>>
    fileHash: string | null
    credentialHash: string | null
}

/**
 * Merge hub-managed Claude model keys into `~/.claude/settings.json`'s `env`
 * object while leaving credentials (`ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`),
 * unmanaged env keys, permissions, hooks, `modelSettings`, and all other fields
 * completely untouched. Never writes `null`.
 */
export async function applyClaudeModelConfig(
    options: ApplyClaudeModelConfigOptions
): Promise<ApplyClaudeModelConfigOutcome> {
    const runnerEnv = options.runnerEnv ?? process.env
    const targetPath = options.settingsPath ?? getClaudeSettingsPath(runnerEnv)
    const desired = claudeConfigToManagedEnv(options.config)
    const backupDir = join(options.backupBaseDir, 'claude')
    const envConflicts = detectClaudeEnvConflicts(desired, runnerEnv)

    const update = await atomicUpdateFile<{
        changedKeys: string[]
        credentialHash: string | null
    }>({
        filePath: targetPath,
        backupDir,
        dryRun: options.dryRun,
        beforeToctouCheckForTests: options.beforeToctouCheckForTests,
        transform: (beforeText) => {
            const root: Record<string, unknown> = beforeText === null
                ? {}
                : parseClaudeSettingsJson(beforeText)
            const existingEnv: Record<string, unknown> = isPlainObject(root.env) ? root.env : {}
            const credentialHash = hashClaudeCredentialFromEnv(existingEnv)

            // Snapshot unmanaged keys & non-env top-level keys for post-write verification.
            const unmanagedEnvBefore: Record<string, unknown> = {}
            for (const [key, value] of Object.entries(existingEnv)) {
                if (!CLAUDE_MANAGED_ENV_KEY_SET.has(key)) {
                    unmanagedEnvBefore[key] = value
                }
            }
            const nonEnvTopLevelBefore: Record<string, unknown> = {}
            for (const [key, value] of Object.entries(root)) {
                if (key !== 'env') {
                    nonEnvTopLevelBefore[key] = value
                }
            }

            // Build next `env` preserving unmanaged keys and existing order where possible.
            const nextEnv: Record<string, unknown> = {}
            const seenKeys = new Set<string>()
            for (const [key, value] of Object.entries(existingEnv)) {
                if (!CLAUDE_MANAGED_ENV_KEY_SET.has(key)) {
                    nextEnv[key] = value
                    seenKeys.add(key)
                    continue
                }
                const desiredVal = desired[key as ClaudeManagedEnvKey]
                if (desiredVal !== undefined) {
                    nextEnv[key] = desiredVal
                    seenKeys.add(key)
                }
                // Unset managed keys are omitted (never written as null).
            }
            for (const key of CLAUDE_MANAGED_ENV_KEYS) {
                if (seenKeys.has(key)) continue
                const desiredVal = desired[key]
                if (desiredVal !== undefined) {
                    nextEnv[key] = desiredVal
                }
            }

            const changedKeys: string[] = []
            for (const key of CLAUDE_MANAGED_ENV_KEYS) {
                const hadKey = Object.prototype.hasOwnProperty.call(existingEnv, key)
                const oldVal = hadKey ? existingEnv[key] : undefined
                const newVal = desired[key]
                if (oldVal !== newVal) {
                    changedKeys.push(key)
                }
            }

            // If file did not exist and desired is empty, remain inert (no file created).
            if (beforeText === null && Object.keys(desired).length === 0) {
                return {
                    nextText: '',
                    changed: false,
                    verify: () => {},
                    meta: { changedKeys: [], credentialHash: null },
                }
            }

            const nextRoot: Record<string, unknown> = {}
            let wroteEnv = false
            for (const [key, value] of Object.entries(root)) {
                if (key === 'env') {
                    nextRoot.env = nextEnv
                    wroteEnv = true
                } else {
                    nextRoot[key] = value
                }
            }
            if (!wroteEnv && Object.keys(nextEnv).length > 0) {
                nextRoot.env = nextEnv
            }

            const nextText = JSON.stringify(nextRoot, null, 2) + '\n'
            const changed = changedKeys.length > 0

            const verify = (readBackText: string): void => {
                const verifiedRoot = parseClaudeSettingsJson(readBackText)
                const verifiedEnv = isPlainObject(verifiedRoot.env) ? verifiedRoot.env : {}

                // Verify every managed key matches desired exactly (and absent keys are truly deleted, never null).
                for (const key of CLAUDE_MANAGED_ENV_KEYS) {
                    const expected = desired[key]
                    if (expected === undefined) {
                        if (Object.prototype.hasOwnProperty.call(verifiedEnv, key)) {
                            throw new Error(`Post-write verify failed: managed key ${key} should have been removed`)
                        }
                    } else if (verifiedEnv[key] !== expected) {
                        throw new Error(`Post-write verify failed: managed key ${key} value mismatch`)
                    }
                }

                // Verify all unmanaged env keys survived untouched.
                for (const [key, expectedVal] of Object.entries(unmanagedEnvBefore)) {
                    if (JSON.stringify(verifiedEnv[key]) !== JSON.stringify(expectedVal)) {
                        throw new Error(`Post-write verify failed: unmanaged env key ${key} changed`)
                    }
                }

                // Verify all non-env top-level fields survived untouched.
                for (const [key, expectedVal] of Object.entries(nonEnvTopLevelBefore)) {
                    if (JSON.stringify(verifiedRoot[key]) !== JSON.stringify(expectedVal)) {
                        throw new Error(`Post-write verify failed: top-level field ${key} changed`)
                    }
                }
            }

            return {
                nextText,
                changed,
                verify,
                meta: { changedKeys, credentialHash },
            }
        },
    })

    if (update.written && !options.dryRun) {
        if (options.onCacheInvalidate) {
            options.onCacheInvalidate()
        } else {
            invalidateClaudeModelsCache()
        }
    }

    return {
        result: {
            flavor: 'claude',
            state: envConflicts.length > 0 ? 'conflict' : 'synced',
            changedKeys: update.meta.changedKeys,
            files: [update.resolvedPath],
            ...(update.backupPath ? { backupPath: update.backupPath } : {}),
            ...(envConflicts.length > 0 ? { envConflicts } : {}),
        },
        filePath: update.resolvedPath,
        managedEnv: desired,
        fileHash: update.afterHash,
        credentialHash: update.meta.credentialHash,
    }
}

export type CheckClaudeDriftOptions = {
    settingsPath: string
    appliedManagedEnv: Partial<Record<ClaudeManagedEnvKey, string>>
    appliedCredentialHash: string | null
    runnerEnv?: NodeJS.ProcessEnv
}

/**
 * Semantic drift check: compares ONLY the 11 managed keys in `settings.json`
 * against what berry-bot last applied. Unmanaged edits (permissions, hooks,
 * `modelSettings`, etc.) never trigger false drift.
 */
export async function checkClaudeDrift(
    options: CheckClaudeDriftOptions
): Promise<MachineAgentModelConfigFlavorReport> {
    const envConflicts = detectClaudeEnvConflicts(
        options.appliedManagedEnv,
        options.runnerEnv ?? process.env
    )

    let raw: string
    try {
        raw = await readFile(options.settingsPath, 'utf8')
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT') {
            const expectedKeys = Object.keys(options.appliedManagedEnv)
            if (expectedKeys.length === 0) {
                return {
                    state: envConflicts.length > 0 ? 'conflict' : 'synced',
                    ...(envConflicts.length > 0 ? { envConflicts } : {}),
                }
            }
            return {
                state: 'drifted',
                driftedKeys: expectedKeys.sort(),
                ...(envConflicts.length > 0 ? { envConflicts } : {}),
            }
        }
        return {
            state: 'error',
            error: error instanceof Error ? error.message.slice(0, 500) : 'Failed to read Claude settings.json',
        }
    }

    let root: Record<string, unknown>
    try {
        root = parseClaudeSettingsJson(raw)
    } catch (error) {
        return {
            state: 'error',
            error: error instanceof Error ? error.message.slice(0, 500) : 'Invalid Claude settings.json',
        }
    }

    const currentEnv = isPlainObject(root.env) ? root.env : {}
    const driftedKeys: string[] = []
    for (const key of CLAUDE_MANAGED_ENV_KEYS) {
        const expected = options.appliedManagedEnv[key]
        const actual = Object.prototype.hasOwnProperty.call(currentEnv, key) ? currentEnv[key] : undefined
        if (actual !== expected) {
            driftedKeys.push(key)
        }
    }

    const currentCredHash = hashClaudeCredentialFromEnv(currentEnv)
    const credentialChanged = options.appliedCredentialHash !== null
        && currentCredHash !== options.appliedCredentialHash

    if (driftedKeys.length > 0) {
        return {
            state: 'drifted',
            driftedKeys,
            ...(envConflicts.length > 0 ? { envConflicts } : {}),
            ...(credentialChanged ? { credentialChanged: true } : {}),
        }
    }

    if (envConflicts.length > 0) {
        return {
            state: 'conflict',
            envConflicts,
        }
    }

    return { state: 'synced' }
}

/**
 * What the machine's Claude settings hold for the managed keys right now.
 * Only managed keys are read out; of the credential only whether one is set.
 */
export function inspectClaudeModelConfig(options: { settingsPath: string }): InspectedClaudeModelConfig {
    const base: InspectedClaudeModelConfig = {
        filePath: options.settingsPath,
        exists: false,
        managedEnv: {},
        credentialPresent: false,
    }
    let raw: string
    try {
        raw = readFileSync(options.settingsPath, 'utf8')
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT') return base
        return { ...base, error: error instanceof Error ? error.message.slice(0, 500) : 'Could not read Claude settings.json' }
    }
    let env: Record<string, unknown>
    try {
        env = parseClaudeSettingsJson(raw).env as Record<string, unknown> | undefined ?? {}
        if (!isPlainObject(env)) env = {}
    } catch (error) {
        return { ...base, exists: true, error: error instanceof Error ? error.message.slice(0, 500) : 'Invalid Claude settings.json' }
    }
    const managedEnv: Record<string, string> = {}
    for (const key of CLAUDE_MANAGED_ENV_KEYS) {
        if (typeof env[key] === 'string' && (env[key] as string).length > 0) {
            managedEnv[key] = env[key] as string
        }
    }
    return {
        filePath: options.settingsPath,
        exists: true,
        managedEnv,
        credentialPresent: hasClaudeCredential(env),
    }
}
