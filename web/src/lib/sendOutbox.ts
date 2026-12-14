import type { SendMessageInput } from '@/hooks/mutations/useSendMessage'

/**
 * Sends that left the composer and are not the hub's yet.
 *
 * A message is accepted the moment it is sent: its row goes up and the composer is free for the
 * next one. Until the hub has answered its request, this device is the only one holding it, and a
 * second message typed behind a slow first one has not even left. A reload — or a phone discarding
 * the PWA process — used to lose such a message: its text was in neither the composer nor the hub,
 * and the row the page restored was dropped as one the hub did not know.
 *
 * So a send is written here when it leaves the composer, and stays until its fate is this device's
 * no longer:
 *
 *  - the hub answered: the entry goes, the message is the hub's;
 *  - the request failed and the row stayed in the thread as a failed bubble: the entry stays,
 *    marked with the reason, and the bubble is brought back by a reload or PWA restart;
 *  - the text went back into the composer, the user cancelled the send, or dropped the failed
 *    row: the entry goes.
 *
 * Persisted to `localStorage` (with one-time migration from legacy `sessionStorage`, large inline
 * image `previewUrl`s stripped before serialization, 500ms write debouncing with immediate flush
 * on `pagehide` / `visibilitychange:hidden`, and cross-tab sync via the `storage` event). At most
 * SEND_OUTBOX_CAPACITY are kept. One more is not carried by dropping the oldest — that may be a
 * message the user has no other copy of: a send is refused before it leaves the composer instead
 * (see useSendMessage), which keeps it.
 */
const STORAGE_KEY = 'berry:send-outbox:v1'
/** How many sends one page keeps here at most. */
export const SEND_OUTBOX_CAPACITY = 50
/** Write debounce interval (flushed immediately on `pagehide` / `visibilitychange:hidden`). */
export const OUTBOX_PERSIST_DEBOUNCE_MS = 500
/** Maximum inline `previewUrl` length kept when serializing to `localStorage`. */
export const MAX_PERSISTED_PREVIEW_URL_CHARS = 32 * 1024

export type OutboxedSend = {
    input: SendMessageInput
    /** Why the request failed, once it did; null while the send is on its way. */
    failed: string | null
    /**
     * When its request left this page, once it did: what became of that request is then not this
     * page's to know, and a page that comes after a reload asks the hub before sending it again.
     */
    attemptedAt?: number
    /**
     * This is a copy kept for an edit of a send stopped on the wire, made under a new id since the hub
     * was told of a cancel for the old one. The old id: the message whose text this carries. Should that
     * message turn out to have gone out after all, the copy goes (useSendMessage's dropKeptCopiesOf).
     */
    keptFrom?: string
}

let cache: OutboxedSend[] | null = null
/** Counts the writes, for what is derived from the entries (see `sendOrderRank`): an entry can change in place. */
let version = 0
let pendingTimer: ReturnType<typeof setTimeout> | null = null
let dirty = false
let isPageHiding = false
let lifecycleListenersInstalled = false

function localStore(): Storage | null {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage
    } catch {
        return null
    }
}

function legacySessionStore(): Storage | null {
    try {
        return typeof sessionStorage === 'undefined' ? null : sessionStorage
    } catch {
        return null
    }
}

function parseEntriesRaw(raw: string | null): OutboxedSend[] {
    if (!raw) return []
    let stored: unknown = null
    try {
        stored = JSON.parse(raw)
    } catch {
        stored = null
    }
    if (!Array.isArray(stored)) return []
    return stored.filter((entry): entry is OutboxedSend => Boolean(
        entry && typeof entry === 'object'
        && typeof (entry as OutboxedSend).input?.localId === 'string'
        && typeof (entry as OutboxedSend).input?.sessionId === 'string'
        && typeof (entry as OutboxedSend).input?.text === 'string'
        && ((entry as OutboxedSend).failed === null || typeof (entry as OutboxedSend).failed === 'string')
    ))
}

function sanitizeEntriesForPersistence(
    entries: readonly OutboxedSend[],
    maxPreviewChars: number
): OutboxedSend[] {
    return entries.map((entry) => {
        const attachments = entry.input.attachments
        if (!Array.isArray(attachments) || attachments.length === 0) {
            return entry
        }
        let changed = false
        const sanitizedAttachments = attachments.map((att) => {
            if (typeof att.previewUrl === 'string' && att.previewUrl.length > maxPreviewChars) {
                changed = true
                const { previewUrl: _dropped, ...rest } = att
                return rest
            }
            return att
        })
        if (!changed) return entry
        return {
            ...entry,
            input: {
                ...entry.input,
                attachments: sanitizedAttachments
            }
        }
    })
}

function persistEntriesToStorage(entries: readonly OutboxedSend[]): void {
    const store = localStore()
    if (!store) return
    const strippedLarge = sanitizeEntriesForPersistence(entries, MAX_PERSISTED_PREVIEW_URL_CHARS)
    try {
        store.setItem(STORAGE_KEY, JSON.stringify(strippedLarge))
        return
    } catch {
        // Quota exceeded: strip all inline previewUrl payloads and retry once.
    }
    try {
        const strippedAll = sanitizeEntriesForPersistence(entries, 0)
        store.setItem(STORAGE_KEY, JSON.stringify(strippedAll))
    } catch {
        // Full or blocked storage: the entry works for this page only, never throw.
    }
}

const listeners = new Set<() => void>()

function notifyListeners(): void {
    for (const listener of [...listeners]) {
        try {
            listener()
        } catch {
            // Isolate listener errors
        }
    }
}

const OUTBOX_LIFECYCLE_TEARDOWN_SYMBOL = Symbol.for('__sendOutboxLifecycleTeardown')

function ensureLifecycleListeners(): void {
    if (lifecycleListenersInstalled || typeof window === 'undefined') return
    lifecycleListenersInstalled = true

    const g = globalThis as Record<symbol, (() => void) | undefined>
    g[OUTBOX_LIFECYCLE_TEARDOWN_SYMBOL]?.()

    const handlePageHide = () => {
        isPageHiding = true
        flushSendOutbox()
    }
    const handlePageShow = () => {
        isPageHiding = false
    }
    const handleVisibilityChange = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            flushSendOutbox()
        }
    }
    const handleStorage = (event: StorageEvent) => {
        if (event.key !== null && event.key !== STORAGE_KEY) return
        if (event.storageArea && event.storageArea !== localStore()) return
        cache = parseEntriesRaw(event.newValue ?? localStore()?.getItem(STORAGE_KEY) ?? null)
        version += 1
        notifyListeners()
    }

    window.addEventListener('pagehide', handlePageHide)
    window.addEventListener('pageshow', handlePageShow)
    window.addEventListener('storage', handleStorage)
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityChange)
    }

    g[OUTBOX_LIFECYCLE_TEARDOWN_SYMBOL] = () => {
        if (pendingTimer !== null) {
            clearTimeout(pendingTimer)
            pendingTimer = null
        }
        dirty = false
        window.removeEventListener('pagehide', handlePageHide)
        window.removeEventListener('pageshow', handlePageShow)
        window.removeEventListener('storage', handleStorage)
        if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', handleVisibilityChange)
        }
        lifecycleListenersInstalled = false
    }
}

function load(): OutboxedSend[] {
    ensureLifecycleListeners()
    if (cache) return cache

    let entries: OutboxedSend[] = []
    try {
        entries = parseEntriesRaw(localStore()?.getItem(STORAGE_KEY) ?? null)
    } catch {
        entries = []
    }

    // One-time backward-compatible migration of legacy sessionStorage outbox entries.
    try {
        const legacyStore = legacySessionStore()
        const legacyRaw = legacyStore?.getItem(STORAGE_KEY) ?? null
        if (legacyRaw !== null) {
            const legacyEntries = parseEntriesRaw(legacyRaw)
            const seen = new Set(entries.map((entry) => `${entry.input.sessionId}\u0000${entry.input.localId}`))
            let migratedAny = false
            for (const entry of legacyEntries) {
                const key = `${entry.input.sessionId}\u0000${entry.input.localId}`
                if (!seen.has(key)) {
                    seen.add(key)
                    entries.push(entry)
                    migratedAny = true
                }
            }
            if (migratedAny) {
                persistEntriesToStorage(entries)
            }
            legacyStore?.removeItem(STORAGE_KEY)
        }
    } catch {
        // Ignore legacy migration errors
    }

    cache = entries
    return cache
}

function shouldFlushImmediately(): boolean {
    if (isPageHiding) return true
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return true
    }
    return false
}

/**
 * Immediately flushes any pending debounced outbox write to `localStorage`.
 * Called automatically on `pagehide` and `visibilitychange:hidden`.
 */
export function flushSendOutbox(): void {
    if (pendingTimer !== null) {
        clearTimeout(pendingTimer)
        pendingTimer = null
    }
    if (!dirty || !cache) return
    dirty = false
    persistEntriesToStorage(cache)
}

function write(entries: OutboxedSend[], immediate = false): void {
    ensureLifecycleListeners()
    cache = entries
    version += 1
    dirty = true
    if (immediate || shouldFlushImmediately()) {
        flushSendOutbox()
    } else {
        if (pendingTimer !== null) {
            clearTimeout(pendingTimer)
        }
        pendingTimer = setTimeout(() => {
            pendingTimer = null
            flushSendOutbox()
        }, OUTBOX_PERSIST_DEBOUNCE_MS)
    }
    notifyListeners()
}

/** Told whenever an entry is added or goes: whether the page is full may have changed. */
export function subscribeSendOutbox(listener: () => void): () => void {
    ensureLifecycleListeners()
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

/**
 * A send left the composer: it is the hub's once its request is answered, and this page's until then.
 * Nothing is dropped to make room for it; a full outbox refuses the send before this (see
 * `outboxIsFull`), so that no message is lost by being the oldest.
 */
export function rememberSend(input: SendMessageInput, kept?: { keptFrom: string }): void {
    const entries = load()
    const before = entries.find((entry) => entry.input.sessionId === input.sessionId && entry.input.localId === input.localId)
    // Sent again — a retry, or a send found in the outbox — the request of its earlier attempt may have
    // reached the hub. That is still so while it waits for the wire here: a page that comes meanwhile
    // asks the hub about it before sending it again (see `attemptedAt`).
    const attemptedAt = before?.attemptedAt
    const again: OutboxedSend = {
        input, failed: null,
        ...(attemptedAt === undefined ? {} : { attemptedAt }),
        ...(kept?.keptFrom ?? before?.keptFrom ? { keptFrom: kept?.keptFrom ?? before?.keptFrom } : {}),
    }
    if (before) {
        // Where it was. It is the same send, sent again: what was typed after it is still after it, and a
        // page that comes while it is on its way again finds the two in the order they were sent in.
        entries[entries.indexOf(before)] = again
    } else {
        entries.push(again)
    }
    write(entries)
}

/**
 * A failed send said again by the user's own hand — its row's retry — takes its place at the end of
 * the line, behind every send of this session waiting here: the pipeline posts it there, behind what
 * was typed since (useSendMessage's `retryMessage`), so its entry goes there first, and a page that
 * comes after a reload finds it there, in that order. What the entry carries stays with it.
 *
 * A send a page finds in the outbox and says again is not this: `rememberSend` keeps it where it was,
 * and the pipeline posts it ahead of anything typed since.
 */
export function putSendBehindTheLine(sessionId: string, localId: string): void {
    const entries = load()
    const index = entries.findIndex((entry) => entry.input.sessionId === sessionId && entry.input.localId === localId)
    if (index === -1 || index === entries.length - 1) return
    const [entry] = entries.splice(index, 1)
    entries.push(entry)
    write(entries)
}

/** The copies kept for an edit of the message sent under this local id. */
export function keptCopiesOf(sessionId: string, localId: string): OutboxedSend[] {
    return load().filter((entry) => entry.input.sessionId === sessionId && entry.keptFrom === localId).map((entry) => ({ ...entry, input: { ...entry.input } }))
}

/** Whether this page carries as many sends as it keeps: another is refused, not an older one dropped. */
export function outboxIsFull(): boolean {
    return load().length >= SEND_OUTBOX_CAPACITY
}

/** The send's request is leaving this page: a page that comes after a reload will not know what it came to. */
export function markSendAttempted(sessionId: string, localId: string): void {
    const entry = load().find((item) => item.input.sessionId === sessionId && item.input.localId === localId)
    if (!entry) return
    entry.attemptedAt = Date.now()
    write(load())
}

/** Its request failed and the row stayed in the thread: it must come back as that failed row. */
export function markSendFailed(sessionId: string, localId: string, reason: string): void {
    const entries = load()
    const entry = entries.find((item) => item.input.sessionId === sessionId && item.input.localId === localId)
    if (!entry) return
    entry.failed = reason
    write(entries)
}

/** Its fate is no longer this page's to carry: the hub has it, the composer has it, or it is dropped. */
export function forgetSend(sessionId: string, localId: string): void {
    const entries = load()
    const kept = entries.filter((entry) => !(entry.input.sessionId === sessionId && entry.input.localId === localId))
    if (kept.length === entries.length) return
    write(kept)
}

/** What this session still has here, oldest first. */
export function listSends(sessionId: string): OutboxedSend[] {
    return load().filter((entry) => entry.input.sessionId === sessionId).map((entry) => ({ ...entry, input: { ...entry.input } }))
}

/** What became of the sends of one session, as the outbox holds them: on their way (and where in the line), or failed. */
export type SendLine = {
    /** Each send on its way, by local id, and its place in the line to go out: the order they were posted in. */
    rank: ReadonlyMap<string, number>
    /** Each send whose request failed and that has not been said again since. */
    failed: ReadonlySet<string>
}

let lineCache: { version: number; sessionId: string; line: SendLine } | null = null

function sendLine(sessionId: string): SendLine {
    const entries = load()
    if (lineCache?.version === version && lineCache.sessionId === sessionId) return lineCache.line
    const rank = new Map<string, number>()
    const failed = new Set<string>()
    for (const entry of entries) {
        if (entry.input.sessionId !== sessionId) continue
        if (entry.failed !== null) failed.add(entry.input.localId)
        else rank.set(entry.input.localId, rank.size)
    }
    const line = { rank, failed }
    lineCache = { version, sessionId, line }
    return line
}

/**
 * Where each send this session still has on its way sits in the line to go out: its place in the
 * outbox, which is the order the pipeline posts them in, and posts them again in after a reload.
 * A retry typed here was put behind the line first (`putSendBehindTheLine`), so that is where it
 * is: it goes out behind what was typed since, whatever time it was first sent at. The thread
 * orders this device's waiting messages by it, so that what it shows as next is what goes out next.
 *
 * An entry leaves the outbox when the hub answers its request, a moment before the hub's echo of
 * the row reaches the page with its sequence number; and it stays, saying it failed, when the
 * request failed (see `failedSends`). So a row still without a sequence number is in one of three
 * states as far as the outbox knows: answered and not echoed yet (no entry), on its way (an entry,
 * and a place here), or failed and not said again since (`failedSends`). The thread puts them in
 * that order.
 */
export function sendOrderRank(sessionId: string): ReadonlyMap<string, number> {
    return sendLine(sessionId).rank
}

/** The sends of this session whose request failed and that have not been said again since: not on their way. */
export function failedSends(sessionId: string): ReadonlySet<string> {
    return sendLine(sessionId).failed
}

/** Test seam: the page is reloaded (flushing pending debounced writes as `pagehide` does), so the next read comes back from storage. */
export function reloadSendOutboxForTests(): void {
    flushSendOutbox()
    cache = null
    version += 1
}

/** Test seam: nothing is waiting. */
export function resetSendOutbox(): void {
    try {
        legacySessionStore()?.removeItem(STORAGE_KEY)
    } catch {
        // Ignore storage errors
    }
    write([], true)
}
