import { randomUUID } from 'node:crypto'
import { classifyKind, extractSearchableMessageText, getFlavorLabel, isKnownFlavor, isObject, unwrapRoleWrappedRecordEnvelope } from '@berry/protocol'
import type { Session, SyncEvent } from '@berry/protocol/types'
import type { Store, StoredMessage } from '../store'

/**
 * The two things a session can leave unsaid, and that the hub says itself.
 *
 * A turn that ends gives a sign — the launcher's `ready` — but the sign is not shown anywhere: on
 * 2026-12-24 a DSH turn ended right after a thinking block of 33 739 characters, with no text reply, and the
 * person looking at the phone saw a collapsed "Reasoning" as the last thing on screen and took it for a
 * dropped connection. The turn was over; nothing said so. So when a turn ends on anything but a text reply,
 * the hub says what the last output was and that the turn is over.
 *
 * A turn that stays open can also go quiet. A launcher on 0.2.73 or later says so itself after three minutes
 * (cli `TurnStallWatch`); its line is a stored row, which restarts the clock here, so this watch never
 * reaches its six minutes for such a process. For every other process — older code, or an agent whose
 * launcher has no watch — the hub is the one to say it, provided the process is still answering heartbeats:
 * a turn nobody is driving is not "working silently", and the session shows as offline on its own.
 *
 * Both say the state of things and decide nothing: no resend, no stop, no change to the turn.
 */

/** How long a turn the agent itself holds open may produce nothing before the hub says so. Twice the
 *  launcher's own three minutes: a launcher that speaks has done so by then. */
export const HUB_TURN_STALL_FIRST_NOTICE_MS = 6 * 60_000
export const HUB_TURN_STALL_REPEAT_MS = 5 * 60_000
/** A heartbeat comes about every 20 seconds; past this the process is not "quietly working", it is going away. */
const HEARTBEAT_FRESH_MS = 90_000
/** A stop is only read as the end of the turn it interrupted while that turn can still be ending. */
const ABORT_RELEVANT_MS = 10 * 60_000

export type TurnEndReading =
    /** The turn ended with a text reply. */
    | { kind: 'text' }
    /** Its last output was a thinking block. */
    | { kind: 'thinking'; characters: number }
    /** Its last output was a tool call (`name` empty when only the result row was read). */
    | { kind: 'tool-call'; name: string; failed: boolean }
    /** Nothing to say: no output before the end, the launcher said something itself, the person stopped
     *  the turn, it ended on a tool that waits for an answer, or the last row is a shape not read here. */
    | { kind: 'silent'; reason: 'no-output' | 'launcher-spoke' | 'waiting' | 'unreadable' }

type OutputReading = TurnEndReading | 'skip'

function textLength(value: unknown): number {
    return typeof value === 'string' ? value.length : 0
}

/** A tool call a turn may end on because it waits for the person: a question, or a plan to approve. */
function isWaitingTool(name: string): boolean {
    // Only the known functions wrapper is stripped, never an MCP prefix or suffix (as `notifications/inputRequest` does).
    return classifyKind(name.startsWith('functions.') ? name.slice('functions.'.length) : name) === 'input'
}

/** The agent's own name, as the rest of the hub says it (`notifications/sessionInfo`, kept there for its own reasons). */
function agentName(session: Session): string {
    const flavor = session.metadata?.flavor
    return flavor && isKnownFlavor(flavor) ? getFlavorLabel(flavor) : 'Agent'
}

function eventRow(message: unknown): { type: string } | null {
    const record = unwrapRoleWrappedRecordEnvelope(message)
    const content = record?.content
    if (record?.role !== 'agent' || !isObject(content) || content.type !== 'event') return null
    const data = isObject(content.data) ? content.data : null
    return { type: typeof data?.type === 'string' ? data.type : '' }
}

/** What one stored row says when it is the agent's last output of a turn. */
function readOutputRow(message: unknown): OutputReading {
    const record = unwrapRoleWrappedRecordEnvelope(message)
    if (!record || (record.role !== 'agent' && record.role !== 'assistant')) return 'skip'
    const searched = extractSearchableMessageText(message)
    if (searched?.role === 'assistant' && searched.text.trim().length > 0) return { kind: 'text' }
    const content = record.content
    if (!isObject(content)) return 'skip'

    if (content.type === 'codex') {
        const data = isObject(content.data) ? content.data : null
        switch (data?.type) {
            case 'reasoning': {
                const characters = textLength(data.message)
                return characters > 0 ? { kind: 'thinking', characters } : 'skip'
            }
            case 'tool-call': {
                const name = typeof data.name === 'string' ? data.name : ''
                if (isWaitingTool(name)) return { kind: 'silent', reason: 'waiting' }
                return { kind: 'tool-call', name, failed: data.status === 'failed' }
            }
            case 'tool-call-result':
                return { kind: 'tool-call', name: '', failed: data.is_error === true }
            // The agent reported an error of its own; that line is on screen already.
            case 'error':
                return { kind: 'silent', reason: 'launcher-spoke' }
            default:
                return 'skip'
        }
    }

    if (content.type === 'output') {
        const data = isObject(content.data) ? content.data : null
        if (data?.type !== 'assistant') return 'skip'
        const message = isObject(data.message) ? data.message : null
        const blocks = Array.isArray(message?.content) ? message.content : []
        let thinking = 0
        let last: 'thinking' | 'tool-call' = 'thinking'
        let toolName = ''
        for (const block of blocks) {
            if (!isObject(block)) continue
            if (block.type === 'thinking' || block.type === 'red_thinking') {
                thinking += textLength(block.thinking)
                last = 'thinking'
            } else if (block.type === 'tool_use') {
                toolName = typeof block.name === 'string' ? block.name : ''
                last = 'tool-call'
            }
        }
        if (last === 'tool-call') {
            return isWaitingTool(toolName) ? { kind: 'silent', reason: 'waiting' } : { kind: 'tool-call', name: toolName, failed: false }
        }
        return thinking > 0 ? { kind: 'thinking', characters: thinking } : 'skip'
    }

    // A shape this module does not know: never read as "no reply".
    return 'skip'
}

/**
 * Reads how a turn ended from the session's newest rows (oldest first), back from the `ready` row that ended
 * it. Stops at the turn's last output; a `ready` or a prompt reached first means the turn produced nothing
 * that is read here, and any other launcher event means the launcher said something in this turn itself.
 */
export function readTurnEnd(rows: readonly StoredMessage[], readyMessageId: string | null): TurnEndReading {
    let index = readyMessageId === null ? -1 : rows.findIndex((row) => row.id === readyMessageId)
    if (index < 0) index = rows.length - 1
    // Anything that came after the end — a line the hub or the launcher wrote, a prompt that began another
    // turn — means this end has been spoken for already; the same end is never said twice.
    for (let j = rows.length - 1; j > index; j -= 1) {
        const newer = rows[j]
        if (!newer) break
        if (unwrapRoleWrappedRecordEnvelope(newer.content)?.role === 'user' || eventRow(newer.content)) {
            return { kind: 'silent', reason: 'launcher-spoke' }
        }
    }
    for (let i = index; i >= 0; i -= 1) {
        const row = rows[i]
        if (!row) break
        const record = unwrapRoleWrappedRecordEnvelope(row.content)
        if (record?.role === 'user') return { kind: 'silent', reason: 'no-output' }
        const event = eventRow(row.content)
        if (event) {
            if (event.type === 'ready') {
                if (i === index) continue
                return { kind: 'silent', reason: 'no-output' }
            }
            return { kind: 'silent', reason: 'launcher-spoke' }
        }
        const output = readOutputRow(row.content)
        if (output !== 'skip') return output
    }
    return { kind: 'silent', reason: 'unreadable' }
}

export function turnEndNotice(agent: string, reading: TurnEndReading): string | null {
    switch (reading.kind) {
        case 'thinking':
            return `${agent} ended this turn without a text reply. Its last output was a thinking block `
                + `(${reading.characters.toLocaleString('en-US')} characters). Send a message to continue.`
        case 'tool-call':
            return `${agent} ended this turn without a text reply. Its last output was `
                + `${reading.name ? `the tool call ${reading.name}` : 'a tool result'}${reading.failed ? ', which failed' : ''}. `
                + 'Send a message to continue.'
        default:
            return null
    }
}

/** How many times the silences of one turn are spoken of — the same number the launcher's own watch keeps to (cli
 *  `TURN_STALL_MAX_NOTICES`): a turn left open for hours on a tool call must not fill the chat with the same line.
 *  The last one says so. */
export const HUB_TURN_STALL_MAX_NOTICES = 6

/** The sentence the launcher's own watch uses (cli `turnStalledNotice`), so one silence reads the same whichever side says it. */
export function turnStallNotice(agent: string, silentMs: number, last = false): string {
    const minutes = Math.max(1, Math.floor(silentMs / 60_000))
    return `${agent} has sent nothing for ${minutes} minute${minutes === 1 ? '' : 's'} and the turn is still open. `
        + 'It may be waiting on the model or running a long tool call. If this goes on for far longer than usual, '
        + 'stop the turn and send the message again.'
        + (last ? ` This is the last time it is said until ${agent} sends something; the turn stays open until it is stopped.` : '')
}

function hasPendingRequests(session: Session): boolean {
    return Object.keys(session.agentState?.requests ?? {}).length > 0
}

export type TurnNoticesDeps = {
    store: Pick<Store, 'messages'>
    getSession: (sessionId: string) => Session | null | undefined
    /** Every session whose turn the agent itself holds open, with how long each has produced nothing. */
    turnSilences: (now: number) => Array<{ sessionId: string; silentMs: number }>
    /** Fans a row the hub wrote out to the clients, as a launcher's own notice is fanned out. */
    publish: (event: SyncEvent) => void
    now?: () => number
}

export class TurnNotices {
    private readonly abortedAtBySessionId = new Map<string, number>()
    private readonly nextStallNoticeAtBySessionId = new Map<string, number>()
    private readonly stallNoticesBySessionId = new Map<string, number>()
    private readonly now: () => number

    constructor(private readonly deps: TurnNoticesDeps) {
        this.now = deps.now ?? Date.now
    }

    /** The hub asked this session's agent to stop: the turn that ends next is the one that was stopped. */
    noteAbort(sessionId: string): void {
        this.abortedAtBySessionId.set(sessionId, this.now())
    }

    /** A launcher's `ready` row was stored for the session; says what the turn ended on, unless that needs no saying. */
    onTurnEnd(sessionId: string, readyMessageId: string | null): void {
        const now = this.now()
        const abortedAt = this.abortedAtBySessionId.get(sessionId)
        this.abortedAtBySessionId.delete(sessionId)
        if (abortedAt !== undefined && now - abortedAt <= ABORT_RELEVANT_MS) return
        const session = this.deps.getSession(sessionId)
        if (!session) return
        const reading = readTurnEnd(this.deps.store.messages.getMessages(sessionId, 200), readyMessageId)
        const text = turnEndNotice(agentName(session), reading)
        if (text !== null) this.say(sessionId, text)
    }

    /** On the hub's inactivity tick: one line per open turn that has gone quiet, then one every five minutes, six times at most. */
    sweep(): void {
        const now = this.now()
        const open = this.deps.turnSilences(now)
        const openIds = new Set<string>()
        for (const { sessionId, silentMs } of open) {
            openIds.add(sessionId)
            const said = this.stallNoticesBySessionId.get(sessionId) ?? 0
            // The first line of a turn waits six minutes; a silence that follows it is worth a repeat's worth, and is
            // counted from whatever came last (a line, or something the agent produced).
            if (silentMs < (said === 0 ? HUB_TURN_STALL_FIRST_NOTICE_MS : HUB_TURN_STALL_REPEAT_MS)) continue
            if (said >= HUB_TURN_STALL_MAX_NOTICES) continue
            const nextAt = this.nextStallNoticeAtBySessionId.get(sessionId)
            if (nextAt !== undefined && now < nextAt) continue
            const session = this.deps.getSession(sessionId)
            if (!session?.active || now - session.activeAt > HEARTBEAT_FRESH_MS) continue
            // A question or a permission is on screen: the turn is waiting on the person, not gone quiet.
            if (hasPendingRequests(session)) continue
            this.say(sessionId, turnStallNotice(agentName(session), silentMs, said + 1 >= HUB_TURN_STALL_MAX_NOTICES))
            this.stallNoticesBySessionId.set(sessionId, said + 1)
            this.nextStallNoticeAtBySessionId.set(sessionId, now + HUB_TURN_STALL_REPEAT_MS)
        }
        for (const sessionId of this.nextStallNoticeAtBySessionId.keys()) {
            if (!openIds.has(sessionId)) this.nextStallNoticeAtBySessionId.delete(sessionId)
        }
        for (const sessionId of this.stallNoticesBySessionId.keys()) {
            if (!openIds.has(sessionId)) this.stallNoticesBySessionId.delete(sessionId)
        }
        for (const [sessionId, at] of this.abortedAtBySessionId) {
            if (now - at > ABORT_RELEVANT_MS) this.abortedAtBySessionId.delete(sessionId)
        }
    }

    /** Stored as a launcher's own notice is stored, so every client shows it as it shows those. It is the hub
     *  speaking, not the agent working: nothing here counts as agent progress. */
    private say(sessionId: string, text: string): void {
        const { message } = this.deps.store.messages.addMessageSweepingLiveSnapshots(sessionId, {
            role: 'agent',
            content: { id: randomUUID(), type: 'event', data: { type: 'message', message: text } }
        })
        this.deps.publish({
            type: 'message-received',
            sessionId,
            message: {
                id: message.id,
                seq: message.seq,
                localId: message.localId,
                content: message.content,
                createdAt: message.createdAt,
                invokedAt: message.invokedAt,
                ...(message.contentRevision ? { contentRevision: message.contentRevision } : {})
            }
        })
    }
}
