import { createContext, useContext, useEffect, useState } from 'react'

/**
 * Viewport width at which the session files/file routes open as a resizable
 * third column next to the chat instead of replacing it. Below this the
 * sessions sidebar + chat + files panel cannot all fit comfortably, so the
 * files routes keep their full-pane behavior.
 */
export const SESSION_FILES_PANEL_QUERY = '(min-width: 1200px)'
/** A phone in desktop-site mode can report a desktop layout viewport; never dock on a phone-sized screen. */
export const SESSION_FILES_PANEL_MIN_SCREEN_WIDTH = 1024
/** Touch-first devices use the full-screen workspace even if their viewport lies about its width. */
export const SESSION_FILES_PANEL_POINTER_QUERY = '(hover: hover) and (pointer: fine)'
/** The workspace container itself must fit the 424px chat plus the 480px default pane. */
export const SESSION_FILES_PANEL_MIN_CONTAINER_WIDTH = 904
/** Android WebViews can report no touch points and a desktop pointer; the UA still names the phone. */
export const SESSION_FILES_PANEL_MOBILE_UA = /Android|iPhone|iPad|iPod|Mobile|Windows Phone|HarmonyOS|OpenHarmony/i

export const SESSION_FILES_PANEL_RESIZE = {
    storageKey: 'berry-files-panel-width',
    minWidth: 320,
    maxWidth: 900,
    defaultWidth: 480,
    side: 'right',
} as const

function screenSupportsDockedPanel(): boolean {
    if (typeof window === 'undefined') return false
    const screenWidth = window.screen?.width
    if (typeof screenWidth !== 'number' || !Number.isFinite(screenWidth) || screenWidth <= 0) return true
    return screenWidth >= SESSION_FILES_PANEL_MIN_SCREEN_WIDTH
}

/** Desktop browsers expose no touch points; phones/tablets do even in desktop-site mode. */
function touchSupportsDockedPanel(): boolean {
    if (typeof navigator === 'undefined') return true
    return (navigator.maxTouchPoints ?? 0) === 0
}

export function isMobileWorkspaceUserAgent(): boolean {
    if (typeof navigator === 'undefined') return false
    return SESSION_FILES_PANEL_MOBILE_UA.test(navigator.userAgent || '')
}

function userAgentSupportsDockedPanel(): boolean {
    return !isMobileWorkspaceUserAgent()
}

function primaryPointerSupportsDockedPanel(): boolean {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    try {
        return window.matchMedia(SESSION_FILES_PANEL_POINTER_QUERY).matches
    } catch {
        return false
    }
}

function viewportSupportsDockedPanel(mql: Pick<MediaQueryList, 'matches'>): boolean {
    return mql.matches
        && screenSupportsDockedPanel()
        && primaryPointerSupportsDockedPanel()
        && touchSupportsDockedPanel()
        && userAgentSupportsDockedPanel()
}

export function useSessionFilesPanelAvailable(): boolean {
    const [matches, setMatches] = useState(() => {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
        return viewportSupportsDockedPanel(window.matchMedia(SESSION_FILES_PANEL_QUERY))
    })

    useEffect(() => {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
            return
        }
        const mql = window.matchMedia(SESSION_FILES_PANEL_QUERY)
        const pointerMql = window.matchMedia(SESSION_FILES_PANEL_POINTER_QUERY)
        const update = () => setMatches(viewportSupportsDockedPanel(mql))
        update()
        mql.addEventListener('change', update)
        pointerMql.addEventListener('change', update)
        return () => {
            mql.removeEventListener('change', update)
            pointerMql.removeEventListener('change', update)
        }
    }, [])

    return matches
}

type SessionFilesPanelState = {
    /** Files panel is open beside the chat (consumed by the chat header toggle). */
    open: boolean
    /** Content is rendered inside the side panel rather than as a full pane. */
    inPanel: boolean
    close: () => void
}

const SessionFilesPanelContext = createContext<SessionFilesPanelState | null>(null)

export const SessionFilesPanelProvider = SessionFilesPanelContext.Provider

export function useSessionFilesPanel(): SessionFilesPanelState | null {
    return useContext(SessionFilesPanelContext)
}
