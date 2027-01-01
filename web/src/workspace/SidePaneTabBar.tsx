import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from '@/lib/use-translation'
import { CloseIcon, PlusIcon } from '@/components/icons'
import {
    useSessionWorkspaceStore,
    workspaceTabTitle,
} from './store'
import type { WorkspaceTab } from './types'
import { TabOverviewPopover } from './TabOverviewPopover'

const TOOLTIP_SHOW_DELAY_MS = 1_500

function TabKindIcon(props: { kind: WorkspaceTab['kind']; className?: string }) {
    const cls = props.className ?? 'h-4 w-4'
    switch (props.kind) {
        case 'new-tab':
            return (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={cls} aria-hidden="true">
                    <path d="M12 5v14M5 12h14" />
                </svg>
            )
        case 'files':
            return (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={cls} aria-hidden="true">
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                </svg>
            )
        case 'changes':
            return (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={cls} aria-hidden="true">
                    <line x1="6" y1="3" x2="6" y2="15" />
                    <circle cx="6" cy="18" r="3" />
                    <circle cx="18" cy="6" r="3" />
                    <path d="M18 9a9 9 0 0 1-9 9" />
                </svg>
            )
        case 'file':
            return (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={cls} aria-hidden="true">
                    <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
                    <path d="M14 2v6h6" />
                </svg>
            )
        case 'terminal':
            return (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={cls} aria-hidden="true">
                    <polyline points="4 17 10 11 4 5" />
                    <line x1="12" y1="19" x2="20" y2="19" />
                </svg>
            )
    }
}

function ChevronsDownIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path d="m7 6 5 5 5-5" />
            <path d="m7 13 5 5 5-5" />
        </svg>
    )
}

function PanelCollapseIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d="M15 4v16" />
            <path d="m10 10 2 2-2 2" />
        </svg>
    )
}

type ContextMenuState = { tabId: string; x: number; y: number } | null
type TooltipState = { text: string; x: number; y: number } | null

export function SidePaneTabBar(props: {
    sessionId: string
    onCollapse?: () => void
}) {
    const { t } = useTranslation()
    const store = useSessionWorkspaceStore(props.sessionId)
    const { tabs, activeTabId } = store
    const [overviewOpen, setOverviewOpen] = useState(false)
    const [contextMenu, setContextMenu] = useState<ContextMenuState>(null)
    const [tooltip, setTooltip] = useState<TooltipState>(null)
    const [draggingId, setDraggingId] = useState<string | null>(null)
    const listRef = useRef<HTMLDivElement>(null)
    const tabRefs = useRef(new Map<string, HTMLDivElement>())
    const dragStateRef = useRef<{ id: string; pointerId: number; startX: number; dragging: boolean } | null>(null)
    const suppressClickRef = useRef<string | null>(null)
    const tooltipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const overviewButtonRef = useRef<HTMLButtonElement>(null)
    const overviewWrapRef = useRef<HTMLDivElement>(null)

    const clearTooltip = useCallback(() => {
        if (tooltipTimerRef.current !== null) {
            clearTimeout(tooltipTimerRef.current)
            tooltipTimerRef.current = null
        }
        setTooltip(null)
    }, [])

    useEffect(() => clearTooltip, [clearTooltip])

    // Keep the active pill in view when tabs change or activate.
    useLayoutEffect(() => {
        if (!activeTabId) return
        const el = tabRefs.current.get(activeTabId)
        if (!el) return
        if (typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }
    }, [activeTabId, tabs.length])

    // Context menu dismissal.
    useEffect(() => {
        if (!contextMenu) return
        const handlePointerDown = (event: PointerEvent) => {
            const target = event.target as HTMLElement | null
            if (target?.closest('[data-workspace-tab-context-menu]')) return
            setContextMenu(null)
        }
        const handleKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setContextMenu(null)
        }
        document.addEventListener('pointerdown', handlePointerDown)
        document.addEventListener('keydown', handleKey)
        return () => {
            document.removeEventListener('pointerdown', handlePointerDown)
            document.removeEventListener('keydown', handleKey)
        }
    }, [contextMenu])

    // Close overview when clicking outside the popover/trigger.
    useEffect(() => {
        if (!overviewOpen) return
        const handlePointerDown = (event: PointerEvent) => {
            const target = event.target as Node | null
            if (overviewWrapRef.current?.contains(target as Node)) return
            if (overviewButtonRef.current?.contains(target as Node)) return
            setOverviewOpen(false)
        }
        document.addEventListener('pointerdown', handlePointerDown)
        return () => document.removeEventListener('pointerdown', handlePointerDown)
    }, [overviewOpen])

    const activateFromKeyboard = useCallback((fromId: string, direction: 1 | -1) => {
        const index = tabs.findIndex((tab) => tab.id === fromId)
        if (index === -1) return
        const next = tabs[(index + direction + tabs.length) % tabs.length]
        if (!next) return
        store.activateTab(next.id)
        const el = tabRefs.current.get(next.id)
        el?.focus()
    }, [store, tabs])

    const handleTabKeyDown = useCallback((event: React.KeyboardEvent, tab: WorkspaceTab) => {
        if (event.key === 'ArrowRight') {
            event.preventDefault()
            activateFromKeyboard(tab.id, 1)
        } else if (event.key === 'ArrowLeft') {
            event.preventDefault()
            activateFromKeyboard(tab.id, -1)
        } else if (event.key === 'Home') {
            event.preventDefault()
            const first = tabs[0]
            if (first) {
                store.activateTab(first.id)
                tabRefs.current.get(first.id)?.focus()
            }
        } else if (event.key === 'End') {
            event.preventDefault()
            const last = tabs[tabs.length - 1]
            if (last) {
                store.activateTab(last.id)
                tabRefs.current.get(last.id)?.focus()
            }
        } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            store.activateTab(tab.id)
        } else if (event.key === 'Delete') {
            event.preventDefault()
            store.closeTab(tab.id)
        }
    }, [activateFromKeyboard, store, tabs])

    const handlePointerDown = useCallback((event: React.PointerEvent, tab: WorkspaceTab) => {
        if (event.button !== 0) return
        dragStateRef.current = {
            id: tab.id,
            pointerId: event.pointerId,
            startX: typeof event.clientX === 'number' ? event.clientX : 0,
            dragging: false,
        }
        try {
            event.currentTarget.setPointerCapture(event.pointerId)
        } catch {
            // Pointer capture is unavailable in some test environments.
        }
        clearTooltip()
    }, [clearTooltip])

    const handlePointerMove = useCallback((event: React.PointerEvent) => {
        const state = dragStateRef.current
        if (!state) return
        if (state.pointerId !== undefined && event.pointerId !== undefined && state.pointerId !== event.pointerId) return
        const clientX = typeof event.clientX === 'number' ? event.clientX : 0
        if (!state.dragging) {
            if (Math.abs(clientX - state.startX) < 4) return
            state.dragging = true
            setDraggingId(state.id)
        }
        const list = listRef.current
        if (!list) return
        const elements = Array.from(list.querySelectorAll<HTMLElement>('[data-tab-id]'))
        let targetIndex = elements.length - 1
        for (let i = 0; i < elements.length; i += 1) {
            const rect = elements[i]!.getBoundingClientRect()
            if (clientX < rect.left + rect.width / 2) {
                targetIndex = i
                break
            }
        }
        store.reorderTab(state.id, targetIndex)
    }, [store])

    const handlePointerUp = useCallback((event: React.PointerEvent, tab: WorkspaceTab) => {
        const state = dragStateRef.current
        dragStateRef.current = null
        try {
            event.currentTarget.releasePointerCapture(event.pointerId)
        } catch {
            // ignore
        }
        if (state?.dragging) {
            setDraggingId(null)
            suppressClickRef.current = tab.id
            window.setTimeout(() => {
                if (suppressClickRef.current === tab.id) suppressClickRef.current = null
            }, 0)
            return
        }
    }, [])

    const showTooltipFor = (tab: WorkspaceTab, element: HTMLElement) => {
        clearTooltip()
        const text = workspaceTabTitle(tab, t)
        tooltipTimerRef.current = setTimeout(() => {
            tooltipTimerRef.current = null
            const rect = element.getBoundingClientRect()
            setTooltip({ text, x: rect.left + rect.width / 2, y: rect.bottom + 4 })
        }, TOOLTIP_SHOW_DELAY_MS)
    }

    const handleContextMenu = useCallback((event: React.MouseEvent, tabId: string) => {
        event.preventDefault()
        clearTooltip()
        setContextMenu({ tabId, x: event.clientX, y: event.clientY })
    }, [clearTooltip])

    const menuItemClass = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-base text-[var(--app-fg)] hover:bg-[var(--z-hover)] focus-visible:outline-none focus-visible:bg-[var(--z-hover)]'

    return (
        <div
            ref={overviewWrapRef}
            className="relative flex h-12 shrink-0 items-center gap-1 border-b border-[var(--app-border)] px-1.5"
            role="tablist"
            aria-label={t('workspace.tabs.label')}
        >
            <button
                ref={overviewButtonRef}
                type="button"
                aria-label={t('workspace.tabs.overview')}
                aria-haspopup="dialog"
                aria-expanded={overviewOpen}
                data-testid="workspace-tab-overview-button"
                onClick={() => setOverviewOpen((open) => !open)}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--app-hint)] transition-colors hover:bg-[var(--z-hover)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
            >
                <ChevronsDownIcon className="h-4 w-4" />
            </button>

            <div
                ref={listRef}
                className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
                {tabs.map((tab) => {
                    const active = tab.id === activeTabId
                    const title = workspaceTabTitle(tab, t)
                    return (
                        <div
                            key={tab.id}
                            ref={(element) => {
                                if (element) tabRefs.current.set(tab.id, element)
                                else tabRefs.current.delete(tab.id)
                            }}
                            role="tab"
                            aria-selected={active}
                            aria-label={title}
                            tabIndex={active ? 0 : -1}
                            data-tab-id={tab.id}
                            data-testid="workspace-tab"
                            data-active={active ? 'true' : undefined}
                            title={undefined}
                            draggable={false}
                            onClick={(event) => {
                                event.preventDefault()
                                if (suppressClickRef.current === tab.id) {
                                    suppressClickRef.current = null
                                    return
                                }
                                store.activateTab(tab.id)
                            }}
                            onKeyDown={(event) => handleTabKeyDown(event, tab)}
                            onPointerDown={(event) => handlePointerDown(event, tab)}
                            onPointerMove={handlePointerMove}
                            onPointerUp={(event) => handlePointerUp(event, tab)}
                            onPointerCancel={() => {
                                dragStateRef.current = null
                                setDraggingId(null)
                            }}
                            onAuxClick={(event) => {
                                if (event.button === 1) {
                                    event.preventDefault()
                                    store.closeTab(tab.id)
                                }
                            }}
                            onMouseDown={(event) => {
                                if (event.button === 1) event.preventDefault()
                            }}
                            onContextMenu={(event) => handleContextMenu(event, tab.id)}
                            onMouseEnter={(event) => showTooltipFor(tab, event.currentTarget)}
                            onMouseLeave={clearTooltip}
                            className={`group relative flex h-7 min-w-[3.75rem] max-w-[9.75rem] flex-[1_1_9.75rem] shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-lg outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)] ${
                                active
                                    ? 'bg-[var(--z-selected)] pr-6 text-[var(--app-fg)] shadow-[0_1px_2px_-1px_rgb(0_0_0/0.08)]'
                                    : 'pr-2 text-[var(--app-hint)] hover:bg-[var(--z-hover)] group-hover:pr-6 group-focus-within:pr-6'
                            } ${draggingId === tab.id ? 'opacity-60' : ''}`}
                        >
                            <span className="flex h-4 w-4 shrink-0 items-center justify-center pl-1">
                                <TabKindIcon kind={tab.kind} className="h-4 w-4" />
                            </span>
                            <span
                                data-testid="workspace-tab-title"
                                className="min-w-0 flex-1 truncate text-ui-base leading-5"
                                style={{
                                    maskImage: 'linear-gradient(to right, black calc(100% - 1rem), transparent)',
                                    WebkitMaskImage: 'linear-gradient(to right, black calc(100% - 1rem), transparent)',
                                }}
                            >
                                {title}
                            </span>
                            <button
                                type="button"
                                aria-label={t('workspace.tabs.closeTabNamed', { title })}
                                data-testid="workspace-tab-close"
                                className={`absolute right-1 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[var(--app-hint)] transition-opacity hover:bg-[var(--z-hover)] hover:text-[var(--app-fg)] focus-visible:opacity-100 ${
                                    active ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                                }`}
                                onPointerDown={(event) => event.stopPropagation()}
                                onClick={(event) => {
                                    event.stopPropagation()
                                    store.closeTab(tab.id)
                                }}
                            >
                                <CloseIcon className="h-3 w-3" />
                            </button>
                        </div>
                    )
                })}
            </div>

            <div className="flex shrink-0 items-center gap-0.5 pl-1">
                <button
                    type="button"
                    aria-label={t('workspace.tabs.newTab')}
                    data-testid="workspace-new-tab-button"
                    onClick={() => {
                        clearTooltip()
                        store.openNewTab()
                    }}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--app-hint)] transition-colors hover:bg-[var(--z-hover)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                >
                    <PlusIcon className="h-4 w-4" />
                </button>
                <button
                    type="button"
                    aria-label={t('workspace.tabs.collapse')}
                    data-testid="workspace-collapse-button"
                    onClick={() => {
                        clearTooltip()
                        if (props.onCollapse) props.onCollapse()
                        else store.setCollapsed(true)
                    }}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--app-hint)] transition-colors hover:bg-[var(--z-hover)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                >
                    <PanelCollapseIcon className="h-4 w-4" />
                </button>
            </div>

            {tooltip ? (
                <div
                    role="tooltip"
                    className="pointer-events-none fixed z-50 -translate-x-1/2 whitespace-nowrap rounded-md border border-[var(--z-border)] bg-[var(--app-secondary-bg)] px-2 py-1 text-ui-xs text-[var(--app-fg)] shadow-lg"
                    style={{ left: tooltip.x, top: tooltip.y }}
                >
                    {tooltip.text}
                </div>
            ) : null}

            {contextMenu ? (
                <div
                    data-workspace-tab-context-menu="true"
                    role="menu"
                    className="fixed z-50 min-w-44 rounded-lg border border-[var(--z-border)] bg-[var(--z-menu)] p-1 shadow-lg"
                    style={{ left: contextMenu.x, top: contextMenu.y }}
                >
                    <button type="button" role="menuitem" data-testid="workspace-tab-menu-close" className={menuItemClass} onClick={() => {
                        const id = contextMenu.tabId
                        setContextMenu(null)
                        store.closeTab(id)
                    }}>
                        {t('workspace.tabs.closeCurrent')}
                    </button>
                    <button type="button" role="menuitem" data-testid="workspace-tab-menu-close-others" className={menuItemClass} onClick={() => {
                        const id = contextMenu.tabId
                        setContextMenu(null)
                        store.closeOtherTabs(id)
                    }}>
                        {t('workspace.tabs.closeOthers')}
                    </button>
                    <button type="button" role="menuitem" data-testid="workspace-tab-menu-close-all" className={menuItemClass} onClick={() => {
                        setContextMenu(null)
                        store.closeAllTabs()
                    }}>
                        {t('workspace.tabs.closeAll')}
                    </button>
                </div>
            ) : null}

            <TabOverviewPopover
                sessionId={props.sessionId}
                open={overviewOpen}
                onClose={() => setOverviewOpen(false)}
            />
        </div>
    )
}
