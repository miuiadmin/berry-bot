import { useCallback, useEffect, useRef, type RefObject } from 'react'
import {
    followSessionTail,
    getSessionLastSeenAt,
    getSessionManualUnreadAt,
    getSessionReadState,
    markRenderedSessionSeen,
    markSessionSeen,
    pendingUnreadId,
    useSessionLastSeenVersion,
} from '@/lib/sessionLastSeen'
import { useDocumentVisibility } from './useDocumentVisibility'

/** Dwelling on an open session this long counts as having read it even if the
 * exact-tail acknowledgement above has not settled yet (slow history sync,
 * fractional mobile scroll offsets). Purely a floor for the fast path. */
const SEEN_DWELL_MS = 1_000

function tailIsVisible(viewport: HTMLElement, messages: HTMLElement): boolean {
    if (document.visibilityState !== 'visible' || viewport.clientHeight <= 0) return false
    if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 2) return true
    // The transcript can be fully visible before the trailing layout padding is.
    const tail = messages.getBoundingClientRect()
    const view = viewport.getBoundingClientRect()
    return tail.height > 0 && tail.bottom > view.top && tail.bottom <= view.bottom
}

/** Called by the rendered transcript, never by list selection or SSE metadata.
 *
 * Versions come from the read-state store (the one owner of observed and
 * acknowledged read state), not from the session summary the page renders:
 * a summary can lag behind a write the page itself just made, and a version
 * that is one step behind turns the next acknowledgement into a conflict.
 */
export function useSelectedSessionSeen(
    sessionId: string | null,
    renderedRevision: number | undefined,
    viewportRef: RefObject<HTMLElement | null>,
    messagesRef: RefObject<HTMLElement | null>
): () => void {
    const visible = useDocumentVisibility()
    const enabled = visible && renderedRevision !== undefined
    /** Bumped by the read-state store on every observed, queued or acknowledged change. */
    const storeVersion = useSessionLastSeenVersion()
    const latest = useRef<{ renderedRevision: number | undefined }>({ renderedRevision })
    const schedule = useRef<() => void>(undefined)
    useEffect(() => {
        const previous = latest.current
        latest.current = { renderedRevision }
        const changed = previous.renderedRevision !== renderedRevision
        // A read-state update alone is not a new viewing action — unless this
        // rendered revision is still unacknowledged here (its read was rejected
        // or rolled back). The store's new authoritative version then lets the
        // same screen ask once more. A manual unread choice is never auto-cleared.
        const retry = !changed
            && sessionId !== null && renderedRevision !== undefined
            && getSessionManualUnreadAt(sessionId) === null
            && getSessionLastSeenAt(sessionId) < renderedRevision
        if (changed || retry) schedule.current?.()
    }, [renderedRevision, storeVersion, sessionId])

    useEffect(() => {
        const viewport = viewportRef.current
        const messages = messagesRef.current
        if (!enabled || !sessionId || !viewport || !messages) return
        let stopFollowing: (() => void) | undefined
        type Receipt = { revision: number; version: number; localUnread: string | undefined }
        // The last (rendered revision, authoritative read-state version) asked
        // for. A rejected read rolls back and brings a new version: the same
        // screen can then be acknowledged once more, without asking per layout
        // event.
        let asked: { revision: number; version: number } | undefined
        let ready: Receipt | undefined
        const frames = new Set<number>()
        const nextFrame = (callback: () => void) => {
            const frame = requestAnimationFrame(() => { frames.delete(frame); callback() })
            frames.add(frame)
        }
        const update = () => {
            if (!tailIsVisible(viewport, messages)) {
                stopFollowing?.()
                stopFollowing = undefined
                return
            }
            stopFollowing ??= followSessionTail(sessionId)
            const revision = latest.current.renderedRevision
            if (revision === undefined) return
            if (ready) {
                const receipt = ready
                ready = undefined
                markRenderedSessionSeen(sessionId, receipt.revision, receipt.version, receipt.localUnread)
            }
            // Already acknowledged here (the local watermark reaches this
            // revision): nothing left to tell the hub for this screen.
            if (getSessionLastSeenAt(sessionId) >= revision) return
            const version = getSessionReadState(sessionId).version
            if (asked && asked.revision === revision && asked.version === version) return
            asked = { revision, version }
            const receipt = { revision, version, localUnread: pendingUnreadId(sessionId) }
            // Each rendered revision matures after its own two frames. Layout
            // events never restart that wait or serialize successive revisions.
            nextFrame(() => nextFrame(() => {
                if (!ready || receipt.revision > ready.revision) ready = receipt
                update()
            }))
        }
        schedule.current = update
        const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
        resize?.observe(viewport)
        resize?.observe(messages)
        const mutations = new MutationObserver(update)
        mutations.observe(messages, { subtree: true, childList: true, characterData: true })
        viewport.addEventListener('scroll', update, { passive: true })
        update()
        return () => {
            schedule.current = undefined
            for (const frame of frames) cancelAnimationFrame(frame)
            resize?.disconnect()
            mutations.disconnect()
            viewport.removeEventListener('scroll', update)
            stopFollowing?.()
        }
    }, [enabled, sessionId, viewportRef, messagesRef])
    // Dwell fallback: staying on an open session means the user read it, even
    // when the at-tail acknowledgement never settles (cold history fetch over
    // a slow link, a fractional scroll offset never reaching the 2px epsilon).
    // Reading the latest rendered revision clears the content-unread bolding
    // the list shows; a manual unread mark is a deliberate flag and survives.
    // Re-arms when the screen or the store (a rollback) changes and this
    // revision is still unread here — never for what is already acknowledged.
    useEffect(() => {
        if (!enabled || !sessionId) return
        if (getSessionManualUnreadAt(sessionId) !== null) return
        const pending = latest.current.renderedRevision
        if (pending === undefined || getSessionLastSeenAt(sessionId) >= pending) return
        const timer = window.setTimeout(() => {
            const revision = latest.current.renderedRevision
            if (revision === undefined) return
            if (getSessionManualUnreadAt(sessionId) !== null) return
            if (getSessionLastSeenAt(sessionId) >= revision) return
            markSessionSeen(sessionId, revision)
        }, SEEN_DWELL_MS)
        return () => window.clearTimeout(timer)
    }, [enabled, sessionId, renderedRevision, storeVersion])
    // Called immediately after an instant pin, even if the browser coalesces
    // its scroll event with the next streaming layout change.
    return useCallback(() => schedule.current?.(), [])
}
