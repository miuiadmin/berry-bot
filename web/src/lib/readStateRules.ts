/**
 * Shared read-state semantics for the web shell.
 *
 * The rules live in `berry_protocol::read_state` (and are exposed by the Berry
 * Core wasm as `mergeReadStateJson`, `readStateEffectiveJson`,
 * `rebaseQueuedReadIntentJson`, `readIntentAfterConflictJson`,
 * `ackReadStateJson`). Once the wasm is loaded these functions call it; the
 * TypeScript fallbacks below are pinned to the same
 * `rust/schema/read-state-golden.json` cases the Rust tests run.
 */

import type { SessionReadState, SessionReadStateRequest } from '@berry/protocol'
import { getWasmSemantics } from './semantics'

export type ReadIntentKind = 'read' | 'unread'

/** A queued read-state intent in the shape the shared rules speak. */
export type ReadIntent = {
    type: ReadIntentKind
    readRevision: number
    expectedVersion: number
}

export type ConflictOutcome = { intent: ReadIntent; attempts?: number }

function isNonNegativeInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isState(value: unknown): value is SessionReadState {
    if (!value || typeof value !== 'object') return false
    const record = value as Record<string, unknown>
    return isNonNegativeInt(record.readRevision)
        && typeof record.manualUnread === 'boolean'
        && isNonNegativeInt(record.version)
}

function isIntent(value: unknown): value is ReadIntent {
    if (!value || typeof value !== 'object') return false
    const record = value as Record<string, unknown>
    return (record.type === 'read' || record.type === 'unread')
        && isNonNegativeInt(record.readRevision)
        && isNonNegativeInt(record.expectedVersion)
}

function parseState(text: string | undefined | null): SessionReadState | null {
    if (!text) return null
    try {
        const parsed: unknown = JSON.parse(text)
        return isState(parsed) ? parsed : null
    } catch {
        return null
    }
}

function parseIntent(text: string | undefined | null): ReadIntent | null {
    if (!text) return null
    try {
        const parsed: unknown = JSON.parse(text)
        return isIntent(parsed) ? parsed : null
    } catch {
        return null
    }
}

/** The wire request → shared intent shape. */
export function intentOfRequest(request: SessionReadStateRequest): ReadIntent {
    return request.type === 'read'
        ? { type: 'read', readRevision: request.readRevision, expectedVersion: request.expectedVersion }
        : { type: 'unread', readRevision: 0, expectedVersion: request.expectedVersion }
}

/** The shared intent shape → wire request. */
export function requestOfIntent(intent: ReadIntent): SessionReadStateRequest {
    return intent.type === 'read'
        ? { type: 'read', readRevision: intent.readRevision, expectedVersion: intent.expectedVersion }
        : { type: 'unread', expectedVersion: intent.expectedVersion }
}

/** Full responses and both SSE subscriptions may arrive out of order. */
export function mergeReadState(
    current: SessionReadState | undefined,
    incoming: SessionReadState | undefined
): SessionReadState | undefined {
    if (!incoming) return current
    const wasm = getWasmSemantics()
    if (wasm?.mergeReadStateJson) {
        try {
            const merged = parseState(wasm.mergeReadStateJson(
                current ? JSON.stringify(current) : null,
                JSON.stringify(incoming)
            ))
            if (merged) return merged
        } catch { /* fall back to the TS rules */ }
    }
    if (!current) return incoming
    if (incoming.version > current.version) return incoming
    if (incoming.version < current.version) return current
    return {
        ...current,
        readRevision: Math.max(current.readRevision, incoming.readRevision),
    }
}

/**
 * The state a page shows: the authoritative state with a queued intent
 * applied optimistically. A queued manual flag counts only when it was based
 * on the authoritative version it saw.
 */
export function effectiveReadState(
    server: SessionReadState,
    pending: ReadIntent | null | undefined
): SessionReadState {
    if (!pending) return server
    const wasm = getWasmSemantics()
    if (wasm?.readStateEffectiveJson) {
        try {
            const effective = parseState(wasm.readStateEffectiveJson(
                JSON.stringify(server),
                JSON.stringify(pending)
            ))
            if (effective) return effective
        } catch { /* fall back to the TS rules */ }
    }
    const isRead = pending.type === 'read'
    return {
        readRevision: isRead ? Math.max(server.readRevision, pending.readRevision) : server.readRevision,
        manualUnread: pending.expectedVersion === server.version ? !isRead : server.manualUnread,
        version: server.version,
    }
}

/**
 * A queued intent takes an acknowledged version as its base when it was based
 * on the same version as the in-flight request and the acknowledgement's
 * manual flag is what that write itself asked for (a read gets `false`, an
 * unread gets `true`) — so the response is our own write the queued intent can
 * follow. The version is opaque — it may step by more than one — so the
 * response's value is adopted as-is.
 */
export function rebaseQueuedReadIntent(
    queued: ReadIntent,
    inFlight: ReadIntent,
    response: SessionReadState
): ReadIntent {
    const wasm = getWasmSemantics()
    if (wasm?.rebaseQueuedReadIntentJson) {
        try {
            const rebased = parseIntent(wasm.rebaseQueuedReadIntentJson(
                JSON.stringify(queued),
                JSON.stringify(inFlight),
                JSON.stringify(response)
            ))
            if (rebased) return rebased
        } catch { /* fall back to the TS rules */ }
    }
    const acknowledged = response.manualUnread === (inFlight.type === 'unread')
    if (queued.expectedVersion === inFlight.expectedVersion
        && response.version > inFlight.expectedVersion
        && acknowledged) {
        return { ...queued, expectedVersion: response.version }
    }
    return queued
}

/**
 * What a client does after the hub rejected an intent with a conflict (409)
 * whose body carried the authoritative state.
 *
 * - A newer manual choice refuses the intent (drop).
 * - A monotonic read still owed past the authoritative watermark is asked
 *   again from the authoritative version, at most twice.
 * - An explicit clear (`restore`, the `onUnreadConflict` read) is restored
 *   when the hub shows no manual flag and it advances past what the hub holds.
 */
export function readIntentAfterConflict(
    rejected: ReadIntent,
    authoritative: SessionReadState,
    restore: ReadIntent | null | undefined,
    attempts: number
): ConflictOutcome | null {
    const wasm = getWasmSemantics()
    if (wasm?.readIntentAfterConflictJson) {
        try {
            const raw = wasm.readIntentAfterConflictJson(
                JSON.stringify(rejected),
                JSON.stringify(authoritative),
                restore ? JSON.stringify(restore) : null,
                attempts
            )
            if (raw === null || raw === undefined) return null
            const parsed = JSON.parse(raw) as { intent?: unknown; attempts?: unknown }
            if (isIntent(parsed.intent)) {
                const retryAttempts = typeof parsed.attempts === 'number' && Number.isFinite(parsed.attempts)
                    ? parsed.attempts
                    : undefined
                return retryAttempts === undefined
                    ? { intent: parsed.intent }
                    : { intent: parsed.intent, attempts: retryAttempts }
            }
        } catch { /* fall back to the TS rules */ }
    }
    if (authoritative.manualUnread) return null
    if (rejected.type === 'read'
        && rejected.readRevision > authoritative.readRevision
        && attempts < 2) {
        return {
            intent: {
                type: 'read',
                readRevision: rejected.readRevision,
                expectedVersion: authoritative.version,
            },
            attempts: attempts + 1,
        }
    }
    if (restore && restore.type === 'read' && restore.readRevision > authoritative.readRevision) {
        return { intent: restore }
    }
    return null
}

/**
 * The hub's `read` acknowledgement transition: advances the watermark by
 * maximum, clears `manualUnread` only when the caller named the version it
 * observed, and steps the opaque version by one only when something changed.
 */
export function ackReadState(
    current: SessionReadState,
    readRevision: number,
    expectedVersion: number | null
): { state: SessionReadState; changed: boolean } {
    const wasm = getWasmSemantics()
    if (wasm?.ackReadStateJson) {
        try {
            const raw = wasm.ackReadStateJson(
                JSON.stringify(current),
                readRevision,
                expectedVersion
            )
            const parsed = JSON.parse(raw) as { state?: unknown; changed?: unknown }
            if (isState(parsed.state) && typeof parsed.changed === 'boolean') {
                return { state: parsed.state, changed: parsed.changed }
            }
        } catch { /* fall back to the TS rules */ }
    }
    const nextRead = Math.max(current.readRevision, readRevision)
    const clearsManual = current.manualUnread && expectedVersion === current.version
    const nextManual = current.manualUnread && !clearsManual
    const changed = nextRead !== current.readRevision || nextManual !== current.manualUnread
    return {
        state: {
            readRevision: nextRead,
            manualUnread: nextManual,
            version: changed ? current.version + 1 : current.version,
        },
        changed,
    }
}
