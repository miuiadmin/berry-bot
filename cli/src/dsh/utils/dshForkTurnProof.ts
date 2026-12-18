import { createHash } from 'node:crypto'
import type { DshForkTurnProof } from '@berry/protocol/apiTypes'

/** Proofs compare complete, canonical operator turns, not rendered text or timestamps. */
export type DshTurnProof = DshForkTurnProof


export type DshNativeForkTurn = DshTurnProof & {
    /** The native inclusive `turn/end` sequence. */
    endSeq: number
}

const sha256 = /^[0-9a-f]{64}$/

function hasSameTurn(shown: DshTurnProof, native: DshNativeForkTurn): boolean {
    return sha256.test(shown.inputDigest) && sha256.test(shown.outputDigest)
        && shown.inputDigest === native.inputDigest && shown.outputDigest === native.outputDigest
        && shown.toolCallIds.length === native.toolCallIds.length
        && shown.toolCallIds.every((id, index) => id.length > 0 && id === native.toolCallIds[index])
}

/**
 * Resolve a completed-turn cut from two complete independently produced projections.
 * Callers must reject incomplete projections (missing leading history, unsupported
 * prompt encoding, ambiguous delivery, retries, etc.). This is not a partial or
 * fuzzy matcher: an unverified head or tail can shift the ordinal even when the
 * selected prompt looks identical.
 */
export function proveDshCompletedTurn(
    shown: readonly DshTurnProof[],
    native: readonly DshNativeForkTurn[],
    keptTurnCount: number,
    anchorMode: 'full' | 'tail_suffix' = 'full'
): number {
    if (!Number.isSafeInteger(keptTurnCount) || keptTurnCount <= 0 || keptTurnCount > shown.length) {
        throw new Error('No completed DSH turn at the selected boundary')
    }
    if (anchorMode === 'full') {
        if (shown.length !== native.length) throw new Error('Berry Bot and DSH have different complete turn counts')
    } else {
        if (shown.length === 0 || shown.length > native.length) {
            throw new Error('Berry Bot and DSH have different complete turn counts')
        }
    }
    const offset = native.length - shown.length
    let previousSeq = offset > 0 ? (native[offset - 1]?.endSeq ?? -1) : -1
    if (offset > 0 && !Number.isSafeInteger(previousSeq)) {
        throw new Error('Historical DSH boundary could not be verified')
    }
    for (let index = 0; index < shown.length; index++) {
        const turn = native[offset + index]!
        if (!Number.isSafeInteger(turn.endSeq) || turn.endSeq <= previousSeq || !hasSameTurn(shown[index]!, turn)) {
            throw new Error('Historical DSH boundary could not be verified')
        }
        previousSeq = turn.endSeq
    }
    return native[offset + keptTurnCount - 1]!.endSeq
}

function unsupported(): never {
    throw new Error('Durable DSH history does not have a verifiable turn shape')
}

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) unsupported()
    return value as Record<string, unknown>
}

function text(value: unknown): string {
    if (typeof value !== 'string' || !value.trim()) unsupported()
    return value
}

function singleText(value: unknown): string {
    if (!Array.isArray(value) || value.length !== 1) unsupported()
    const block = record(value[0])
    if (block.type !== 'text' || Object.keys(block).some(key => key !== 'type' && key !== 'text')) unsupported()
    return text(block.text)
}

function operatorPrompt(value: unknown): { id: string; text: string } {
    const message = record(value)
    const source = record(message.source)
    if (message.role !== 'user' || source.kind !== 'user' || Object.keys(source).length !== 1
        || Object.keys(message).some(key => !['id', 'role', 'source', 'content'].includes(key))) unsupported()
    return { id: text(message.id), text: singleText(message.content) }
}

function digest(domain: 'input' | 'output', value: string | string[]): string {
    // Same wire encoding as Hub dshForkProof; never trim/normalize the text.
    return createHash('sha256').update(JSON.stringify([`dsh-fork-${domain}-v1`, value])).digest('hex')
}

type Step = {
    number: number
    assistantSeen: boolean
    requestHeaderSeen: boolean
    stop: boolean
    declaredCalls: { id: string; name: string; arguments: string }[]
    nextCall: number
    openCalls: Set<string>
}

type Turn = {
    number: number
    startSeq: number
    prompt: ReturnType<typeof operatorPrompt>
    inputSeen: boolean
    inboxDrained: boolean
    /** Runtime-injected user-role overlays already seen in this turn. */
    injectedSeen: Set<string>
    lastStep: number
    stop: boolean
    step?: Step
    output: string[][]
    toolCallIds: string[]
}

/** Project the complete original-order durable v4 event stream, excluding its header. */
export function projectDshNativeForkTurns(
    events: readonly unknown[],
    options: { anchorMode?: 'full' | 'tail_suffix' } = {}
): DshNativeForkTurn[] {
    const tailSuffix = options.anchorMode === 'tail_suffix'
    let turns: DshNativeForkTurn[] = []
    let turnStarts: number[] = []
    const messageIds = new Set<string>()
    const callIds = new Set<string>()
    let queued: ReturnType<typeof operatorPrompt> | undefined
    let turn: Turn | undefined
    let expectedSeq = 0
    let nativeTurnCount = 0
    let systemSeen = false
    const addMessageId = (value: unknown) => {
        const id = text(value)
        if (messageIds.has(id)) unsupported()
        messageIds.add(id)
    }
    const resetTail = () => {
        turns = []
        turnStarts = []
        turn = undefined
        queued = undefined
    }

    for (const item of events) {
        const event = record(item)
        const seq = expectedSeq++
        if (event.seq !== seq) unsupported()
        if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') {
            if (!tailSuffix) unsupported()
            const op = typeof event.surfaceOp === 'object' && event.surfaceOp !== null
                ? (event.surfaceOp as Record<string, unknown>)
                : null
            const isValidReplace = op?.op === 'replace'
                && typeof op.endSeq === 'number'
                && Number.isSafeInteger(op.endSeq)
                && op.endSeq >= 0
                && (op.startSeq === undefined
                    || (typeof op.startSeq === 'number' && Number.isSafeInteger(op.startSeq) && op.startSeq >= 0 && op.startSeq <= op.endSeq))
            if (!isValidReplace) {
                resetTail()
                continue
            }
            const endSeq = op.endSeq as number
            if (!turn && !queued && turns.length > 0 && endSeq < turnStarts[0]!) {
                // Replacement occurred strictly before the retained tail suffix.
                continue
            }
            if (!turn && !queued && turns.length > 0) {
                while (turns.length > 0 && turnStarts[0]! <= endSeq) {
                    turns.shift()
                    turnStarts.shift()
                }
                continue
            }
            resetTail()
            continue
        }
        const data = record(event.data)
        switch (event.type) {
            case 'permission/preset':
            case 'sandbox/mode':
            case 'approval/policy':
            case 'session/title':
            case 'request/context':
            // Desktop-launched stock DSH appends a provider/model selection and
            // its delivery receipt around the session head; neither belongs to a turn.
            case 'model/selection':
            case 'session-log-deepseek/delivery-accepted':
                break
            case 'request/header':
                if (!turn?.step || turn.step.assistantSeen || turn.step.requestHeaderSeen
                    || (data.reason !== 'initial' && data.reason !== 'resume')) {
                    if (!tailSuffix) unsupported()
                    resetTail()
                    break
                }
                turn.step.requestHeaderSeen = true
                break
            case 'session/end-seed':
                // A descendant preserves its ancestors' markers and appends
                // its own directly after the completed inherited turn.
                if (data.inherited !== true || Object.keys(data).length !== 1) {
                    if (!tailSuffix) unsupported()
                    resetTail()
                    break
                }
                if (turn || queued || (turns.at(-1)?.endSeq !== seq - 1 && !(tailSuffix && turns.length === 0))) {
                    if (!tailSuffix) unsupported()
                    resetTail()
                }
                break
            case 'agent/inbox/spliced':
                if (data.target !== 'next-turn' || data.start !== 0 || !Array.isArray(data.inserted)) {
                    if (!tailSuffix) unsupported()
                    resetTail()
                    break
                }
                if (turn) {
                    if (turn.inboxDrained || turn.step || data.removedCount !== 1 || data.inserted.length !== 0) {
                        if (!tailSuffix) unsupported()
                        resetTail()
                        if (data.inserted.length === 1) {
                            try {
                                queued = operatorPrompt(data.inserted[0])
                            } catch {
                                resetTail()
                            }
                        }
                        break
                    }
                    turn.inboxDrained = true
                } else {
                    if (queued || (data.removedCount !== undefined && data.removedCount !== 0) || data.inserted.length !== 1) {
                        if (!tailSuffix) unsupported()
                        resetTail()
                        if (data.inserted.length === 1) {
                            try {
                                queued = operatorPrompt(data.inserted[0])
                            } catch {
                                resetTail()
                            }
                        }
                        break
                    }
                    try {
                        queued = operatorPrompt(data.inserted[0])
                    } catch (error) {
                        if (!tailSuffix) throw error
                        resetTail()
                    }
                }
                break
            case 'turn/start':
                if (turn || !queued || data.turn !== nativeTurnCount + 1) {
                    if (!tailSuffix) unsupported()
                    if (typeof data.turn === 'number' && Number.isSafeInteger(data.turn) && data.turn > nativeTurnCount) {
                        nativeTurnCount = data.turn
                    }
                    resetTail()
                    break
                }
                if (turns.length >= 10_000) {
                    if (!tailSuffix) unsupported()
                    turns.shift()
                    turnStarts.shift()
                }
                nativeTurnCount += 1
                turn = { number: nativeTurnCount, startSeq: seq, prompt: queued, inputSeen: false, inboxDrained: false,
                    injectedSeen: new Set(), lastStep: 0, stop: false, output: [[]], toolCallIds: [] }
                queued = undefined
                break
            case 'step/start':
                if (!turn?.inboxDrained || turn.step || turn.stop || data.turn !== turn.number || data.step !== turn.lastStep + 1) {
                    if (!tailSuffix) unsupported()
                    resetTail()
                    break
                }
                turn.step = { number: ++turn.lastStep, assistantSeen: false, requestHeaderSeen: false,
                    stop: false, declaredCalls: [], nextCall: 0, openCalls: new Set() }
                break
            case 'system/message': {
                try {
                    if (systemSeen || turn?.number !== 1 || turn.step?.number !== 1 || turn.inputSeen
                        || data.turn !== turn.number || data.step !== turn.step.number) unsupported()
                    const message = record(data.message)
                    if (message.role !== 'system' || record(message.source).kind !== 'system-prompt') unsupported()
                    addMessageId(message.id)
                    singleText(message.content)
                    systemSeen = true
                } catch (error) {
                    if (!tailSuffix) throw error
                    resetTail()
                }
                break
            }
            case 'user/message': {
                if (!turn?.step || turn.step.number !== 1 || turn.step.assistantSeen) {
                    if (!tailSuffix) unsupported()
                    resetTail()
                    break
                }
                try {
                    const kind = record(data.source).kind
                    if (kind === 'runtime-context') {
                        if (!turn.inputSeen || turn.injectedSeen.has(kind) || record(data.source).form !== 'snapshot' || data.role !== 'user') unsupported()
                        addMessageId(data.id)
                        singleText(data.content)
                        turn.injectedSeen.add(kind)
                    } else if (kind === 'agent-instructions' || kind === 'skill-catalog') {
                        // Desktop-launched DSH records the launcher's instruction
                        // and skill overlays after the operator prompt of the first
                        // turn. They are runtime injections, not part of the
                        // operator prompt, and are never copied into a fork child.
                        if (!turn.inputSeen || turn.number !== 1 || turn.injectedSeen.has(kind)) unsupported()
                        addMessageId(data.id)
                        singleText(data.content)
                        turn.injectedSeen.add(kind)
                    } else {
                        const prompt = operatorPrompt(data)
                        if (turn.inputSeen || prompt.id !== turn.prompt.id || prompt.text !== turn.prompt.text) unsupported()
                        addMessageId(prompt.id)
                        turn.inputSeen = true
                    }
                } catch (error) {
                    if (!tailSuffix) throw error
                    resetTail()
                }
                break
            }
            case 'assistant/message': {
                const step = turn?.step
                if (!turn?.inputSeen || !step || step.assistantSeen || data.turn !== turn.number || data.step !== step.number) {
                    if (!tailSuffix) unsupported()
                    resetTail()
                    break
                }
                try {
                    const message = record(data.message)
                    if (message.role !== 'assistant' || record(message.source).kind !== 'model' || !Array.isArray(message.content)) unsupported()
                    addMessageId(message.id)
                    let stepHasText = false
                    for (const part of message.content) {
                        const block = record(part)
                        if (block.type === 'text' || block.type === 'reasoning') {
                            if (typeof block.text !== 'string' || (block.type === 'text' && Object.keys(block).some(key => key !== 'type' && key !== 'text'))) unsupported()
                            if (block.type === 'text') {
                                turn.output.at(-1)!.push(block.text)
                                stepHasText ||= !!block.text.trim()
                            }
                        } else if (block.type === 'tool-call') {
                            const id = text(block.id)
                            if (callIds.has(id) || id.length > 256 || turn.toolCallIds.length >= 512 || typeof block.arguments !== 'string') unsupported()
                            callIds.add(id)
                            turn.toolCallIds.push(id)
                            step.declaredCalls.push({ id, name: text(block.name), arguments: block.arguments })
                            turn.output.push([])
                        } else if (block.type === 'image') {
                            // Image blocks are surfaced as UI generated-image attachments, not canonical text spans.
                            continue
                        } else {
                            unsupported()
                        }
                    }
                    if (!Array.isArray(data.stream)) unsupported()
                    const last = record(data.stream.at(-1))
                    const chunk = record(last.chunk)
                    step.stop = step.declaredCalls.length === 0
                    if ((step.stop && !stepHasText) || last.type !== 'chunk' || chunk.type !== 'finish'
                        || record(chunk.reason).kind !== (step.stop ? 'stop' : 'tool-calls')) {
                        unsupported()
                    }
                    step.assistantSeen = true
                } catch (error) {
                    if (!tailSuffix) throw error
                    resetTail()
                }
                break
            }
            case 'tool/call': {
                const step = turn?.step
                if (!turn || !step?.assistantSeen || data.turn !== turn.number || data.step !== step.number) {
                    if (!tailSuffix) unsupported()
                    resetTail()
                    break
                }
                const call = step.declaredCalls[step.nextCall++]
                if (!call || data.callId !== call.id || data.name !== call.name || data.arguments !== call.arguments) {
                    if (!tailSuffix) unsupported()
                    resetTail()
                    break
                }
                step.openCalls.add(call.id)
                break
            }
            case 'tool/result': {
                const step = turn?.step
                if (!turn || !step?.assistantSeen || data.turn !== turn.number || data.step !== step.number) {
                    if (!tailSuffix) unsupported()
                    resetTail()
                    break
                }
                try {
                    const message = record(data.message)
                    const id = text(message.toolCallId)
                    const source = record(message.source)
                    if (message.role !== 'tool' || source.kind !== 'tool' || source.callId !== id || !step.openCalls.delete(id)
                        || !Array.isArray(message.content) || !message.content.every(part => {
                            const block = record(part)
                            return (block.type === 'text' && typeof block.text === 'string') || block.type === 'image'
                        })) unsupported()
                    addMessageId(message.id)
                } catch (error) {
                    if (!tailSuffix) throw error
                    resetTail()
                }
                break
            }
            case 'step/end': {
                const step = turn?.step
                if (!turn || !step?.assistantSeen || data.turn !== turn.number || data.step !== step.number
                    || step.nextCall !== step.declaredCalls.length || step.openCalls.size > 0) {
                    if (!tailSuffix) unsupported()
                    resetTail()
                    break
                }
                turn.stop = step.stop
                turn.step = undefined
                break
            }
            case 'turn/end': {
                if (!turn?.inputSeen || turn.step || !turn.stop || data.turn !== turn.number || record(data.reason).kind !== 'completed') {
                    if (!tailSuffix) unsupported()
                    resetTail()
                    break
                }
                const output = turn.output.map(span => span.join(''))
                if (!output.at(-1)?.trim()) {
                    if (!tailSuffix) unsupported()
                    resetTail()
                    break
                }
                turns.push({ inputDigest: digest('input', turn.prompt.text), outputDigest: digest('output', output), toolCallIds: turn.toolCallIds, endSeq: seq })
                turnStarts.push(turn.startSeq)
                turn = undefined
                break
            }
            default:
                if (!tailSuffix) unsupported()
                resetTail()
                break
        }
    }
    if (queued || turn || turns.length === 0) unsupported()
    return turns
}
