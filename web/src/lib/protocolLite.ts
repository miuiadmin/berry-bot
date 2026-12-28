import type {
    AttachedJob,
    ExternalRef,
    GithubPrExternalRef,
    Machine,
    PrChipDisplayEntry,
    PrChipDisplayProfile,
    ResolvedPrChipDisplay,
    Session,
    SessionPatch,
    SessionReadState,
} from '@berry/protocol'

export type RoleWrappedRecord = {
    role: string
    content: unknown
    meta?: unknown
}

function isRoleWrappedRecord(value: unknown): value is RoleWrappedRecord {
    return isPlainRecord(value) && typeof value.role === 'string' && 'content' in value
}

export function unwrapRoleWrappedRecordEnvelope(value: unknown): RoleWrappedRecord | null {
    if (isRoleWrappedRecord(value)) return value
    if (!isPlainRecord(value)) return null

    const direct = value.message
    if (isRoleWrappedRecord(direct)) return direct

    const data = value.data
    if (isPlainRecord(data) && isRoleWrappedRecord(data.message)) return data.message

    const payload = value.payload
    if (isPlainRecord(payload) && isRoleWrappedRecord(payload.message)) return payload.message

    return null
}

export const MESSAGES_PAGE_MAX = 200

export const EMPTY_READ_STATE: SessionReadState = {
    readRevision: 0,
    manualUnread: false,
    version: 0,
}

/** Full responses and both SSE subscriptions may arrive out of order. */
export function mergeReadState(
    current: SessionReadState | undefined,
    incoming: SessionReadState | undefined
): SessionReadState | undefined {
    if (!incoming) return current
    if (!current) return incoming
    if (incoming.version > current.version) return incoming
    if (incoming.version < current.version) return current
    return {
        ...current,
        readRevision: Math.max(current.readRevision, incoming.readRevision),
    }
}

/** Upstream-safe defaults: forge facts only, no Meta prose / mood-ring emoji. */
export const DEFAULT_PR_CHIP_DISPLAY: PrChipDisplayProfile = {
    staleMs: 2 * 60 * 60 * 1000,
    forge: {
        'openState.merged': { tone: 'merged', label: 'merged' },
        'openState.closed': { tone: 'muted', label: 'closed' },
        'openState.draft': { tone: 'muted', label: 'draft' },
        'checks.fail': { tone: 'needs_work', label: 'checks failed' },
        'merge.conflicting': { tone: 'needs_work', label: 'conflicts' },
        'merge.blocked': { tone: 'needs_work', label: 'merge blocked' },
        'checks.pending': { tone: 'pending', label: 'checks running' },
        'merge.unstable': { tone: 'pending', label: 'unstable' },
        'merge.behind': { tone: 'pending', label: 'behind base' },
        'merge.clean+checks.pass': { tone: 'ok', label: 'ready to merge' },
        'merge.clean': { tone: 'ok', label: 'mergeable' },
        'checks.pass': { tone: 'ok', label: 'checks passed' },
    },
    estateCodes: {},
}

export function getPrimaryGithubPrRef(
    refs: readonly ExternalRef[] | null | undefined
): GithubPrExternalRef | null {
    if (!refs?.length) return null
    for (const ref of refs) {
        if (ref.kind === 'github_pr' && ref.role === 'primary') {
            return ref
        }
    }
    return null
}

function forgeCandidateKeys(ref: GithubPrExternalRef): string[] {
    const keys: string[] = []
    if (ref.openState && ref.openState !== 'open') {
        keys.push(`openState.${ref.openState}`)
    }
    if (ref.merge && ref.checks) {
        keys.push(`merge.${ref.merge}+checks.${ref.checks}`)
    }
    if (ref.openState === 'open') {
        keys.push('openState.open')
    }
    if (ref.checks === 'fail') keys.push('checks.fail')
    if (ref.merge === 'conflicting' || ref.merge === 'blocked') {
        keys.push(`merge.${ref.merge}`)
    }
    if (ref.checks === 'pending') keys.push('checks.pending')
    if (ref.merge === 'unstable' || ref.merge === 'behind') {
        keys.push(`merge.${ref.merge}`)
    }
    if (ref.merge) keys.push(`merge.${ref.merge}`)
    if (ref.checks) keys.push(`checks.${ref.checks}`)
    return keys
}

function pickForgeEntry(
    ref: GithubPrExternalRef,
    forge: Record<string, PrChipDisplayEntry>
): PrChipDisplayEntry | undefined {
    for (const key of forgeCandidateKeys(ref)) {
        const entry = forge[key]
        if (entry) return entry
    }
    return undefined
}

export function formatGithubPrChipLabel(
    ref: GithubPrExternalRef,
    display: ResolvedPrChipDisplay
): string {
    const number = `#${ref.number}`
    if (display.stale) return `?${number}`
    const emoji = display.emoji.trim()
    if (emoji) return `${emoji}${number}`
    return `PR${number}`
}

export function resolveGithubPrChipDisplay(
    ref: GithubPrExternalRef,
    profile: PrChipDisplayProfile = DEFAULT_PR_CHIP_DISPLAY,
    nowMs: number = Date.now()
): ResolvedPrChipDisplay {
    const hasSnapshot = Boolean(
        ref.openState || ref.checks || ref.merge || ref.estateCode
    )
    const stale = hasSnapshot && (
        typeof ref.statusCheckedAt !== 'number'
        || nowMs - ref.statusCheckedAt > profile.staleMs
    )

    const estate = ref.estateCode ? profile.estateCodes[ref.estateCode] : undefined
    const forge = pickForgeEntry(ref, profile.forge)
    const entry = estate ?? forge

    if (!hasSnapshot) {
        return {
            stale: false,
            hasSnapshot: false,
            emoji: '',
            tone: undefined,
            label: undefined,
            action: undefined,
        }
    }

    if (stale) {
        return {
            stale: true,
            hasSnapshot: true,
            emoji: '?',
            tone: 'unknown',
            label: entry?.label,
            action: undefined,
        }
    }

    return {
        stale: false,
        hasSnapshot: true,
        emoji: entry?.emoji ?? '',
        tone: entry?.tone,
        label: entry?.label,
        action: entry?.action,
    }
}

const REQUIRED_MACHINE_CAPABILITIES: readonly string[] = [
    'agent-availability',
    'cursor-chat-store-status',
]

export function isMachineCapabilitySkewed(
    advertised: readonly string[] | null | undefined,
): boolean {
    const set = new Set(advertised ?? [])
    return REQUIRED_MACHINE_CAPABILITIES.some((cap) => !set.has(cap))
}

export function cliBinaryUpdatedOnDisk(metadata: {
    startedCliMtimeMs?: number | null
    installedCliMtimeMs?: number | null
} | null | undefined): boolean {
    const started = metadata?.startedCliMtimeMs
    const installed = metadata?.installedCliMtimeMs
    return typeof started === 'number'
        && typeof installed === 'number'
        && Number.isFinite(started)
        && Number.isFinite(installed)
        && started !== installed
}

// ---------------------------------------------------------------------------
// Zero-Zod wire guards (replace Zod .safeParse() in entry bundle)
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value)
}

function isNonNegativeSafeInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isReadState(value: unknown): value is SessionReadState {
    if (!isPlainRecord(value)) return false
    return isNonNegativeSafeInt(value.readRevision)
        && typeof value.manualUnread === 'boolean'
        && isNonNegativeSafeInt(value.version)
}

const ATTACHED_JOB_KEYS = new Set([
    'key',
    'label',
    'status',
    'done',
    'total',
    'remaining',
    'unit',
    'detail',
    'runId',
    'wakeOnTerminal',
    'wakePrompt',
    'latestRunningHeartbeatAt',
    'heartbeatAt',
    'startedAt',
    'updatedAt',
])

const ATTACHED_JOB_STATUSES = new Set(['running', 'completed', 'failed'])

export function parseAttachedJob(value: unknown): AttachedJob | null {
    if (!isPlainRecord(value)) return null
    for (const k of Object.keys(value)) {
        if (!ATTACHED_JOB_KEYS.has(k)) return null
    }
    if (typeof value.key !== 'string' || value.key.length < 1 || value.key.length > 128) return null
    if (typeof value.label !== 'string' || value.label.length < 1 || value.label.length > 200) return null
    if (typeof value.status !== 'string' || !ATTACHED_JOB_STATUSES.has(value.status)) return null
    if (!isFiniteNumber(value.heartbeatAt) || !isFiniteNumber(value.startedAt) || !isFiniteNumber(value.updatedAt)) return null
    if (value.done !== undefined && (!isFiniteNumber(value.done) || value.done < 0)) return null
    if (value.total !== undefined && (!isFiniteNumber(value.total) || value.total <= 0)) return null
    if (value.remaining !== undefined && (!isFiniteNumber(value.remaining) || value.remaining < 0)) return null
    if (value.unit !== undefined && (typeof value.unit !== 'string' || value.unit.length < 1 || value.unit.length > 64)) return null
    if (value.detail !== undefined && (typeof value.detail !== 'string' || value.detail.length > 500)) return null
    if (value.runId !== undefined && (typeof value.runId !== 'string' || value.runId.length < 1 || value.runId.length > 64)) return null
    if (value.wakeOnTerminal !== undefined && typeof value.wakeOnTerminal !== 'boolean') return null
    if (value.wakePrompt !== undefined && (typeof value.wakePrompt !== 'string' || value.wakePrompt.length > 2000)) return null
    if (value.latestRunningHeartbeatAt !== undefined && !isFiniteNumber(value.latestRunningHeartbeatAt)) return null
    return value as AttachedJob
}

const SESSION_PATCH_KEYS = new Set([
    'contentRevision',
    'readState',
    'lastUserMessageAt',
    'active',
    'thinking',
    'activeTurnStartedAt',
    'activeAt',
    'updatedAt',
    'metadata',
    'agentState',
    'todos',
    'teamState',
    'model',
    'modelReasoningEffort',
    'effort',
    'serviceTier',
    'permissionMode',
    'collaborationMode',
    'copilotAgentMode',
    'backgroundTaskCount',
    'backgroundTasks',
    'derivedToolWork',
    'scratchlistUpdatedAt',
    'attachedJob',
])

const PERMISSION_MODES = new Set([
    'default',
    'acceptEdits',
    'auto',
    'bypassPermissions',
    'plan',
    'ask',
    'debug',
    'autoReview',
    'read-only',
    'safe-yolo',
    'yolo',
    'request-review',
    'always-proceed',
])

const CODEX_COLLABORATION_MODES = new Set(['default', 'plan'])
const COPILOT_AGENT_MODES = new Set(['interactive', 'plan', 'autopilot'])

export function isSessionRecord(value: unknown): value is Session {
    if (!isPlainRecord(value)) return false
    if (
        typeof value.id !== 'string'
        || typeof value.namespace !== 'string'
        || !isFiniteNumber(value.seq)
        || !isFiniteNumber(value.createdAt)
        || !isFiniteNumber(value.updatedAt)
        || typeof value.active !== 'boolean'
        || !isFiniteNumber(value.metadataVersion)
        || !isFiniteNumber(value.agentStateVersion)
        || typeof value.thinking !== 'boolean'
        || !isFiniteNumber(value.thinkingAt)
    ) {
        return false
    }
    if (value.activeAt !== undefined && value.activeAt !== null && !isFiniteNumber(value.activeAt)) return false
    if (value.metadata !== null && !isPlainRecord(value.metadata)) return false
    if (value.agentState !== null && !isPlainRecord(value.agentState)) return false
    if (value.contentRevision !== undefined && !isNonNegativeSafeInt(value.contentRevision)) return false
    if (value.readState !== undefined && !isReadState(value.readState)) return false
    if (value.permissionMode !== undefined && (typeof value.permissionMode !== 'string' || !PERMISSION_MODES.has(value.permissionMode))) return false
    if (value.collaborationMode !== undefined && (typeof value.collaborationMode !== 'string' || !CODEX_COLLABORATION_MODES.has(value.collaborationMode))) return false
    if (value.copilotAgentMode !== undefined && (typeof value.copilotAgentMode !== 'string' || !COPILOT_AGENT_MODES.has(value.copilotAgentMode))) return false
    return true
}

function isVersionedPatch(value: unknown, allowNull: boolean, isArray = false): boolean {
    if (!isPlainRecord(value)) return false
    if (!isFiniteNumber(value.version)) return false
    if (value.value === null) return allowNull
    return isArray ? Array.isArray(value.value) : isPlainRecord(value.value)
}

export function parseSessionPatch(value: unknown): SessionPatch | null {
    if (!isPlainRecord(value)) return null
    const keys = Object.keys(value)
    if (keys.length === 0) return null
    for (const k of keys) {
        if (!SESSION_PATCH_KEYS.has(k)) return null
    }
    if (value.contentRevision !== undefined && !isNonNegativeSafeInt(value.contentRevision)) return null
    if (value.readState !== undefined && !isReadState(value.readState)) return null
    if (value.lastUserMessageAt !== undefined && !isFiniteNumber(value.lastUserMessageAt)) return null
    if (value.active !== undefined && typeof value.active !== 'boolean') return null
    if (value.thinking !== undefined && typeof value.thinking !== 'boolean') return null
    if (value.activeTurnStartedAt !== undefined && value.activeTurnStartedAt !== null && !isFiniteNumber(value.activeTurnStartedAt)) return null
    if (value.activeAt !== undefined && !isFiniteNumber(value.activeAt)) return null
    if (value.updatedAt !== undefined && !isFiniteNumber(value.updatedAt)) return null
    if (value.metadata !== undefined && !isVersionedPatch(value.metadata, true)) return null
    if (value.agentState !== undefined && !isVersionedPatch(value.agentState, true)) return null
    if (value.todos !== undefined && !isVersionedPatch(value.todos, false, true)) return null
    if (value.teamState !== undefined && !isVersionedPatch(value.teamState, true)) return null
    if (value.model !== undefined && value.model !== null && typeof value.model !== 'string') return null
    if (value.modelReasoningEffort !== undefined && value.modelReasoningEffort !== null && typeof value.modelReasoningEffort !== 'string') return null
    if (value.effort !== undefined && value.effort !== null && typeof value.effort !== 'string') return null
    if (value.serviceTier !== undefined && value.serviceTier !== null && typeof value.serviceTier !== 'string') return null
    if (value.permissionMode !== undefined && (typeof value.permissionMode !== 'string' || !PERMISSION_MODES.has(value.permissionMode))) return null
    if (value.collaborationMode !== undefined && (typeof value.collaborationMode !== 'string' || !CODEX_COLLABORATION_MODES.has(value.collaborationMode))) return null
    if (value.copilotAgentMode !== undefined && (typeof value.copilotAgentMode !== 'string' || !COPILOT_AGENT_MODES.has(value.copilotAgentMode))) return null
    if (value.backgroundTaskCount !== undefined && !isFiniteNumber(value.backgroundTaskCount)) return null
    if (value.backgroundTasks !== undefined && !Array.isArray(value.backgroundTasks)) return null
    if (value.derivedToolWork !== undefined && typeof value.derivedToolWork !== 'boolean') return null
    if (value.scratchlistUpdatedAt !== undefined && !isFiniteNumber(value.scratchlistUpdatedAt)) return null
    if (value.attachedJob !== undefined) {
        if (!isPlainRecord(value.attachedJob) || !isFiniteNumber(value.attachedJob.version)) return null
        if (value.attachedJob.value !== null && parseAttachedJob(value.attachedJob.value) === null) return null
    }
    return value as SessionPatch
}

export function isMachineRecord(value: unknown): value is Machine {
    if (!isPlainRecord(value)) return false
    if (
        typeof value.id !== 'string'
        || typeof value.namespace !== 'string'
        || !isFiniteNumber(value.seq)
        || !isFiniteNumber(value.createdAt)
        || !isFiniteNumber(value.updatedAt)
        || typeof value.active !== 'boolean'
        || !isFiniteNumber(value.activeAt)
        || !isFiniteNumber(value.metadataVersion)
        || !isFiniteNumber(value.runnerStateVersion)
    ) {
        return false
    }
    if (value.metadata !== null) {
        if (!isPlainRecord(value.metadata)) return false
        if (
            typeof value.metadata.host !== 'string'
            || typeof value.metadata.platform !== 'string'
            || typeof value.metadata.happyCliVersion !== 'string'
        ) {
            return false
        }
    }
    if (value.runnerState !== null) {
        if (!isPlainRecord(value.runnerState) || typeof value.runnerState.status !== 'string') return false
    }
    if (value.health !== undefined && value.health !== null) {
        if (!isPlainRecord(value.health) || !isFiniteNumber(value.health.collectedAt)) return false
    }
    return true
}

const MACHINE_PATCH_KEYS = new Set(['active', 'activeAt', 'updatedAt'])

export function parseMachinePatch(value: unknown): { active?: boolean; activeAt?: number; updatedAt?: number } | null {
    if (!isPlainRecord(value)) return null
    const keys = Object.keys(value)
    if (keys.length === 0) return null
    for (const k of keys) {
        if (!MACHINE_PATCH_KEYS.has(k)) return null
    }
    if (value.active !== undefined && typeof value.active !== 'boolean') return null
    if (value.activeAt !== undefined && !isFiniteNumber(value.activeAt)) return null
    if (value.updatedAt !== undefined && !isFiniteNumber(value.updatedAt)) return null
    return value as { active?: boolean; activeAt?: number; updatedAt?: number }
}
