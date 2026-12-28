import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { followSessionTail, getSessionLastSeenAt, getSessionManualUnreadAt, markRenderedSessionSeen, markSessionSeen, pendingUnreadId } from '@/lib/sessionLastSeen'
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

/** Called by the rendered transcript, never by list selection or SSE metadata. */
export function useSelectedSessionSeen(
    sessionId: string | null,
    renderedRevision: number | undefined,
    stateVersion: number | undefined,
    viewportRef: RefObject<HTMLElement | null>,
    messagesRef: RefObject<HTMLElement | null>
): () => void {
    const visible = useDocumentVisibility()
    const enabled = visible && renderedRevision !== undefined
    const latest = useRef({ renderedRevision, stateVersion })
    const schedule = useRef<() => void>(undefined)
    useEffect(() => {
        const previous = latest.current
        latest.current = { renderedRevision, stateVersion }
        // A read-state update alone is not a new viewing action — unless this
        // rendered revision is still unacknowledged here (its read was rejected
        // and rolled back): then the new authoritative version is what lets the
        // acknowledgement be asked again for the same screen.
        const retry = previous.stateVersion !== stateVersion
            && sessionId !== null && renderedRevision !== undefined
            && getSessionManualUnreadAt(sessionId) === null
            && getSessionLastSeenAt(sessionId) < renderedRevision
        if (previous.renderedRevision !== renderedRevision || retry) schedule.current?.()
    }, [renderedRevision, stateVersion, sessionId])

    useEffect(() => {
        const viewport = viewportRef.current
        const messages = messagesRef.current
        if (!enabled || !sessionId || !viewport || !messages) return
        let stopFollowing: (() => void) | undefined
        type Receipt = { revision: number; version: number | undefined; localUnread: string | undefined }
        // The last (rendered revision, observed read-state version) asked for.
        // A rejected read rolls back and brings a new version: the same screen
        // can then be acknowledged once more, without asking per layout event.
        let asked: { revision: number; version: number | undefined } | undefined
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
            const version = latest.current.stateVersion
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
    useEffect(() => {
        if (!enabled || !sessionId) return
        const timer = window.setTimeout(() => {
            const revision = latest.current.renderedRevision
            if (revision === undefined) return
            if (getSessionManualUnreadAt(sessionId) !== null) return
            markSessionSeen(sessionId, revision, latest.current.stateVersion)
        }, SEEN_DWELL_MS)
        return () => window.clearTimeout(timer)
    }, [enabled, sessionId])
    // Called immediately after an instant pin, even if the browser coalesces
    // its scroll event with the next streaming layout change.
    return useCallback(() => schedule.current?.(), [])
}
