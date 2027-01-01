import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { useTranslation } from '@/lib/use-translation'
import { useSidebarResize } from '@/hooks/useSidebarResize'
import { SESSION_FILES_PANEL_MIN_CONTAINER_WIDTH, SESSION_FILES_PANEL_RESIZE, useSessionFilesPanelAvailable } from '@/components/SessionFilesPanel'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { LoadingState } from '@/components/LoadingState'
import {
    getWorkspaceStore,
    registerSessionWorkspacePath,
    useSessionWorkspaceStore,
} from './store'
import { applyWorkspaceLocationIntent, parseWorkspaceLocation, projectWorkspaceState, workspaceTabRouteKey } from './routeSync'
import { SidePaneTabBar } from './SidePaneTabBar'
import type { WorkspaceTab } from './types'

const NewTabPage = lazy(() => import('./NewTabPage').then((m) => ({ default: m.NewTabPage })))
const FilesTab = lazy(() => import('./tabs/FilesTab').then((m) => ({ default: m.FilesTab })))
const ChangesTab = lazy(() => import('./tabs/ChangesTab').then((m) => ({ default: m.ChangesTab })))
const FileTab = lazy(() => import('./tabs/FileTab').then((m) => ({ default: m.FileTab })))
const TerminalTab = lazy(() => import('./tabs/TerminalTab').then((m) => ({ default: m.TerminalTab })))

function TabFallback() {
    return (
        <div className="flex flex-1 items-center justify-center p-4" role="status">
            <LoadingState label="Loading…" className="text-sm" />
        </div>
    )
}

function TabBody(props: {
    sessionId: string
    workspacePath?: string | null
    tab: WorkspaceTab
    active: boolean
}) {
    const { sessionId, workspacePath, tab, active } = props
    switch (tab.kind) {
        case 'new-tab':
            return <NewTabPage sessionId={sessionId} workspacePath={workspacePath} />
        case 'files':
            return <FilesTab sessionId={sessionId} workspacePath={workspacePath} tab={tab} active={active} />
        case 'changes':
            return <ChangesTab sessionId={sessionId} workspacePath={workspacePath} tab={tab} active={active} />
        case 'file':
            return <FileTab sessionId={sessionId} workspacePath={workspacePath} tab={tab} active={active} />
        case 'terminal':
            return <TerminalTab sessionId={sessionId} workspacePath={workspacePath} tab={tab} active={active} />
    }
}

function useWorkspaceRouteSync(sessionId: string) {
    const navigate = useNavigate()
    const locationKey = useLocation({ select: (location) => `${location.pathname}${location.searchStr}` })
    // Subscribe: store changes (activating/closing a tab) must re-run the projection.
    const storeState = useSessionWorkspaceStore(sessionId)
    const applyingRouteRef = useRef(false)
    const routeIntentKeyRef = useRef('')

    // 1) External location (deep link, browser back) -> store.
    useEffect(() => {
        const [pathname, searchPart] = splitLocationKey(locationKey)
        const searchStr = searchPart.startsWith('?') ? searchPart : searchPart ? `?${searchPart}` : ''
        const workspaceStore = getWorkspaceStore(sessionId)
        const state = workspaceStore.getState()
        const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId)
        const currentKey = !activeTab || state.collapsed || activeTab.kind === 'new-tab'
            ? 'chat'
            : workspaceTabRouteKey(activeTab)
        const intent = parseWorkspaceLocation(sessionId, pathname, searchStr, { consumeLegacyPreference: true })
        routeIntentKeyRef.current = intent.key
        if (intent.kind === 'apply' && intent.request.kind === 'file' && !intent.request.path) return
        if (intent.key === currentKey) return
        applyingRouteRef.current = true
        try {
            applyWorkspaceLocationIntent(workspaceStore, intent)
        } finally {
            applyingRouteRef.current = false
        }
    }, [locationKey, sessionId])

    // 2) Store -> URL projection (replace so tab switches do not flood history).
    useEffect(() => {
        if (applyingRouteRef.current) return
        void storeState
        const projection = projectWorkspaceState(sessionId, getWorkspaceStore(sessionId).getState())
        if (projection.key === routeIntentKeyRef.current) return
        routeIntentKeyRef.current = projection.key
        void navigate({
            to: projection.to,
            params: projection.params,
            search: projection.search,
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [storeState, locationKey, navigate, sessionId])
}

function splitLocationKey(locationKey: string): [string, string] {
    const queryIndex = locationKey.indexOf('?')
    if (queryIndex === -1) return [locationKey, '']
    return [locationKey.slice(0, queryIndex), locationKey.slice(queryIndex)]
}

/**
 * Sibling of the chat page: renders the docked (>=1200px) or overlay (<1200px)
 * side pane. Chat stays mounted underneath.
 */
export function SidePaneHost(props: {
    sessionId: string
    workspacePath?: string | null
    wide: boolean
}) {
    const { sessionId, workspacePath, wide } = props
    const { t } = useTranslation()
    const store = useSessionWorkspaceStore(sessionId)
    const resize = useSidebarResize(SESSION_FILES_PANEL_RESIZE)

    useWorkspaceRouteSync(sessionId)

    useEffect(() => {
        // Mirror the dragged width into the shared store state.
        getWorkspaceStore(sessionId).setWidth(resize.width)
    }, [resize.width, sessionId])

    // Auto-collapse only on user-triggered window resizes when the conversation
    // column measures narrower than 480px; tabs are kept, never auto-restored.
    useEffect(() => {
        if (typeof window === 'undefined') return
        const handleResize = () => {
            const chat = document.getElementById('session-workspace-chat')
            if (!chat) return
            const width = chat.getBoundingClientRect().width
            const workspaceStore = getWorkspaceStore(sessionId)
            const state = workspaceStore.getState()
            if (width > 0 && width < 480 && !state.collapsed) workspaceStore.setCollapsed(true)
        }
        window.addEventListener('resize', handleResize)
        return () => window.removeEventListener('resize', handleResize)
    }, [sessionId])

    const expanded = !store.collapsed && store.tabs.length > 0
    const content = store.tabs.length > 0 ? (
        <div className="flex h-full min-h-0 w-full min-w-0 max-w-full flex-col overflow-hidden">
            <SidePaneTabBar sessionId={sessionId} />
            <div className="relative min-h-0 flex-1 overflow-hidden">
                {store.tabs.map((tab) => {
                    const isActive = tab.id === store.activeTabId
                    return (
                        <div
                            key={tab.id}
                            hidden={!isActive}
                            data-workspace-tab-body={tab.kind}
                            className="absolute inset-0 flex min-h-0 min-w-0 flex-col"
                        >
                            <Suspense fallback={<TabFallback />}>
                                <TabBody
                                    sessionId={sessionId}
                                    workspacePath={workspacePath}
                                    tab={tab}
                                    active={isActive && expanded}
                                />
                            </Suspense>
                        </div>
                    )
                })}
            </div>
        </div>
    ) : null

    if (wide) {
        return (
            <>
                {!store.collapsed ? (
                    <div
                        className="sidebar-resize-handle shrink-0"
                        data-dragging={resize.isDragging || undefined}
                        {...resize.separatorProps}
                        aria-label={t('session.files.resize')}
                        onPointerDown={resize.onPointerDown}
                        onKeyDown={resize.onKeyDown}
                    />
                ) : null}
                <aside
                    data-session-files-panel="true"
                    data-workspace-pane="docked"
                    data-collapsed={store.collapsed || undefined}
                    aria-hidden={store.collapsed || undefined}
                    inert={store.collapsed}
                    className={`flex min-w-0 shrink-0 flex-col overflow-hidden border-l border-[var(--app-border)] bg-[var(--app-bg)] ${
                        resize.isDragging ? '' : 'transition-[width] duration-200 ease-out'
                    }`}
                    style={{
                        // clamp() returns 0px (never the negative/auto fallback) when the
                        // available row cannot hold the 424px chat and this pane.
                        width: store.collapsed ? 0 : `clamp(0px, calc(100% - 424px), ${resize.width}px)`,
                        borderLeftWidth: store.collapsed ? 0 : 1,
                    }}
                >
                    {content}
                </aside>
            </>
        )
    }

    if (store.tabs.length === 0) return null
    // Below the docked breakpoint the workspace is its own full-screen page.
    // A drawer floating over the chat made a phone-width session unusable:
    // the chat leaked out beside it and both columns clipped their content.
    // Portal it to <body> so an offset or transformed app-shell ancestor can
    // never become its containing block.
    const overlay = (
        <div
            data-testid="workspace-narrow-overlay"
            data-workspace-pane="overlay"
            data-workspace-portal="true"
            data-collapsed={store.collapsed || undefined}
            aria-hidden={store.collapsed || undefined}
            inert={store.collapsed}
            className={`fixed inset-0 z-[100] overflow-hidden bg-[var(--app-bg)] ${store.collapsed ? 'pointer-events-none' : ''}`}
            style={{ position: 'fixed', inset: 0, width: '100vw', height: '100dvh', zIndex: 100 }}
        >
            <div
                data-testid="workspace-narrow-panel"
                className={`flex h-full w-full min-h-0 min-w-0 flex-col bg-[var(--app-bg)] transition-transform duration-200 ease-out ${
                    store.collapsed ? 'translate-x-full' : 'translate-x-0'
                }`}
            >
                {content}
            </div>
        </div>
    )
    return typeof document !== 'undefined' ? createPortal(overlay, document.body) : overlay
}

/**
 * Session detail shell: chat page in a flex row with the side pane sibling.
 * SessionPage never unmounts across /files, /file and /terminal.
 */
export function SessionWorkspaceLayout(props: {
    sessionId: string
    workspacePath?: string | null
    children: ReactNode
}) {
    const { sessionId, workspacePath, children } = props
    const store = useSessionWorkspaceStore(sessionId)
    const dockableViewport = useSessionFilesPanelAvailable()
    const rootRef = useRef<HTMLDivElement>(null)
    const [containerWidth, setContainerWidth] = useState<number | null>(null)

    // Media queries can describe a desktop viewport while the actual session
    // container is phone-sized (desktop-site / embedded browsers). Trust the
    // measured container: docking only when it can hold chat + pane.
    useLayoutEffect(() => {
        const el = rootRef.current
        if (!el) return
        const measure = () => setContainerWidth(el.getBoundingClientRect().width)
        measure()
        if (typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(measure)
        observer.observe(el)
        return () => observer.disconnect()
    }, [])

    const wide = dockableViewport
        && (containerWidth === null || containerWidth >= SESSION_FILES_PANEL_MIN_CONTAINER_WIDTH)

    useEffect(() => {
        registerSessionWorkspacePath(sessionId, workspacePath)
    }, [sessionId, workspacePath])

    const overlayOpen = !wide && !store.collapsed && store.tabs.length > 0

    return (
        <div
            ref={rootRef}
            data-testid="session-workspace-layout"
            className="relative flex h-full min-h-0 min-w-0 w-full max-w-full overflow-x-hidden"
        >
            <div
                id="session-workspace-chat"
                className="flex min-h-0 min-w-0 w-full max-w-full flex-1 flex-col overflow-x-hidden"
                inert={overlayOpen}
            >
                {children}
            </div>
            <SidePaneHost sessionId={sessionId} workspacePath={workspacePath} wide={wide} />
        </div>
    )
}
