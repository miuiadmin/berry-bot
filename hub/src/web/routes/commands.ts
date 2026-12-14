import { markWithdrawal, markCommandKind } from '../unifiedUsage'
import { enrolled } from '../apiRollout'
import { createHash } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { CommandIdSchema, CommandReceiptSchema, SessionCommandSchema, type SessionCommand } from '@berry/protocol/commands'
import type { Store } from '../../store'
import type { LedgerEntry, CommandKey } from '../../store/commandLedger'
import type { Session, SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { sessionCommandsEnabled } from '../timelinePolicy'
import { requireSessionFromParam, requireSyncEngine } from './guards'
import { changeSessionModel, sendSessionMessage, type WriteOutcome } from './sessionWrites'

type WebContext = Context<WebAppEnv>
const route = '/sessions/:id/commands'
const unknown = { code: 'command_unknown', error: 'Command outcome is uncertain; check the receipt before retrying' }
const missing = { code: 'command_not_found', error: 'Receipt not found' }

// The parsed shapes have fixed keys and bounded nesting. Preserve array order and
// normalize semantically absent send options across Web and Kotlin encoders.
function fingerprint(command: SessionCommand): string {
    const payload = command.kind === 'send' ? {
        ...command.payload,
        scheduledAt: command.payload.scheduledAt ?? undefined,
        attachments: command.payload.attachments?.length ? command.payload.attachments : undefined
    } : command.payload
    const text = JSON.stringify([command.contract, command.kind, payload], (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
            ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
    return createHash('sha256').update(text).digest('hex')
}

async function execute(engine: SyncEngine, session: Session, id: string, command: SessionCommand, accept: () => void): Promise<WriteOutcome> {
    switch (command.kind) {
        case 'send': return sendSessionMessage(engine, id, command.payload, accept)
        case 'model': return changeSessionModel(engine, id, session, command.payload)
        case 'cancel': return { status: 200, body: await engine.cancelQueuedMessage(id, command.payload.messageId,
            command.payload.automatic ? { automatic: true } : {}) }
        case 'steer': return { status: 200, body: await engine.steerQueuedMessage(id, command.payload.messageId) }
        case 'retry': return { status: 200, body: await engine.retryIndeterminateMessage(id, command.payload.messageId) }
        case 'deliver-now': return { status: 200, body: await engine.deliverQueuedMessageNow(id, command.payload.messageId) }
    }
}

// Never copy chat bodies, attachment data, or a stale message into the receipt DB.
function compact(body: Record<string, unknown>): Record<string, unknown> {
    if (body.status === 'invoked' && typeof body.message === 'object' && body.message && 'id' in body.message) {
        return { status: 'invoked', messageId: body.message.id }
    }
    return body
}

function reply(c: WebContext, engine: SyncEngine, key: CommandKey, entry: LedgerEntry, read: boolean) {
    const { sessionId, commandId } = key
    const header = { contract: 1, sessionId, commandId, kind: entry.kind }
    const uncertain = () => read ? c.json({ ...header, state: 'unknown' }) : c.json(unknown, 503)
    if (entry.state === 'pending') return read ? c.json({ ...header, state: 'pending' })
        : c.json({ code: 'command_pending', error: 'Command in progress' }, 409)
    if ((entry.state !== 'completed' && entry.state !== 'failed') || !entry.body) return uncertain()
    if (entry.state === 'failed') return read
        ? c.json({ ...header, state: 'failed', error: entry.body, status: entry.status })
        : c.json(entry.body, entry.status === 400 ? 400 : 409)
    let result = entry.body
    if (result.status === 'invoked' && typeof result.messageId === 'string') {
        const message = engine.getMessage(sessionId, result.messageId)
        if (!message) return uncertain()
        result = { status: 'invoked', message }
    }
    const answer = { ...header, state: 'completed', result }
    return CommandReceiptSchema.safeParse(answer).success ? c.json(answer) : uncertain()
}

/**
 * The message-row reference a command acts on, recorded at claim time so an
 * outcome nobody reported can still be probed later. `send` references the
 * localId the sender committed; queue operations reference their messageId
 * (kept as the recovery inventory for those kinds); `model` has no row to
 * point at, so it stays unrecoverable and keeps answering `unknown`.
 */
function dispatchReference(command: SessionCommand): string | null {
    switch (command.kind) {
        case 'send': return command.payload.localId ?? null
        case 'cancel': case 'retry': case 'steer': case 'deliver-now': return command.payload.messageId
        case 'model': return null
    }
}

// Reconstruct the original intent, not just the id. Translation preserves the
// original text; delivery mode may have been defaulted by the message service.
function recover(store: Store, key: CommandKey, entry: LedgerEntry, persist = false): LedgerEntry {
    if (entry.state !== 'unknown' || entry.kind !== 'send') return entry
    try {
        return store.commandLedger.recoverSend(key, (raw, localId, scheduledAt, hash) => {
            const row = raw as {
                role?: unknown; content?: { type?: unknown; text?: unknown; attachments?: unknown }
                meta?: { sentFrom?: unknown; translatedFrom?: unknown; deliveryMode?: unknown }
            } | null
            if (row?.role !== 'user' || row.content?.type !== 'text' || row.meta?.sentFrom !== 'webapp') return false
            const payload = { localId, scheduledAt, attachments: row.content.attachments,
                text: row.meta.translatedFrom ?? row.content.text }
            for (const deliveryMode of new Set([undefined, row.meta.deliveryMode])) {
                const parsed = SessionCommandSchema.safeParse({ contract: 1, kind: 'send', commandId: key.commandId,
                    payload: { ...payload, deliveryMode } })
                if (parsed.success && fingerprint(parsed.data) === hash) return true
            }
            return false
        }, persist) ?? entry
    } catch {
        // A missing/corrupt proof or a locked writer cannot authorize another dispatch.
        return entry
    }
}

export function createCommandRoutes(getEngine: () => SyncEngine | null, store: Store): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    function authorize(c: WebContext, commandId: string) {
        const engine = requireSyncEngine(c, getEngine)
        if (engine instanceof Response) return engine
        const access = requireSessionFromParam(c, engine)
        if (access instanceof Response) return access
        // A receipt is never redirected onto a successor session, even if a client follows GET redirects.
        if (access.sessionId !== c.req.param('id')) return c.json(missing, 404)
        const key = { sessionId: access.sessionId, namespace: c.get('namespace'), userId: c.get('userId'), commandId }
        return { engine, key, session: access.session }
    }
    app.get(`${route}/:commandId`, c => {
        c.header('Cache-Control', 'private, no-store')
        const commandId = CommandIdSchema.safeParse(c.req.param('commandId'))
        if (!commandId.success) return c.json(missing, 404)
        const access = authorize(c, commandId.data)
        if (access instanceof Response) return access
        try {
            const entry = store.commandLedger.get(access.key)
            return entry ? reply(c, access.engine, access.key, recover(store, access.key, entry), true) : c.json(missing, 404)
        } catch {
            return c.json(unknown, 503)
        }
    })
    app.post(route, bodyLimit({
        maxSize: 68 * 1024 * 1024,
        onError: c => c.json({ code: 'command_too_large', error: 'Command exceeds 68 MiB' }, 413)
    }), async c => {
        c.header('Cache-Control', 'private, no-store')
        const parsed = SessionCommandSchema.safeParse(await c.req.json().catch((error: unknown) => {
            if (error instanceof SyntaxError) return null
            throw error
        }))
        if (!parsed.success) return c.json({ code: 'invalid_command', error: 'Invalid command' }, 400)
        const command = parsed.data
        markCommandKind(c, command.kind)
        const access = authorize(c, command.commandId)
        if (access instanceof Response) return access
        const { engine, session, key } = access
        const ledger = store.commandLedger
        const hash = fingerprint(command)
        const reference = dispatchReference(command)
        if (reference && reference.length > 1024) return c.json({ code: 'invalid_command', error: 'Invalid reference' }, 400)
        let claim: ReturnType<typeof ledger.claim>
        try {
            if (!sessionCommandsEnabled() || ledger.disabled || !enrolled(c)) {
                // Revocation must never turn a previously claimed id into another write.
                const existing = ledger.peek(key, hash, command.kind)
                if (existing.type === 'match') return reply(c, engine, key, recover(store, key, existing.entry), false)
                if (existing.type === 'conflict' || (command.kind === 'send' && reference && ledger.dispatch.sendReserved(key, reference))) return c.json({ code: 'command_conflict', error: 'Command id already bound to a different request' }, 409)
                markWithdrawal(c)
                return c.json({ code: 'commands_unavailable', error: 'Commands disabled' }, 409)
            }
            claim = ledger.claim(key, command.kind, hash, Date.now(), reference)
            if (claim.type === 'missing') return c.json({ code: 'session_not_found', error: 'Session not found' }, 404)
            if (claim.type === 'conflict') return c.json({ code: 'command_conflict', error: 'Command id already bound to a different request' }, 409)
            if (claim.type === 'existing') return reply(c, engine, key, recover(store, key, claim.entry, true), false)
            // Replays may be fetched after deactivation; new writes keep legacy guards.
            if (!session.active && (command.kind === 'send' || command.kind === 'steer' || command.kind === 'model')) {
                if (!ledger.release(key, claim.owner)) return c.json(unknown, 503)
                return c.json({ code: 'session_inactive', error: 'Session is inactive' }, 409)
            }
        } catch {
            // No durable claim and dispatch reference, no side effect.
            return c.json(unknown, 503)
        }
        try {
            // The callback runs synchronously on the inserting connection, before any socket emit.
            // Do not carry it in the wire payload. A thrown callback rolls back the new message.
            let accepted = false
            const outcome = await execute(engine, session, key.sessionId, command, () => {
                if (!ledger.finish(key, claim.owner, { kind: 'send', state: 'completed', status: 200, body: { ok: true } })) {
                    throw new Error('Lost send reservation')
                }
                accepted = true
            })
            if (accepted) {
                const committed = ledger.get(key)
                if (committed?.state !== 'completed') return c.json(unknown, 503)
                return reply(c, engine, key, committed, false)
            }
            if (outcome.retryable) {
                if (!ledger.release(key, claim.owner)) return c.json(unknown, 503)
                return c.json(outcome.body, outcome.status)
            }
            const entry: LedgerEntry = outcome.uncertain
                ? { kind: command.kind, state: 'unknown', status: 503, body: null }
                : { kind: command.kind, state: outcome.status === 200 ? 'completed' : 'failed',
                    status: outcome.status, body: compact(outcome.body) }
            if (!ledger.finish(key, claim.owner, entry)) {
                // For example a third-party error exceeding the size limit. Do not leave a
                // returned unknown response appearing pending if the owner is still valid.
                ledger.finish(key, claim.owner, { kind: command.kind, state: 'unknown', status: 503, body: null })
                return c.json(unknown, 503)
            }
            if (entry.state === 'unknown') return c.json(unknown, 503)
            // The first response can return the exact original invoked row even if it is subsequently pruned.
            return reply(c, engine, key, { ...entry, body: outcome.body }, false)
        } catch {
            // An RPC may have taken effect before its transport failed. Preserve the
            // reservation even if the database cannot currently record the outcome.
            try { ledger.finish(key, claim.owner, { kind: command.kind, state: 'unknown', status: 503, body: null }) } catch { /* pending */ }
            return c.json(unknown, 503)
        }
    })
    return app
}
