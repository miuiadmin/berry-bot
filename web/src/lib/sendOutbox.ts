import type { SendMessageInput } from '@/hooks/mutations/sendMessageHelpers'
import { relieveStoragePressure } from './storagePressure'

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
 * Persisted to `localStorage`, each account under its own key: a page binds whose account it
 * speaks for (`bindSendOutboxScope`, from the api's `getOperationScope()`), and another
 * account's page finds none of this one's sends — the old account's pending items are never
 * handed to a new account (constitution C4). What an earlier, unscoped version of this page
 * kept is left exactly where it is: its owner cannot be proven, so no page of a named account
 * takes it over — an unproven record is kept, never sent (constitution rule 2). A page bound to
 * an api that cannot name its account (`getOperationScope()` null) keeps its own key too, apart
 * from the named accounts' and from the unowned record alike.
 *
 * The facts a crash must not lose are written to storage the moment they happen, not on a
 * timer: a send the composer let go of (`rememberSend`), its request leaving the page
 * (`markSendAttempted`), and its failure (`markSendFailed`). A crashed page fires no
 * `pagehide` and no `visibilitychange`, and a debounced write was a window in which the
 * message — or the mark that keeps a page after a reload from posting a request that may have
 * reached the hub — was nowhere at all. The rest (an entry going, a retry taking its place in
 * the line) still debounces at OUTBOX_PERSIST_DEBOUNCE_MS, flushed by the timer or by
 * `pagehide` / `visibilitychange:hidden`: losing one of those to a crash leaves an older
 * recoverable state — an entry the next page asks the hub about — never a wrong delivery.
 *
 * Large inline image `previewUrl`s are stripped before serialization, and cross-tab updates
 * arrive via the `storage` event, of this account's key only. At most SEND_OUTBOX_CAPACITY
 * are kept. One more is not carried by dropping the oldest — that may be a message the user
 * has no other copy of: a send is refused before it leaves the composer instead (see
 * useSendMessage), which keeps it. A store that will not take the write is first asked to give
 * room (lib/storagePressure: what an earlier build left there and nothing reads any more is
 * dropped — on 2026-12-30 a stale client filled a phone's store with whole sessions, and sends
 * were refused for as long as that lay there); a store that still will not says so — the write
 * returns false — and the sender keeps the message home rather than sending what no crash or
 * reload could recover.
 */
const STORAGE_KEY = 'berry:send-outbox:v1'
/** How many sends one page keeps here at most. */
export const SEND_OUTBOX_CAPACITY = 50
/** Write debounce interval (flushed immediately on `pagehide` / `visibilitychange:hidden`). */
export const OUTBOX_PERSIST_DEBOUNCE_MS = 500
/** Maximum inline `previewUrl` length kept when serializing to `localStorage`. */
export const MAX_PERSISTED_PREVIEW_URL_CHARS = 32 * 1024
/**
 * What a send is refused with when storage would not take it: the message is kept — in the
 * composer it came from, or as its failed row — and its request does not leave the page
 * (useSendMessage). Shown to the user as the send's reason, in the sender's own words.
 */
export const SEND_OUTBOX_STORAGE_REFUSED = 'This device could not save the outgoing message; it was kept, not sent'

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
/** The storage key `cache` belongs to: the account the page last read or wrote for. */
let cacheKey: string | null = null
/** Counts the writes, for what is derived from the entries (see `sendOrderRank`): an entry can change in place. */
let version = 0
let pendingTimer: ReturnType<typeof setTimeout> | null = null
let dirty = false
let isPageHiding = false
let lifecycleListenersInstalled = false
/** Whose account this page's outbox holds, once a page has said so (see `bindSendOutboxScope`). */
let scopeSource: { getOperationScope: () => string | null } | null = null

/**
 * Says whose account this page's outbox is: the api the page speaks for, whose
 * `getOperationScope()` names the hub, namespace and user of its writes. Bound by the page that
 * owns the session's sends (useSendMessage) as it renders, before anything of the session reads
 * or writes the outbox; unbinding is the page that has not said. Another account's page reads
 * and writes its own key, and finds none of this one's sends.
 */
export function bindSendOutboxScope(source: { getOperationScope: () => string | null } | null): void {
    scopeSource = source
}

/** The key one named account's outbox is kept under. */
function keyForScope(scope: string): string {
    return `${STORAGE_KEY}#${encodeURIComponent(scope)}`
}

/**
 * The key of a page bound to an api that could not name its account (`getOperationScope()` null):
 * apart from every named account's key — a named account's scope is JSON, whose encoding never
 * contains a raw `:` — and from the unowned record, which such a page reads no more than a named
 * account's page does. Nothing of the unowned record is this page's to send either.
 */
const UNNAMED_SCOPE_KEY = `${STORAGE_KEY}#:unnamed`

/**
 * The key of the account the page speaks for now, whether or not any page has said whose it is.
 * A page that has not said (no binding) reads the unowned record — the store of the pages before
 * accounts — and writes nothing of its own: every send goes through a page that has said.
 */
function currentStorageKey(): string {
    if (scopeSource === null) return STORAGE_KEY
    let scope: unknown = null
    try {
        scope = scopeSource.getOperationScope()
    } catch {
        scope = null
    }
    return typeof scope === 'string' ? keyForScope(scope) : UNNAMED_SCOPE_KEY
}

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

function persistEntriesToStorage(entries: readonly OutboxedSend[], key: string): boolean {
    const store = localStore()
    if (!store) return false
    const strippedLarge = sanitizeEntriesForPersistence(entries, MAX_PERSISTED_PREVIEW_URL_CHARS)
    try {
        store.setItem(key, JSON.stringify(strippedLarge))
        return true
    } catch {
        // Full or blocked: what fills the store may be dead (an earlier build's caches — see
        // lib/storagePressure). It is asked to give room, and the same write is tried once more
        // before anything of the send itself is given up.
        try {
            relieveStoragePressure()
        } catch {
            // Nothing gave room.
        }
    }
    try {
        store.setItem(key, JSON.stringify(strippedLarge))
        return true
    } catch {
        // Quota exceeded: strip all inline previewUrl payloads and retry once.
    }
    try {
        const strippedAll = sanitizeEntriesForPersistence(entries, 0)
        store.setItem(key, JSON.stringify(strippedAll))
        return true
    } catch {
        // Full or blocked storage: the entry works for this page only, never throw.
        return false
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
        // Another account's key is not this page's to take an update from: the tabs of this
        // browser may be signed into more than one, and each keeps its own outbox.
        const key = currentStorageKey()
        if (event.key !== null && event.key !== key) return
        if (event.storageArea && event.storageArea !== localStore()) return
        cache = parseEntriesRaw(event.newValue ?? localStore()?.getItem(key) ?? null)
        cacheKey = key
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
    const key = currentStorageKey()
    if (cache && cacheKey === key) return cache

    if (cache && dirty && cacheKey !== null) {
        // The page now speaks for another account: what this one still holds is written where it
        // belongs before the outbox is read for the new one.
        persistEntriesToStorage(cache, cacheKey)
        dirty = false
    }

    let entries: OutboxedSend[] = []
    try {
        entries = parseEntriesRaw(localStore()?.getItem(key) ?? null)
    } catch {
        entries = []
    }

    // What an earlier version kept in sessionStorage, whose owner no key can prove either: moved
    // to the unowned store — kept beyond its tab, and never sent — never into this account's
    // outbox, which would make the entries this account's to replay (constitution rule 2). A
    // page reading the unowned store itself, as the pages before accounts did, sees them move in.
    try {
        const legacyStore = legacySessionStore()
        const legacyRaw = legacyStore?.getItem(STORAGE_KEY) ?? null
        if (legacyRaw !== null) {
            const legacyEntries = parseEntriesRaw(legacyRaw)
            const into: OutboxedSend[] = key === STORAGE_KEY
                ? entries
                : parseEntriesRaw(localStore()?.getItem(STORAGE_KEY) ?? null)
            const seen = new Set(into.map((entry) => `${entry.input.sessionId}\u0000${entry.input.localId}`))
            let movedAny = false
            for (const entry of legacyEntries) {
                const id = `${entry.input.sessionId}\u0000${entry.input.localId}`
                if (seen.has(id)) continue
                seen.add(id)
                into.push(entry)
                movedAny = true
            }
            // The record goes only when it has landed somewhere: a write that fails leaves it to
            // be moved again, not lost.
            let landed = true
            if (movedAny) {
                landed = persistEntriesToStorage(into, STORAGE_KEY)
            }
            if (landed && localStore() !== null) legacyStore?.removeItem(STORAGE_KEY)
        }
    } catch {
        // Ignore legacy migration errors
    }

    cache = entries
    cacheKey = key
    version += 1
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
 * Immediately flushes any pending debounced outbox write to `localStorage`, under the key of the
 * account the outbox was last read or written for. Called automatically on `pagehide` and
 * `visibilitychange:hidden`. Returns whether the write landed; there being nothing pending
 * counts as landed.
 */
export function flushSendOutbox(): boolean {
    if (pendingTimer !== null) {
        clearTimeout(pendingTimer)
        pendingTimer = null
    }
    if (!dirty || !cache || cacheKey === null) return true
    dirty = false
    return persistEntriesToStorage(cache, cacheKey)
}

/**
 * Takes the outbox as these entries. An immediate write — one whose loss to a crash would lose a
 * message or invite a wrong delivery — returns whether it landed in storage; a debounced one
 * returns true, its flush the timer's or the page's going away. Either way the entries are this
 * page's from here on, under the key of the account they were loaded for.
 */
function write(entries: OutboxedSend[], immediate = false): boolean {
    ensureLifecycleListeners()
    if (cacheKey === null) {
        cacheKey = currentStorageKey()
    }
    cache = entries
    version += 1
    if (!immediate && !shouldFlushImmediately()) {
        dirty = true
        if (pendingTimer !== null) {
            clearTimeout(pendingTimer)
        }
        pendingTimer = setTimeout(() => {
            pendingTimer = null
            flushSendOutbox()
        }, OUTBOX_PERSIST_DEBOUNCE_MS)
        notifyListeners()
        return true
    }
    if (pendingTimer !== null) {
        clearTimeout(pendingTimer)
        pendingTimer = null
    }
    dirty = false
    const key = cacheKey
    const persisted = persistEntriesToStorage(entries, key)
    notifyListeners()
    return persisted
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
 *
 * Written to storage at once — a send is the one thing a crash must not lose, and no `pagehide`
 * fires on a crash — and whether that landed is the answer: false says storage would not take
 * the message, and the sender keeps it home rather than sending what no crash or reload could
 * recover (useSendMessage's refusal).
 */
export function rememberSend(input: SendMessageInput, kept?: { keptFrom: string }): boolean {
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
    return write(entries, true)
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

/**
 * The send's request is leaving this page: a page that comes after a reload will not know what it came to.
 * Written to storage before the request goes out — a crash between the two leaves the mark, and no
 * page replays a request that may have reached the hub without asking the hub first. Returns whether
 * that landed; a send this outbox is not carrying is nothing to mark, and goes on as carried.
 */
export function markSendAttempted(sessionId: string, localId: string): boolean {
    const entries = load()
    const entry = entries.find((item) => item.input.sessionId === sessionId && item.input.localId === localId)
    if (!entry) return true
    entry.attemptedAt = Date.now()
    return write(entries, true)
}

/**
 * Its request failed and the row stayed in the thread: it must come back as that failed row — after a
 * crash as after a reload, and never as one on its way again, which a page would re-post. Returns
 * whether that landed; a send this outbox is not carrying is nothing to mark.
 */
export function markSendFailed(sessionId: string, localId: string, reason: string): boolean {
    const entries = load()
    const entry = entries.find((item) => item.input.sessionId === sessionId && item.input.localId === localId)
    if (!entry) return true
    entry.failed = reason
    return write(entries, true)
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
    cacheKey = null
    version += 1
}

/** Test seam: nothing is waiting, no account is bound, and no key holds an outbox. */
export function resetSendOutbox(): void {
    try {
        legacySessionStore()?.removeItem(STORAGE_KEY)
    } catch {
        // Ignore storage errors
    }
    const store = localStore()
    if (store) {
        for (let at = store.length - 1; at >= 0; at -= 1) {
            const key = store.key(at)
            if (key === STORAGE_KEY || (key !== null && key.startsWith(`${STORAGE_KEY}#`))) {
                try {
                    store.removeItem(key)
                } catch {
                    // Ignore storage errors
                }
            }
        }
    }
    scopeSource = null
    cache = null
    cacheKey = null
    write([], true)
}
