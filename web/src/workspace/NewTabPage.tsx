import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'
import { useSessionFileSearch } from '@/hooks/queries/useSessionFileSearch'
import { useAddToast } from '@/lib/toast-context'
import { FileIcon } from '@/components/FileIcon'
import { formatFileSearchError } from '@/lib/files-i18n'
import { openWorkspaceTab } from './store'
import type { FileSearchItem } from '@/types/api'

function SearchIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m21 21-4.35-4.35" />
        </svg>
    )
}

function FilesEntryIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        </svg>
    )
}

function ChangesEntryIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <line x1="6" y1="3" x2="6" y2="15" />
            <circle cx="6" cy="18" r="3" />
            <circle cx="18" cy="6" r="3" />
            <path d="M18 9a9 9 0 0 1-9 9" />
        </svg>
    )
}

function BrowserEntryIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M3 12h18" />
            <path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18z" />
        </svg>
    )
}

function TerminalEntryIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <polyline points="4 17 10 11 4 5" />
            <line x1="12" y1="19" x2="20" y2="19" />
        </svg>
    )
}

const EXPLICIT_URL = /^https?:\/\//i

export function NewTabPage(props: { sessionId: string; workspacePath?: string | null }) {
    const { sessionId } = props
    const { api } = useAppContext()
    const { t } = useTranslation()
    const addToast = useAddToast()
    const [query, setQuery] = useState('')
    const [activeIndex, setActiveIndex] = useState(0)
    const inputRef = useRef<HTMLInputElement>(null)
    const composingRef = useRef(false)
    const pendingEnterRef = useRef(false)
    const refreshedKeysRef = useRef(new Set<string>())

    const trimmed = query.trim()
    const currentKey = `${sessionId}\u0000${trimmed}`

    const search = useSessionFileSearch(api, sessionId, trimmed, {
        enabled: Boolean(api && trimmed.length > 0),
    })

    const ready = trimmed.length > 0 && !search.isLoading
    const results = useMemo<FileSearchItem[]>(
        // Race discard by key: results are only read when the settled query is the current one.
        () => (ready ? search.files : []),
        [ready, search.files],
    )
    const initialized = ready ? currentKey : null

    const openFile = useCallback((path: string) => {
        openWorkspaceTab(sessionId, { kind: 'file', path, mode: 'file' })
    }, [sessionId])

    const showBrowserUnsupported = useCallback(() => {
        addToast({
            title: t('workspace.newTab.browserUnsupported'),
            body: '',
            sessionId,
            url: '',
        })
    }, [addToast, sessionId, t])

    // First no-hit search performs a single refresh before declaring empty.
    useEffect(() => {
        if (!initialized || search.error) return
        if (search.files.length > 0) return
        if (refreshedKeysRef.current.has(initialized)) return
        refreshedKeysRef.current.add(initialized)
        void search.refetch()
    }, [initialized, search])

    useEffect(() => {
        setActiveIndex(0)
    }, [trimmed])

    // Enter pressed while loading waits for the query to settle (non-explicit URLs only).
    useEffect(() => {
        if (!pendingEnterRef.current) return
        if (!initialized) return
        pendingEnterRef.current = false
        if (search.error) return
        const first = results[0]
        if (!first) return
        if (first.fileType === 'folder') {
            openWorkspaceTab(sessionId, { kind: 'files', query: first.fullPath })
        } else {
            openFile(first.fullPath)
        }
    }, [initialized, openFile, results, search.error, sessionId])

    useEffect(() => {
        if (typeof requestAnimationFrame === 'function') {
            const frame = requestAnimationFrame(() => inputRef.current?.focus())
            return () => cancelAnimationFrame(frame)
        }
        inputRef.current?.focus()
        return undefined
    }, [])

    const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLInputElement>) => {
        const native = event.nativeEvent
        if (composingRef.current || native.isComposing || (native as unknown as { keyCode?: number }).keyCode === 229) return
        if (event.key === 'ArrowDown') {
            if (results.length > 0) {
                event.preventDefault()
                setActiveIndex((index) => Math.min(results.length - 1, index + 1))
            }
            return
        }
        if (event.key === 'ArrowUp') {
            if (results.length > 0) {
                event.preventDefault()
                setActiveIndex((index) => Math.max(0, index - 1))
            }
            return
        }
        if (event.key !== 'Enter') return
        event.preventDefault()
        if (!trimmed) return
        if (EXPLICIT_URL.test(trimmed)) {
            showBrowserUnsupported()
            return
        }
        if (!initialized) {
            // Loading (or still waiting on a bare domain): wait for settle instead of opening.
            pendingEnterRef.current = true
            return
        }
        if (search.error) return
        const target = results[activeIndex] ?? results[0]
        if (!target) return
        if (target.fileType === 'folder') {
            openWorkspaceTab(sessionId, { kind: 'files', query: target.fullPath })
        } else {
            openFile(target.fullPath)
        }
    }, [activeIndex, initialized, openFile, results, search.error, sessionId, showBrowserUnsupported, trimmed])

    const entries: Array<{
        id: string
        titleKey: string
        descriptionKey: string
        Icon: (props: { className?: string }) => React.ReactElement
        onSelect: () => void
    }> = [
        {
            id: 'files',
            titleKey: 'workspace.newTab.entry.files.title',
            descriptionKey: 'workspace.newTab.entry.files.description',
            Icon: FilesEntryIcon,
            onSelect: () => openWorkspaceTab(sessionId, { kind: 'files' }),
        },
        {
            id: 'changes',
            titleKey: 'workspace.newTab.entry.changes.title',
            descriptionKey: 'workspace.newTab.entry.changes.description',
            Icon: ChangesEntryIcon,
            onSelect: () => openWorkspaceTab(sessionId, { kind: 'changes' }),
        },
        {
            id: 'browser',
            titleKey: 'workspace.newTab.entry.browser.title',
            descriptionKey: 'workspace.newTab.entry.browser.description',
            Icon: BrowserEntryIcon,
            onSelect: showBrowserUnsupported,
        },
        {
            id: 'terminal',
            titleKey: 'workspace.newTab.entry.terminal.title',
            descriptionKey: 'workspace.newTab.entry.terminal.description',
            Icon: TerminalEntryIcon,
            onSelect: () => openWorkspaceTab(sessionId, { kind: 'terminal' }),
        },
    ]

    const searchError = search.error ? formatFileSearchError(search.error, t) : null

    return (
        <div className="app-scroll-y flex h-full min-h-0 w-full min-w-0 flex-col overflow-y-auto px-7 py-6" data-testid="workspace-new-tab">
            <div className="@container mx-auto w-full max-w-3xl">
                <div className="relative">
                    <SearchIcon className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--app-hint)]" />
                    <input
                        ref={inputRef}
                        data-testid="workspace-new-tab-search"
                        value={query}
                        onChange={(event) => {
                            pendingEnterRef.current = false
                            setQuery(event.target.value)
                        }}
                        onCompositionStart={() => { composingRef.current = true }}
                        onCompositionEnd={() => { composingRef.current = false }}
                        onKeyDown={handleKeyDown}
                        placeholder={t('workspace.newTab.searchFiles')}
                        aria-label={t('workspace.newTab.searchFiles')}
                        className="h-12 w-full rounded-full border border-transparent bg-[var(--app-subtle-bg)] pl-11 pr-4 text-ui-base text-[var(--app-fg)] outline-none placeholder:text-[var(--app-hint)] focus:border-[var(--z-input-border-hover)]"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                    />
                </div>

                {trimmed.length > 0 ? (
                    <div className="mt-4" data-testid="workspace-new-tab-results">
                        {search.isLoading ? (
                            <div className="space-y-2 p-2" role="status" aria-live="polite">
                                {Array.from({ length: 5 }).map((_, index) => (
                                    <div key={index} className="h-8 animate-pulse rounded-md bg-[var(--app-subtle-bg)]" />
                                ))}
                            </div>
                        ) : search.error ? (
                            <div className="p-3 text-ui-sm text-[var(--app-hint)]">{searchError}</div>
                        ) : results.length === 0 ? (
                            <div className="p-3 text-ui-sm text-[var(--app-hint)]">{t('files.search.empty')}</div>
                        ) : (
                            <div className="flex flex-col gap-0.5" role="listbox" aria-label={t('workspace.newTab.searchFiles')}>
                                {results.map((file, index) => {
                                    const isActive = index === activeIndex
                                    return (
                                        <button
                                            key={file.fullPath}
                                            type="button"
                                            role="option"
                                            aria-selected={isActive}
                                            data-testid="workspace-new-tab-result"
                                            onMouseEnter={() => setActiveIndex(index)}
                                            onClick={() => {
                                                if (file.fileType === 'folder') {
                                                    openWorkspaceTab(sessionId, { kind: 'files', query: file.fullPath })
                                                } else {
                                                    openFile(file.fullPath)
                                                }
                                            }}
                                            className={`flex min-h-9 w-full items-center gap-2 rounded-lg px-2 py-1 text-left ${isActive ? 'bg-[var(--z-selected)]' : 'hover:bg-[var(--z-hover)]'}`}
                                        >
                                            {file.fileType === 'file' ? (
                                                <FileIcon fileName={file.fileName} size={18} />
                                            ) : (
                                                <FilesEntryIcon className="h-4 w-4 text-[var(--app-hint)]" />
                                            )}
                                            <span className="min-w-0 flex-1 truncate text-ui-base text-[var(--app-fg)]">{file.fullPath}</span>
                                            <span className="shrink-0 truncate text-ui-xs text-[var(--app-hint)]">{file.fileName}</span>
                                        </button>
                                    )
                                })}
                            </div>
                        )}
                    </div>
                ) : (
                    <>
                        <h2 className="mt-6 text-ui-lg font-semibold text-[var(--app-fg)]">{t('workspace.newTab.open')}</h2>
                        <div className="mt-2 grid grid-cols-1 gap-x-8 gap-y-1 @min-[36rem]:grid-cols-2">
                            {entries.map((entry) => (
                                <button
                                    key={entry.id}
                                    type="button"
                                    data-testid={`workspace-new-tab-entry-${entry.id}`}
                                    onClick={entry.onSelect}
                                    className="group flex w-full items-center gap-3 rounded-xl p-2 text-left transition-colors hover:bg-[var(--z-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                                >
                                    <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[var(--app-subtle-bg)] text-[var(--app-fg)]">
                                        <entry.Icon className="h-5 w-5" />
                                    </span>
                                    <span className="min-w-0 flex-1">
                                        <span className="block text-ui-base font-semibold text-[var(--app-fg)]">{t(entry.titleKey)}</span>
                                        <span className="block truncate text-ui-sm text-[var(--app-hint)]">{t(entry.descriptionKey)}</span>
                                    </span>
                                    <span className="shrink-0 rounded-full bg-[var(--app-secondary-bg)] px-3 py-1 text-ui-sm text-[var(--app-fg)]">
                                        {t('workspace.newTab.open')}
                                    </span>
                                </button>
                            ))}
                        </div>
                    </>
                )}
            </div>
        </div>
    )
}
