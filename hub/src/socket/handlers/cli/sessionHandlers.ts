import type { ClientToServerEvents, SSEStreamKind } from '@berry/protocol'
import { MessageStreamDeltaPayloadSchema, MessageStreamEndPayloadSchema } from '@berry/protocol'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import type { CopilotAgentMode } from '@berry/protocol'
import type { AgentState, BackgroundTask, CodexCollaborationMode, Metadata, PermissionMode } from '@berry/protocol/types'
import { getToolCallId, isRedundantGoalStatusEventContent } from '@berry/protocol/messages'
import type { Store, StoredSession } from '../../../store'
import type { SyncEvent } from '../../../sync/syncEngine'
import { extractTodoWriteTodosFromMessageContent } from '../../../sync/todos'
import { extractTeamStateFromMessageContent, applyTeamStateDelta } from '../../../sync/teams'
import { extractBackgroundTasks } from '../../../sync/backgroundTasks'
import { shouldRecordSessionActivity } from '../../../sync/sessionActivity'
import type { CliSocketWithData } from '../../socketTypes'
import type { SessionEndReason } from '@berry/protocol'
import type { AccessErrorReason, AccessResult } from './types'
import { getConfiguration } from '../../../configuration'
import { stripExternalRefsWhenAwarenessDisabled, externalRefsInMetadataValid } from '../../../sync/externalRefsPolicy'
import { cliMetadataWaitingValid } from '../../../sync/waitingMetadataPolicy'
import { clearAgentTerminalBuffer } from '../../agentTerminalBuffer'

export { cliMetadataWaitingValid }

function gateExternalRefs(metadata: unknown): unknown {
    let awarenessEnabled = false
    try {
        awarenessEnabled = getConfiguration().githubPrAwareness
    } catch {
        awarenessEnabled = false
    }
    return stripExternalRefsWhenAwarenessDisabled(metadata, awarenessEnabled)
}

type SessionAlivePayload = {
    sid: string
    time: number
    thinking?: boolean
    /** Whether this process can answer `verify-delivery`; a launcher installs it after the socket connects. */
    deliveryVerify?: boolean
    /**
     * The waiting prompts this process holds (ids). A heartbeat that names them is answered by a replay that leaves
     * them out: the hub sends only what is missing. Absent on an older build, or when there are too many to name — the
     * hub then replays everything, as it always did.
     */
    heldLocalIds?: string[]
    /**
     * This process writes a record down before every prompt it sends, so it can answer for rows the process before it
     * left behind. Read off the heartbeat that carries it — not remembered on the socket — because the heartbeat is
     * also where the hub learns that the process changed, and decides there whether to ask before it settles.
     */
    deliveryJournal?: boolean
    mode?: 'local' | 'remote'
    permissionMode?: PermissionMode
    model?: string | null
    modelReasoningEffort?: string | null
    effort?: string | null
    serviceTier?: string | null
    collaborationMode?: CodexCollaborationMode
    copilotAgentMode?: CopilotAgentMode
}

type SessionEndPayload = {
    sid: string
    time: number
    reason?: SessionEndReason
}

type SessionReadyPayload = {
    sid: string
    time: number
}

type ResolveSessionAccess = (sessionId: string, opts?: { fresh?: boolean }) => AccessResult<StoredSession>

type EmitAccessError = (scope: 'session' | 'machine', id: string, reason: AccessErrorReason) => void

type UpdateMetadataHandler = ClientToServerEvents['update-metadata']
type UpdateStateHandler = ClientToServerEvents['update-state']

const messageSchema = z.object({
    sid: z.string(),
    message: z.union([z.string(), z.unknown()]),
    localId: z.string().optional(),
    // Client-provided origin timestamp (epoch ms) — e.g. a Claude transcript
    // entry's own `timestamp`. Only honored for agent messages (no localId);
    // see addMessage in messages.ts.
    createdAt: z.number().optional()
})

const updateMetadataSchema = z.object({
    sid: z.string(),
    expectedVersion: z.number().int(),
    metadata: z.unknown()
})

const updateStateSchema = z.object({
    sid: z.string(),
    expectedVersion: z.number().int(),
    agentState: z.unknown().nullable()
})

// Hub-only merge/clear/title links. CLI update-metadata must not forge or erase them
// (same strip/restore as supersededBySessionId — see sessionHandlers.test.ts).
const HUB_OWNED_METADATA_KEYS = [
    'codexImportedAt',
    'codexResumePending',
    'codexArchivedFork',
    'piResumeAttempt',
    'ptyResumeAttempt',
    'opencodeRewind',
    'supersededBySessionId',
    'opencodeClearOperation',
    'nameLocked',
    'opencodeForkPending',
    'dshForkPending',
    'titleSuggestionAutoAttemptedAt',
    'titleSuggestionTurn',
    'jobsAcceptedFromSessionIds',
    'jobsTransferredToSessionId',
    'jobKeyRedirects',
    'promptTitle',
    'translateInput',
    'restartPendingAt',
    'historyRetention'
] as const

// Exported for the unit test that pins object-typed keys (e.g. restartPendingAt)
// to the stored value, not just scalars.
export function preserveHubOwnedMetadata(incoming: unknown, current: unknown): unknown {
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return incoming
    const next = { ...(incoming as Record<string, unknown>) }
    const existing = current && typeof current === 'object' && !Array.isArray(current)
        ? current as Record<string, unknown>
        : {}
    for (const key of HUB_OWNED_METADATA_KEYS) {
        if (Object.prototype.hasOwnProperty.call(existing, key)) next[key] = existing[key]
        else delete next[key]
    }
    // Manual-rename lock: while a web-side rename pins metadata.name, agent
    // snapshots must not overwrite it. Other keys merge as usual; the agent's
    // own name value is silently dropped. nameLocked itself is hub-owned
    // above, so only the owner toggle (re-enable) can lift the pin.
    if (existing.nameLocked === true && typeof existing.name === 'string') {
        next.name = existing.name
    }
    const rewind = existing.opencodeRewind as { phase?: string } | undefined
    if (rewind && ['reserved', 'prepared', 'unknown'].includes(rewind.phase ?? '')) {
        for (const key of ['opencodeHistoryCheckpoint', 'conversationHistoryIndexes', 'conversationHistoryPoints']) next[key] = existing[key]
    }
    return next
}

export type SessionHandlersDeps = {
    store: Store
    resolveSessionAccess: ResolveSessionAccess
    emitAccessError: EmitAccessError
    onSessionAlive?: (payload: SessionAlivePayload) => void
    onSessionReady?: (payload: SessionReadyPayload) => void
    onSessionEnd?: (payload: SessionEndPayload) => void
    onWebappEvent?: (event: SyncEvent) => void
    onBackgroundTasks?: (sessionId: string, tasks: BackgroundTask[]) => void
    onSessionActivity?: (sessionId: string, updatedAt: number) => void
    /** tiann/hapi#1820: any message is agent progress, either direction. */
    onAgentProgress?: (sessionId: string, at: number) => void
    /** Drops the queued-thinking grace so synchronous CLI handlers (e.g. slash
     *  commands) don't leave the spinner stuck for the full grace window. */
    onMessagesConsumed?: (sessionId: string) => void
}

export function registerSessionHandlers(socket: CliSocketWithData, deps: SessionHandlersDeps): void {
    const { store, resolveSessionAccess, emitAccessError, onSessionAlive, onSessionReady, onSessionEnd, onWebappEvent, onBackgroundTasks, onSessionActivity, onAgentProgress, onMessagesConsumed } = deps
    const socketActiveStreams = new Map<string, { sid: string; streamId: string; kind: SSEStreamKind }>()

    socket.on('message-stream-delta', (data: unknown) => {
        const parsed = MessageStreamDeltaPayloadSchema.safeParse(data)
        if (!parsed.success) {
            return
        }
        const { sid, streamId, kind, seq, offset, delta, createdAt } = parsed.data
        const sessionAccess = resolveSessionAccess(sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', sid, sessionAccess.reason)
            return
        }
        socketActiveStreams.set(`${sid}:${streamId}`, { sid, streamId, kind })
        onAgentProgress?.(sid, Date.now())
        onWebappEvent?.({
            type: 'stream-delta',
            sessionId: sid,
            streamId,
            kind,
            seq,
            offset,
            delta,
            ...(createdAt !== undefined ? { createdAt } : {})
        })
    })

    socket.on('message-stream-end', (data: unknown) => {
        const parsed = MessageStreamEndPayloadSchema.safeParse(data)
        if (!parsed.success) {
            return
        }
        const { sid, streamId, kind, finalText, localId } = parsed.data
        const sessionAccess = resolveSessionAccess(sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', sid, sessionAccess.reason)
            return
        }
        socketActiveStreams.delete(`${sid}:${streamId}`)
        onWebappEvent?.({
            type: 'stream-end',
            sessionId: sid,
            streamId,
            kind,
            ...(finalText !== undefined ? { finalText } : {}),
            ...(localId !== undefined ? { localId } : {}),
            reason: 'completed'
        })
    })

    socket.on('disconnect', () => {
        if (socketActiveStreams.size === 0) {
            return
        }
        for (const active of socketActiveStreams.values()) {
            onWebappEvent?.({
                type: 'stream-end',
                sessionId: active.sid,
                streamId: active.streamId,
                kind: active.kind,
                reason: 'session-ended'
            })
        }
        socketActiveStreams.clear()
    })

    socket.on('native-queue-message', data => {
        const parsed = z.object({ sid: z.string(), localId: z.string().min(1), text: z.string().nullable() }).safeParse(data)
        if (!parsed.success) return
        const { sid, localId, text } = parsed.data
        // Fresh resolve: the capabilities gate below decides whether the
        // queue ledger is written, and capabilities can change via metadata
        // writes (e.g. a merge copying capabilities onto this session) — a
        // memo snapshot could silently drop or wrongly accept the entry.
        // Queued input is human-paced, not a stream hot path.
        const access = resolveSessionAccess(sid, { fresh: true })
        if (!access.ok) { emitAccessError('session', sid, access.reason); return }
        const metadata = access.value.metadata as Metadata | null
        if (!metadata?.capabilities?.concurrentClients) return
        if (text === null) {
            const prior = store.messages.lookupQueuedMessage(sid, localId)
            if ('resolvedId' in prior && store.messages.deleteQueuedMessageById(sid, localId)) {
                onWebappEvent?.({ type: 'message-cancelled', sessionId: sid, messageId: prior.resolvedId, localId })
            }
        } else {
            const message = store.messages.syncNativeQueuedMessage(sid, localId, text)
            onWebappEvent?.({ type: 'message-received', sessionId: sid, message })
        }
    })

    socket.on('message', (data: unknown) => {
        const parsed = messageSchema.safeParse(data)
        if (!parsed.success) {
            return
        }

        const { sid, localId, createdAt } = parsed.data
        const raw = parsed.data.message

        const content = typeof raw === 'string'
            ? (() => {
                try {
                    return JSON.parse(raw) as unknown
                } catch {
                    return raw
                }
            })()
            : raw

        const sessionAccess = resolveSessionAccess(sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', sid, sessionAccess.reason)
            return
        }
        const session = sessionAccess.value

        if (isRedundantGoalStatusEventContent(content)) {
            return
        }

        // A background-task snapshot is session state, not chat: apply it
        // without storing a hidden row.
        const backgroundTasks = extractBackgroundTasks(content)
        if (backgroundTasks !== null) {
            onBackgroundTasks?.(sid, backgroundTasks)
            return
        }

        const wasStored = Boolean(localId && store.messages.lookupQueuedMessage(sid, localId).status !== 'absent')
        // ACP agents re-emit one tool call under a stable callId for every
        // state tick. When that callId is still live in the session tail, fold
        // the tick into the call's existing row instead of appending another
        // one, and broadcast the merged row under its original id/seq so
        // clients upsert it in place. Peer CLIs in the session room dedupe
        // that re-emit by message id, harmlessly: only user rows reach a
        // consumer there (onUserMessage), agent rows do not.
        const callId = getToolCallId(content)
        const stored = callId !== null && !wasStored
            ? store.messages.upsertToolCallMessage(sid, content, callId, localId, createdAt)
            : store.messages.addMessageSweepingLiveSnapshots(sid, content, localId, undefined, createdAt)
        const msg = stored.message
        // A merged row keeps its first snapshot's createdAt for stable
        // ordering, but derived todo/team versions must strictly advance
        // (setSessionTodos/setSessionTeamState gate on *_updated_at < candidate),
        // so stamp them at merge time instead.
        const derivedAt = stored.updated ? Math.max(Date.now(), msg.createdAt + 1) : msg.createdAt
        // A merged row keeps its first snapshot's createdAt for stable
        // ordering, but each repeated tick must still advance the
        // keepalive-idle clock: feeding onAgentProgress the frozen
        // first-snapshot timestamp lets an ACP call with thinking=false and
        // no background task be marked idle despite fresh updates.
        const progressAt = stored.updated ? Date.now() : msg.createdAt
        // The durable row already exists; replay must not be mistaken for
        // fresh agent progress or trigger another round of UI updates.
        if (wasStored) return

        // A reasoning stream arrives as a series of growing snapshots under one
        // stable id, so a stream should cost one row rather than one per
        // interval. The addMessageSweepingLiveSnapshots call above already
        // retired the earlier live snapshots of the incoming message's own
        // reasoning/text streams in the same transaction (INSERT first, then
        // DELETE — a crash rolls back both, so the stream never loses its
        // newest row). Tool-call content never carries a stream id, so the
        // upsert branch needs no sweep. Only rows marked live are eligible;
        // the settled message that closes a stream survives and also sweeps
        // up its own leftovers.

        // tiann/hapi#1820: every stored message proves the agent is doing
        // something, so it refreshes the keepalive-idle clock. Only human
        // turns additionally bump `updatedAt` (list ordering).
        onAgentProgress?.(sid, progressAt)

        if (shouldRecordSessionActivity(content)) {
            onSessionActivity?.(sid, msg.createdAt)
        }

        const todos = extractTodoWriteTodosFromMessageContent(content)
        if (todos) {
            const updated = store.sessions.setSessionTodos(sid, todos, derivedAt, session.namespace)
            if (updated) {
                const stored = store.sessions.getSession(sid)
                onWebappEvent?.({
                    type: 'session-updated',
                    sessionId: sid,
                    data: {
                        todos: {
                            version: stored?.todosUpdatedAt ?? msg.createdAt,
                            value: todos
                        },
                        updatedAt: stored?.updatedAt ?? msg.createdAt
                    }
                })
            }
        }

        const teamDelta = extractTeamStateFromMessageContent(content)
        if (teamDelta) {
            const existingSession = store.sessions.getSession(sid)
            const existingTeamState = existingSession?.teamState as import('@berry/protocol/types').TeamState | null | undefined
            const newTeamState = applyTeamStateDelta(existingTeamState ?? null, teamDelta)
            const updated = store.sessions.setSessionTeamState(sid, newTeamState, derivedAt, session.namespace)
            if (updated) {
                const stored = store.sessions.getSession(sid)
                // Versioned clear: value null = TeamDelete. Consumers gate on
                // version (store team_state_updated_at) so dual SSE cannot
                // resurrect a deleted team from a lagged older event.
                onWebappEvent?.({
                    type: 'session-updated',
                    sessionId: sid,
                    data: {
                        teamState: {
                            version: stored?.teamStateUpdatedAt ?? msg.createdAt,
                            value: newTeamState
                        },
                        updatedAt: stored?.updatedAt ?? msg.createdAt
                    }
                })
            }
        }

        const update = {
            id: randomUUID(),
            seq: msg.seq,
            createdAt: Date.now(),
            body: {
                t: 'new-message' as const,
                sid,
                message: {
                    id: msg.id,
                    seq: msg.seq,
                    createdAt: msg.createdAt,
                    localId: msg.localId,
                    content: msg.content
                }
            }
        }
        socket.to(`session:${sid}`).emit('update', update)

        onWebappEvent?.({
            type: 'message-received',
            sessionId: sid,
            message: {
                id: msg.id,
                seq: msg.seq,
                localId: msg.localId,
                content: msg.content,
                createdAt: msg.createdAt,
                invokedAt: msg.invokedAt,
                ...(msg.contentRevision ? { contentRevision: msg.contentRevision } : {})
            }
        })
    })

    const handleUpdateMetadata: UpdateMetadataHandler = (data, cb) => {
        const parsed = updateMetadataSchema.safeParse(data)
        if (!parsed.success) {
            cb({ result: 'error' })
            return
        }

        const { sid, metadata, expectedVersion } = parsed.data
        // Fresh resolve: preserveHubOwnedMetadata below merges against
        // sessionAccess.value.metadata, so the base must be the live row.
        // A memo-stale base would drop a concurrently-set hub-owned key or
        // resurrect a concurrently-cleared one in this very write.
        const sessionAccess = resolveSessionAccess(sid, { fresh: true })
        if (!sessionAccess.ok) {
            cb({ result: 'error', reason: sessionAccess.reason })
            return
        }

        const gatedMetadata = gateExternalRefs(metadata)
        if (!externalRefsInMetadataValid(gatedMetadata)) {
            cb({ result: 'error' })
            return
        }
        if (!cliMetadataWaitingValid(gatedMetadata)) {
            cb({ result: 'error' })
            return
        }

        const result = store.sessions.updateSessionMetadata(
            sid,
            preserveHubOwnedMetadata(gatedMetadata, sessionAccess.value.metadata),
            expectedVersion,
            sessionAccess.value.namespace
        )
        if (result.result === 'success') {
            cb({ result: 'success', version: result.version, metadata: result.value })
        } else if (result.result === 'version-mismatch') {
            cb({ result: 'version-mismatch', version: result.version, metadata: result.value })
        } else {
            cb({ result: 'error' })
        }

        if (result.result === 'success') {
            const stored = store.sessions.getSession(sid)
            const update = {
                id: randomUUID(),
                seq: Date.now(),
                createdAt: Date.now(),
                body: {
                    t: 'update-session' as const,
                    sid,
                    // Broadcast the persisted (merged) value, not the pre-merge
                    // payload — otherwise other CLIs in the session room would
                    // overwrite their local cache with a tokenless metadata
                    // snapshot even though the DB row was preserved.
                    // See store.sessions.mergeSessionMetadata for the merge
                    // contract.
                    metadata: { version: result.version, value: result.value },
                    agentState: null
                }
            }
            socket.to(`session:${sid}`).emit('update', update)
            onWebappEvent?.({
                type: 'session-updated',
                sessionId: sid,
                // The unknown-cast here mirrors the schema's MetadataSchema.nullable()
                // shape: the store returns raw JSON, the wire schema parses it on
                // both ends. Keeping the broadcast shape identical to the socket.io
                // `update-session` body (line ~213) lets the same patch travel
                // through both fan-out channels without divergence.
                data: {
                    metadata: { version: result.version, value: result.value as Metadata | null },
                    updatedAt: stored?.updatedAt ?? Date.now()
                }
            })
        }
    }

    socket.on('update-metadata', handleUpdateMetadata)

    const handleUpdateState: UpdateStateHandler = (data, cb) => {
        const parsed = updateStateSchema.safeParse(data)
        if (!parsed.success) {
            cb({ result: 'error' })
            return
        }

        const { sid, agentState, expectedVersion } = parsed.data
        const sessionAccess = resolveSessionAccess(sid)
        if (!sessionAccess.ok) {
            cb({ result: 'error', reason: sessionAccess.reason })
            return
        }

        const result = store.sessions.updateSessionAgentState(
            sid,
            agentState,
            expectedVersion,
            sessionAccess.value.namespace
        )
        if (result.result === 'success') {
            cb({ result: 'success', version: result.version, agentState: result.value })
        } else if (result.result === 'version-mismatch') {
            cb({ result: 'version-mismatch', version: result.version, agentState: result.value })
        } else {
            cb({ result: 'error' })
        }

        if (result.result === 'success') {
            const stored = store.sessions.getSession(sid)
            const update = {
                id: randomUUID(),
                seq: Date.now(),
                createdAt: Date.now(),
                body: {
                    t: 'update-session' as const,
                    sid,
                    metadata: null,
                    agentState: { version: result.version, value: agentState }
                }
            }
            socket.to(`session:${sid}`).emit('update', update)
            onWebappEvent?.({
                type: 'session-updated',
                sessionId: sid,
                data: {
                    agentState: { version: result.version, value: agentState as AgentState | null },
                    updatedAt: stored?.updatedAt ?? Date.now()
                }
            })
        }
    }

    socket.on('update-state', handleUpdateState)

    socket.on('session-alive', (data: SessionAlivePayload) => {
        if (!data || typeof data.sid !== 'string' || typeof data.time !== 'number') {
            return
        }
        const sessionAccess = resolveSessionAccess(data.sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            return
        }
        // Remember what this process can do on this socket. The connect-time handshake is written once, before a launcher
        // installs its `verify-delivery` answerer; the heartbeat is how a later install becomes visible.
        if (typeof data.deliveryVerify === 'boolean') {
            socket.data.deliveryVerify = data.deliveryVerify
        }
        onSessionAlive?.(data)
    })

    socket.on('session-ready', (data: SessionReadyPayload) => {
        if (!data || typeof data.sid !== 'string' || typeof data.time !== 'number') {
            return
        }
        const sessionAccess = resolveSessionAccess(data.sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            return
        }
        onSessionReady?.(data)
    })

    /**
     * What the hub answers a `messages-consumed` that asked for a receipt (a sender that passes an
     * acknowledgement callback). `ok: true` once the rows are stamped: nothing further is wanted of
     * the sender. `ok: false` when the hub could not record it — the payload is malformed, the
     * session is not this socket's to acknowledge, or the write failed — so a sender that retries
     * knows not to keep asking. A sender that asks for no receipt is answered nothing, as before.
     */
    type ConsumedReceipt = { ok: boolean }

    socket.on('messages-consumed', (data: { sid: string; localIds: string[]; clearQueuedThinkingGrace?: boolean; steered?: boolean }, receipt?: (result: ConsumedReceipt) => void) => {
        if (!data || typeof data.sid !== 'string' || !Array.isArray(data.localIds)) {
            receipt?.({ ok: false })
            return
        }
        const localIds = data.localIds.filter((id): id is string => typeof id === 'string')
        if (localIds.length === 0) {
            // Nothing named: there is no row to stamp, and nothing for a sender to ask again.
            receipt?.({ ok: true })
            return
        }
        const sessionAccess = resolveSessionAccess(data.sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            receipt?.({ ok: false })
            return
        }
        const invokedAt = Date.now()
        let sessionUpdatedAt: number
        try {
            sessionUpdatedAt = store.recordMessagesConsumed(
                data.sid,
                localIds,
                invokedAt,
                sessionAccess.value.namespace
            )
        } catch (err) {
            console.error('recordMessagesConsumed failed', err)
            receipt?.({ ok: false })
            return
        }

        try {
            onSessionActivity?.(data.sid, sessionUpdatedAt)
        } catch (err) {
            console.error('onSessionActivity failed', err)
        }

        // Only drop the queued-thinking grace when the CLI explicitly opts in
        // (synchronous handlers like slash commands that will never send
        // their own `thinking=true` keepalive). Normal queue drains still
        // need the grace so the spinner doesn't flicker between the queue
        // shift and `backend.prompt` start.
        if (data.clearQueuedThinkingGrace === true) {
            onMessagesConsumed?.(data.sid)
        }
        // Emit only after the DB transaction succeeds. This is an ACK-level
        // batch contract, so preserve its original timestamp even when IDs are
        // heterogeneous, replayed, or unknown. `steered` is a live-only signal
        // (never persisted) that marks mid-turn delivery for the web badge.
        onWebappEvent?.({ type: 'messages-consumed', sessionId: data.sid, localIds, invokedAt, ...(data.steered === true ? { steered: true } : {}) })
        receipt?.({ ok: true })
    })

    socket.on('messages-indeterminate', (data: { sid: string; localIds: string[] }) => {
        if (!data || typeof data.sid !== 'string' || !Array.isArray(data.localIds)) {
            return
        }
        const localIds = data.localIds.filter((id): id is string => typeof id === 'string')
        if (localIds.length === 0) return
        const sessionAccess = resolveSessionAccess(data.sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            return
        }
        try {
            store.recordMessagesIndeterminate(data.sid, localIds, sessionAccess.value.namespace)
        } catch (err) {
            console.error('recordMessagesIndeterminate failed', err)
            return
        }
        onWebappEvent?.({ type: 'messages-indeterminate', sessionId: data.sid, localIds })
    })

    socket.on('messages-steer-state', (
        data: { sid: string; localIds: string[]; state: 'queued' | 'dispatching' },
        ack?: (response: { ok: boolean }) => void
    ) => {
        const reply = typeof ack === 'function' ? ack : () => {}
        if (!data || typeof data.sid !== 'string' || !Array.isArray(data.localIds)
            || (data.state !== 'queued' && data.state !== 'dispatching')) {
            reply({ ok: false })
            return
        }
        const localIds = data.localIds.filter((id): id is string => typeof id === 'string')
        if (localIds.length === 0) {
            reply({ ok: false })
            return
        }
        const sessionAccess = resolveSessionAccess(data.sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            reply({ ok: false })
            return
        }
        try {
            const ok = store.recordSteerDeliveryState(
                data.sid,
                localIds,
                data.state,
                sessionAccess.value.namespace
            )
            reply({ ok })
            if (ok) {
                onWebappEvent?.(data.state === 'queued'
                    ? { type: 'messages-requeued', sessionId: data.sid, localIds }
                    : { type: 'messages-indeterminate', sessionId: data.sid, localIds, dispatching: true })
            }
        } catch (err) {
            console.error('recordSteerDeliveryState failed', err)
            reply({ ok: false })
        }
    })

    socket.on('session-end', (data: SessionEndPayload) => {
        if (!data || typeof data.sid !== 'string' || typeof data.time !== 'number') {
            return
        }
        // The session must be this socket's to report on.
        const sessionAccess = resolveSessionAccess(data.sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            return
        }

        // What is queued stays queued. A prompt no runtime acknowledged is not
        // said to be consumed because its session ended: the agent never saw
        // it. The row keeps `invoked_at` NULL and is shown as not sent, and the
        // session's next run is handed it (MessageService.replayImmediateQueuedMessages).
        // No kind of row is stamped here: a plain user prompt used to be, which
        // reported messages the agent never received as sent.
        for (const [key, active] of socketActiveStreams) {
            if (active.sid === data.sid) {
                socketActiveStreams.delete(key)
            }
        }
        clearAgentTerminalBuffer(data.sid)
        onSessionEnd?.(data)
    })
}
