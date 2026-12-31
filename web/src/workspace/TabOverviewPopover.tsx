import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from '@/lib/use-translation'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useMinuteTick } from '@/hooks/useMinuteTick'
import { CloseIcon } from '@/components/icons'
import {
    useSessionWorkspaceStore,
    workspaceTabTitle,
    workspaceTabTypeHint,
} from './store'
import type { WorkspaceClosedTab, WorkspaceTab } from './types'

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

type OverviewRow = {
    group: 'open' | 'closed'
    id: string
    tab: WorkspaceTab | WorkspaceClosedTab
    title: string
    hint: string
    time: number
    score: number
}

function scoreWords(terms: string[], title: string, hint: string, typeHint: string): number | null {
    let total = 0
    const titleLower = title.toLowerCase()
    const titleWords = titleLower.split(/\s+/).filter(Boolean)
    const hintLower = hint.toLowerCase()
    const typeLower = typeHint.toLowerCase()
    for (const word of terms) {
        if (titleLower.startsWith(word)) total += 120
        else if (titleWords.some((part) => part.startsWith(word))) total += 90
        else if (titleLower.includes(word)) total += 70
        else if (hintLower.includes(word)) total += 40
        else if (typeLower.includes(word)) total += 20
        else return null
    }
    return total
}

export function TabOverviewPopover(props: {
    sessionId: string
    open: boolean
    onClose: () => void
}) {
    const { t } = useTranslation()
    const store = useSessionWorkspaceStore(props.sessionId)
    const { open, onClose } = props
    const [query, setQuery] = useState('')
    const [activeIndex, setActiveIndex] = useState(0)
    const rootRef = useRef<HTMLDivElement>(null)
    const inputRef = useRef<HTMLInputElement>(null)
    const tick = useMinuteTick(open)

    useEffect(() => {
        if (!open) {
            setQuery('')
            return
        }
        setActiveIndex(0)
        const frame = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame(() => inputRef.current?.focus())
            : undefined
        return () => {
            if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
        }
    }, [open])

    // Outside pointer-down closes and clears the query.
    useEffect(() => {
        if (!open) return
        const handlePointerDown = (event: PointerEvent) => {
            if (rootRef.current?.contains(event.target as Node)) return
            setQuery('')
            onClose()
        }
        document.addEventListener('pointerdown', handlePointerDown)
        return () => document.removeEventListener('pointerdown', handlePointerDown)
    }, [open, onClose])

    const { openRows, closedRows } = useMemo(() => {
        void tick
        const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
        const toRow = (
            group: 'open' | 'closed',
            tab: WorkspaceTab | WorkspaceClosedTab,
            time: number,
        ): OverviewRow => {
            const title = workspaceTabTitle(tab, t)
            const hint = tab.kind === 'file'
                ? tab.path
                : tab.kind === 'files'
                    ? (tab.query ?? '')
                    : tab.kind === 'changes'
                        ? (tab.source ?? '')
                        : ''
            const typeHint = workspaceTabTypeHint(tab, t)
            const score = terms.length === 0 ? 0 : scoreWords(terms, title, hint, typeHint)
            return { group, id: tab.id, tab, title, hint, time, score: score ?? -1 }
        }
        const scoreRow = (row: OverviewRow) => row.score >= 0
        let openRowsLocal = store.tabs.map((tab) => toRow('open', tab, tab.openedAt)).filter(scoreRow)
        let closedRowsLocal = store.recentClosed.map((tab) => toRow('closed', tab, tab.closedAt)).filter(scoreRow)
        if (terms.length > 0) {
            const byScore = (a: OverviewRow, b: OverviewRow) => b.score - a.score || b.time - a.time
            openRowsLocal = [...openRowsLocal].sort(byScore)
            closedRowsLocal = [...closedRowsLocal].sort(byScore)
        }
        return { openRows: openRowsLocal, closedRows: closedRowsLocal }
    }, [store.tabs, store.recentClosed, query, t, tick])

    const rows = useMemo(() => [...openRows, ...closedRows], [openRows, closedRows])

    useEffect(() => {
        setActiveIndex(0)
    }, [query])

    useEffect(() => {
        if (activeIndex >= rows.length) {
            setActiveIndex(rows.length > 0 ? rows.length - 1 : 0)
        }
    }, [rows.length, activeIndex])

    const choose = useCallback((row: OverviewRow) => {
        if (row.group === 'open') {
            store.activateTab(row.id)
        } else {
            store.reopenClosed(row.id)
        }
        setQuery('')
        onClose()
    }, [onClose, store])

    const handleKeyDown = useCallback((event: React.KeyboardEvent) => {
        const native = event.nativeEvent
        if (native.isComposing || (native as unknown as { keyCode?: number }).keyCode === 229) return
        if (event.key === 'Escape') {
            event.preventDefault()
            setQuery('')
            onClose()
            return
        }
        if (event.key === 'ArrowDown') {
            event.preventDefault()
            if (rows.length === 0) return
            setActiveIndex((index) => (index + 1) % rows.length)
            return
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault()
            if (rows.length === 0) return
            setActiveIndex((index) => (index - 1 + rows.length) % rows.length)
            return
        }
        if (event.key === 'Enter') {
            event.preventDefault()
            const row = rows[activeIndex]
            if (row) choose(row)
        }
    }, [activeIndex, choose, onClose, rows])

    if (!open) return null

    let runningIndex = -1
    const renderRow = (row: OverviewRow) => {
        runningIndex += 1
        const index = runningIndex
        const isActive = index === activeIndex
        const relativeTime = formatRelativeTime(row.time, t) ?? ''
        return (
            <div
                key={`${row.group}-${row.id}`}
                data-testid="workspace-overview-row"
                data-group={row.group}
                data-active-row={isActive || undefined}
                className={`group flex min-h-8 items-center gap-2 rounded-md px-2 text-left ${isActive ? 'bg-[var(--z-selected)]' : 'hover:bg-[var(--z-hover)]'}`}
            >
                <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-2 py-1 text-left"
                    onClick={() => choose(row)}
                    onMouseEnter={() => setActiveIndex(index)}
                >
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center text-[var(--app-hint)]">
                        <TabKindIcon kind={row.tab.kind} className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-ui-base text-[var(--app-fg)]">{row.title}</span>
                    <span className="shrink-0 text-ui-xs tabular-nums text-[var(--app-hint)]">{relativeTime}</span>
                </button>
                {row.group === 'open' ? (
                    <button
                        type="button"
                        aria-label={t('workspace.tabs.closeTab')}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--app-hint)] opacity-0 hover:bg-[var(--z-hover)] hover:text-[var(--app-fg)] focus-visible:opacity-100 group-hover:opacity-100"
                        onClick={(event) => {
                            event.stopPropagation()
                            store.closeTab(row.id)
                        }}
                    >
                        <CloseIcon className="h-3.5 w-3.5" />
                    </button>
                ) : null}
            </div>
        )
    }

    const hasQuery = query.trim().length > 0
    const noResults = hasQuery && openRows.length === 0 && closedRows.length === 0

    return (
        <div
            ref={rootRef}
            role="dialog"
            aria-label={t('workspace.tabs.overview')}
            data-testid="workspace-tab-overview"
            className="absolute left-1 top-full z-40 mt-1 w-72 rounded-xl border border-[var(--z-border)] bg-[var(--z-popover)] p-0 text-[var(--app-fg)] shadow-lg"
            onKeyDown={handleKeyDown}
        >
            <div className="border-b border-[var(--z-border)] p-2">
                <div className="relative">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--app-hint)]" aria-hidden="true">
                        <circle cx="11" cy="11" r="7" />
                        <path d="m21 21-4.35-4.35" />
                    </svg>
                    <input
                        ref={inputRef}
                        data-testid="workspace-overview-search"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder={t('workspace.tabs.searchPlaceholder')}
                        className="h-8 w-full rounded-md border border-[var(--z-input-border)] bg-[var(--z-input)] pl-8 pr-2 text-ui-base text-[var(--app-fg)] outline-none placeholder:text-[var(--app-hint)] focus:border-[var(--z-input-border-hover)]"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                    />
                </div>
            </div>
            <div className="app-scroll-y max-h-[min(60vh,26rem)] overflow-y-auto p-1" role="listbox" aria-label={t('workspace.tabs.overview')}>
                <div role="presentation" className="px-2 py-1 text-ui-xs font-semibold uppercase tracking-wide text-[var(--app-hint)]">
                    {t('workspace.tabs.open')}
                </div>
                {openRows.map(renderRow)}
                {noResults ? (
                    <div data-testid="workspace-overview-no-results" className="px-2 py-2 text-ui-sm text-[var(--app-hint)]">
                        {t('workspace.tabs.noResults')}
                    </div>
                ) : null}
                {closedRows.length > 0 ? (
                    <div role="presentation" className="px-2 py-1 text-ui-xs font-semibold uppercase tracking-wide text-[var(--app-hint)]">
                        {t('workspace.tabs.recentlyClosed')}
                    </div>
                ) : null}
                {closedRows.map(renderRow)}
            </div>
        </div>
    )
}
