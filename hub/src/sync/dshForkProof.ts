import { createHash } from 'node:crypto'
import type { DshForkErrorCode, DshForkTurnProof } from '@berry/protocol/apiTypes'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@berry/protocol/modes'
import type { StoredMessage } from '../store/types'

export class DshForkProofError extends Error {
    readonly code: DshForkErrorCode
    constructor(message: string, code: DshForkErrorCode) {
        super(message)
        this.name = 'DshForkProofError'
        this.code = code
    }
}

function unsupported(): never {
    throw new DshForkProofError(
        'Stored Berry Bot history does not have a verifiable DSH turn shape',
        'dsh_history_unverifiable'
    )
}

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) unsupported()
    return value as Record<string, unknown>
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).every(key => keys.includes(key))
}

function isDshUiImagePayload(data: Record<string, unknown>): boolean {
    if (!onlyKeys(data, ['type', 'imageId', 'fileName', 'mimeType', 'id', 'source'])) return false
    if (typeof data.imageId !== 'string' || !data.imageId.trim()) return false
    const source = data.source
    if (!source || typeof source !== 'object' || Array.isArray(source)) return false
    const src = source as Record<string, unknown>
    return (src.ingress === 'acp' && src.flavor === 'dsh') || src.ingress === 'mcp'
}

const IGNORED_DSH_EVENT_MESSAGES = new Set([
    'DSH profile changed; reloading the session…',
    'DSH connection lost; reconnecting…',
])

function hasTruncation(value: unknown): boolean {
    const pending = [value]
    while (pending.length > 0) {
        const item = pending.pop()
        if (typeof item === 'string' && /…\[(?:berry|hapi): truncated \d+ chars\]…/.test(item)) return true
        if (item && typeof item === 'object') {
            for (const child of Object.values(item)) pending.push(child)
        }
    }
    return false
}

function text(value: unknown): string {
    if (typeof value !== 'string' || !value.trim()) unsupported()
    return value
}

function callIdPrefix(id: string): string {
    const hashIdx = id.indexOf('#')
    return hashIdx > 0 ? id.slice(0, hashIdx) : id
}

function digest(domain: 'input' | 'output', value: string | string[]): string {
    // Wire encoding also used by CLI dshForkTurnProof. JSON escapes lone UTF-16
    // surrogates instead of silently replacing them at the UTF-8 encoder.
    return createHash('sha256').update(JSON.stringify([`dsh-fork-${domain}-v1`, value])).digest('hex')
}

type Turn = {
    input: string
    /** Adjacent ACP text fragments coalesce; a tool call separates text spans. */
    output: string[][]
    toolCallIds: string[]
    openCalls: Set<string>
}

export type DshForkProofOptions = {
    /**
     * When true, leading rows pruned by maintenance (`seq > 1` or pre-anchor
     * interrupted/incomplete turns strictly before the anchor) are skipped and the
     * projection emits `'tail_suffix'` so the runner matches the contiguous clean tail.
     */
    allowTrimmedHead?: boolean
    /**
     * Explicit indicator that the session has a pruned head watermark (`prunedBeforeSeq > 0`),
     * e.g. a second-generation child forked from a pruned parent whose own Hub rows start at seq 1
     * while its native DSH event log still preserves pre-prune ancestor turns.
     */
    trimmedHead?: boolean
}

/**
 * Project one full persisted Berry Bot snapshot, in `getAllMessages` (seq ASC) order.
 * The anchor is the exact invoked user localId and the cut is BEFORE that user.
 * A historical assistant action uses the next user localId, supplied by the UI.
 * The caller must also prove the complete sequence against durable native events.
 */
export function projectDshForkProof(
    messages: readonly StoredMessage[],
    messageLocalId: string,
    options: DshForkProofOptions = {}
): {
    turns: DshForkTurnProof[]
    keptTurnCount: number
    prefix: StoredMessage[]
    anchorMode?: 'tail_suffix'
} {
    const allowTrimmedHead = options.allowTrimmedHead === true
    let turns: DshForkTurnProof[] = []
    let invoked: StoredMessage[] = []
    const localIds = new Set<string>()
    const streamIds = new Set<string>()
    const callIds = new Set<string>()
    const callPrefixes = new Set<string>()
    const firstSeq = messages[0]?.seq ?? 1
    if (allowTrimmedHead) {
        if (!Number.isSafeInteger(firstSeq) || firstSeq < 1) unsupported()
    }
    let expectedSeq = allowTrimmedHead ? firstSeq : 1
    let keptTurnCount: number | undefined
    let cut: number | undefined
    let turn: Turn | undefined
    let readyAfterTurn = false
    let sawTrimmedReset = firstSeq > 1 || options.trimmedHead === true
    let currentTurnTainted = false

    const resetPreAnchorSuffix = () => {
        turns = []
        invoked = []
        turn = undefined
        readyAfterTurn = false
        currentTurnTainted = false
        sawTrimmedReset = true
    }

    const finishTurn = (isEof: boolean) => {
        if (!turn) return
        const output = turn.output.map(span => span.join(''))
        if (currentTurnTainted || turn.openCalls.size > 0 || !output.at(-1)?.trim() || turns.length >= 10_000) {
            if (!isEof && allowTrimmedHead && cut === undefined) {
                resetPreAnchorSuffix()
                return
            }
            unsupported()
        }
        turns.push({ inputDigest: digest('input', turn.input), outputDigest: digest('output', output), toolCallIds: turn.toolCallIds })
        turn = undefined
    }

    for (const row of messages) {
        // A missing, duplicated, or reordered persisted row makes this a
        // partial snapshot. Sequence here is an integrity check, not a DSH anchor.
        // In trimmed-head mode, a pre-anchor gap resets the candidate suffix cleanly
        // so an older deleted/cancelled row never breaks a clean tail_suffix proof.
        if (row.sessionId !== messages[0]?.sessionId || row.seq < expectedSeq) unsupported()
        if (row.seq > expectedSeq) {
            if (!allowTrimmedHead || cut !== undefined) unsupported()
            resetPreAnchorSuffix()
            expectedSeq = row.seq + 1
        } else {
            expectedSeq++
        }
        if (row.localId !== null) {
            if (!row.localId || localIds.has(row.localId)) unsupported()
            localIds.add(row.localId)
        }
        if (row.deliveryPending || row.deliveryState !== undefined) unsupported()
        const envelope = record(row.content)
        const body = record(envelope.content)
        if (row.invokedAt === null) {
            // An ordinary uninvoked queued user has no native counterpart.
            if (envelope.role !== 'user' || row.localId === messageLocalId) unsupported()
            continue
        }
        const truncated = hasTruncation(row.content)
        if (truncated) {
            if (!allowTrimmedHead || cut !== undefined) unsupported()
            if (envelope.role !== 'user') {
                currentTurnTainted = true
                sawTrimmedReset = true
                continue
            }
        }

        if (envelope.role === 'user') {
            const meta = record(envelope.meta)
            const invalidUserShape = body.type !== 'text' || !onlyKeys(body, ['type', 'text', 'attachments'])
                || (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.length > 0))
                || !onlyKeys(meta, ['sentFrom', 'deliveryMode', 'translationFailed'])
                || typeof meta.sentFrom !== 'string' || !meta.sentFrom || meta.sentFrom === 'hapi-system'
                || (meta.deliveryMode !== undefined && meta.deliveryMode !== 'queue')
                || !row.localId
            if (invalidUserShape) {
                if (allowTrimmedHead && cut === undefined && row.localId !== messageLocalId) {
                    resetPreAnchorSuffix()
                    continue
                }
                unsupported()
            }
            finishTurn(false)
            if (row.localId === messageLocalId) {
                if (truncated) unsupported()
                keptTurnCount = turns.length
                cut = invoked.length
            }
            turn = { input: text(body.text), output: [[]], toolCallIds: [], openCalls: new Set() }
            currentTurnTainted = truncated
            readyAfterTurn = false
        } else if (envelope.role === 'agent') {
            if (!turn && allowTrimmedHead && cut === undefined) {
                // Leading agent fragments left behind after head trimming cannot begin a turn.
                sawTrimmedReset = true
                continue
            }
            if (body.type === 'event') {
                // ACP ready is queue-level, not a turn counter. Other notices
                // can be retries, aborts, truncation or undispatched prompts.
                const event = record(body.data)
                if (event.type === 'message' && typeof event.message === 'string' && onlyKeys(event, ['type', 'message'])) {
                    if (event.message === 'Session aborted' && readyAfterTurn) {
                        // Archiving an idle DSH wrapper can append this notice even
                        // though no model turn was interrupted. Never copy it into
                        // the branch. A native interrupted turn still fails proof.
                        continue
                    }
                    if (IGNORED_DSH_EVENT_MESSAGES.has(event.message)) {
                        // Wrapper reload notices (e.g. profile change) do not affect DSH native turns.
                        continue
                    }
                }
                if (event.type !== 'ready' || !onlyKeys(event, ['type'])) {
                    if (allowTrimmedHead && cut === undefined) {
                        currentTurnTainted = true
                        continue
                    }
                    unsupported()
                }
                readyAfterTurn = !!turn && turn.openCalls.size === 0 && !!turn.output.at(-1)?.join('').trim()
            } else {
                const priorReadyAfterTurn: boolean = readyAfterTurn
                readyAfterTurn = false
                if (body.type !== AGENT_MESSAGE_PAYLOAD_TYPE || record(envelope.meta).sentFrom !== 'cli' || !turn) unsupported()
                const data = record(body.data)
                switch (data.type) {
                    case 'message':
                    case 'reasoning': {
                        if (!onlyKeys(data, ['type', 'message', 'id', 'live', 'streamSnapshot'])
                            || data.live !== undefined || (data.streamSnapshot !== undefined && data.streamSnapshot !== true)
                            || typeof data.message !== 'string') unsupported()
                        if (data.id !== undefined) {
                            const id = text(data.id)
                            if (streamIds.has(id)) unsupported()
                            streamIds.add(id)
                        }
                        if (data.type === 'message') turn.output.at(-1)!.push(data.message)
                        break
                    }
                    case 'generated-image': {
                        if (!isDshUiImagePayload(data)) unsupported()
                        // DSH `read_image` emits a UI-only attachment preview row alongside the tool result;
                        // DSH native turns do not store it as an assistant text span.
                        break
                    }
                    case 'tool-call': {
                        const id = text(data.callId)
                        if (id.length > 256 || callIds.has(id) || turn.toolCallIds.length >= 512) unsupported()
                        callIds.add(id)
                        callPrefixes.add(callIdPrefix(id))
                        turn.toolCallIds.push(id)
                        turn.openCalls.add(id)
                        turn.output.push([])
                        break
                    }
                    case 'tool-call-result': {
                        const id = text(data.callId)
                        if (!turn.openCalls.delete(id)) {
                            const prefix = callIdPrefix(id)
                            const isReplayedCallResult = callIds.has(id) || (id.includes('#') && callPrefixes.has(prefix))
                            if (isReplayedCallResult) {
                                // Session reload / profile switch can replay a completed tool result; ignore duplicates
                                // without wiping readyAfterTurn from a completed turn.
                                readyAfterTurn = priorReadyAfterTurn
                                continue
                            }
                            if (allowTrimmedHead && cut === undefined) {
                                // Orphan tool-call-result from a pre-trim tool call before the suffix boundary.
                                currentTurnTainted = true
                                continue
                            }
                            unsupported()
                        }
                        break
                    }
                    case 'token_count':
                        break
                    default:
                        if (allowTrimmedHead && cut === undefined) {
                            currentTurnTainted = true
                            break
                        }
                        unsupported()
                }
            }
        } else {
            unsupported()
        }
        invoked.push(row)
    }
    finishTurn(true)
    if (cut === undefined || !keptTurnCount) {
        throw new DshForkProofError(
            'No completed DSH turn before the selected Berry Bot user message',
            'dsh_no_completed_turn'
        )
    }
    return {
        turns,
        keptTurnCount,
        prefix: invoked.slice(0, cut),
        ...(sawTrimmedReset ? { anchorMode: 'tail_suffix' as const } : {})
    }
}
