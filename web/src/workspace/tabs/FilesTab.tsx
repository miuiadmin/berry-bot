import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'
import { useSessionFileSearch } from '@/hooks/queries/useSessionFileSearch'
import { useGitStatusFiles } from '@/hooks/queries/useGitStatusFiles'
import { useSession } from '@/hooks/queries/useSession'
import { DirectoryTree, type GitTreeMarker } from '@/components/SessionFiles/DirectoryTree'
import { FileActionMenu } from '@/components/FileActionMenu'
import { FileIcon } from '@/components/FileIcon'
import { useFileMenuTrigger } from '@/hooks/useFileMenuTrigger'
import { useAnchoredMenu, type AnchoredMenuPoint } from '@/hooks/useAnchoredMenu'
import { appendFileReferenceToComposerDraft } from '@/lib/file-composer'
import { resolveAbsoluteFilePath } from '@/lib/file-path'
import { formatFileSearchError } from '@/lib/files-i18n'
import { formatFileMetadata } from '@/lib/file-metadata'
import { queryKeys } from '@/lib/query-keys'
import { CloseIcon, CheckIcon } from '@/components/icons'
import {
    DEFAULT_DIRECTORY_SORT,
    sortFileSearchItems,
    type DirectorySort,
    type DirectorySortDirection,
    type DirectorySortField,
} from '@/lib/directory-sort'
import { getWorkspaceStore, openWorkspaceTab } from '../store'
import type { WorkspaceFilesTab } from '../types'
import type { FileSearchItem } from '@/types/api'

const DIRECTORY_SORT_STORAGE_KEY = 'berry-directory-sort'
const SCROLL_KEY_PREFIX = 'berry-dir-scroll-'

function readDirectorySort(): DirectorySort {
    try {
        const value = JSON.parse(localStorage.getItem(DIRECTORY_SORT_STORAGE_KEY) ?? '') as Partial<DirectorySort>
        if (['name', 'modified', 'size'].includes(value.field ?? '') && ['asc', 'desc'].includes(value.direction ?? '')) {
            return value as DirectorySort
        }
    } catch {
        // Use the default when storage is unavailable or invalid.
    }
    return DEFAULT_DIRECTORY_SORT
}

function SearchIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
        </svg>
    )
}

function FolderIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        </svg>
    )
}

function RefreshIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-3-6.7" />
            <polyline points="21 3 21 9 15 9" />
        </svg>
    )
}

function GitFilterIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <circle cx="6" cy="6" r="2.5" />
            <circle cx="6" cy="18" r="2.5" />
            <circle cx="18" cy="8" r="2.5" />
            <path d="M6 8.5v7M18 10.5c0 4-6 3-11 5" />
        </svg>
    )
}

function DirectoryVisibilityIcon(props: { hidden: boolean; className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            {props.hidden ? <line x1="4" y1="20" x2="20" y2="4" /> : null}
        </svg>
    )
}

function SortIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path d="M3 6h13" /><path d="M3 12h9" /><path d="M3 18h5" />
            <path d="m17 15 3 3 3-3" /><path d="M20 18V6" />
        </svg>
    )
}

function MoreIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={props.className} aria-hidden="true">
            <circle cx="5" cy="12" r="1.8" />
            <circle cx="12" cy="12" r="1.8" />
            <circle cx="19" cy="12" r="1.8" />
        </svg>
    )
}

function gitMarkerForStatus(status: string): GitTreeMarker {
    switch (status) {
        case 'added':
            return { letter: 'A', tone: 'added' }
        case 'deleted':
            return { letter: 'D', tone: 'deleted' }
        case 'renamed':
            return { letter: 'R', tone: 'renamed' }
        case 'untracked':
            return { letter: 'U', tone: 'untracked' }
        case 'conflicted':
            return { letter: '!', tone: 'conflicted' }
        default:
            return { letter: 'M', tone: 'modified' }
    }
}

function SearchResultRow(props: {
    file: FileSearchItem
    onOpen: () => void
    onOpenMenu: (point: AnchoredMenuPoint) => void
    showDivider: boolean
}) {
    const { locale } = useTranslation()
    const metadata = formatFileMetadata(props.file.size, props.file.modified, locale)
    const rowHandlers = useFileMenuTrigger({ onOpen: props.onOpen, onOpenMenu: props.onOpenMenu })
    const icon = props.file.fileType === 'file'
        ? <FileIcon fileName={props.file.fileName} size={18} />
        : <FolderIcon className="h-5 w-5 text-[var(--app-hint)]" />
    return (
        <button
            type="button"
            {...rowHandlers}
            data-testid="workspace-files-search-row"
            className={`flex min-h-7 w-full items-center gap-2 px-3 py-1 text-left text-ui-base hover:bg-[var(--app-subtle-bg)] ${props.showDivider ? 'border-b border-[var(--app-divider)]' : ''}`}
        >
            {icon}
            <div className="min-w-0 flex-1">
                <div className="truncate">{props.file.fullPath}</div>
                {metadata ? <div className="truncate text-ui-xs text-[var(--app-hint)]">{metadata}</div> : null}
            </div>
        </button>
    )
}

function SearchSkeleton(props: { label: string }) {
    return (
        <div className="animate-pulse space-y-2 p-3" role="status" aria-live="polite">
            <span className="sr-only">{props.label}</span>
            {Array.from({ length: 6 }).map((_, index) => (
                <div key={index} className="flex items-center gap-3">
                    <div className="h-4 w-4 rounded bg-[var(--app-subtle-bg)]" />
                    <div className="h-3 w-1/2 rounded bg-[var(--app-subtle-bg)]" />
                </div>
            ))}
        </div>
    )
}

export function FilesTab(props: {
    sessionId: string
    workspacePath?: string | null
    tab: WorkspaceFilesTab
    active: boolean
}) {
    const { sessionId, tab } = props
    const { api } = useAppContext()
    const { t, locale } = useTranslation()
    const queryClient = useQueryClient()
    const { session } = useSession(api, sessionId)
    const workspacePath = props.workspacePath ?? session?.metadata?.path ?? null
    const [query, setQuery] = useState(tab.query ?? '')
    const [directorySort, setDirectorySort] = useState<DirectorySort>(readDirectorySort)
    const [showDirectories, setShowDirectories] = useState(true)
    const [changedOnly, setChangedOnly] = useState(false)
    const [sortPopoverOpen, setSortPopoverOpen] = useState(false)
    const [fileMenu, setFileMenu] = useState<{ path: string; point: AnchoredMenuPoint } | null>(null)
    const [moreMenuOpen, setMoreMenuOpen] = useState(false)
    const moreButtonRef = useRef<HTMLButtonElement>(null)
    const [moreAnchor, setMoreAnchor] = useState<AnchoredMenuPoint>({ x: 0, y: 0 })
    const scrollRef = useRef<HTMLDivElement>(null)

    const trimmedQuery = query.trim()
    const searchResults = useSessionFileSearch(api, sessionId, trimmedQuery, {
        enabled: Boolean(api && trimmedQuery),
    })
    const git = useGitStatusFiles(api, sessionId)
    const gitMarkers = useMemo(() => {
        const markers = new Map<string, GitTreeMarker>()
        const status = git.status
        if (!status) return markers
        for (const file of status.unstagedFiles) {
            markers.set(file.fullPath, gitMarkerForStatus(file.status))
        }
        for (const file of status.stagedFiles) {
            if (!markers.has(file.fullPath)) markers.set(file.fullPath, gitMarkerForStatus(file.status))
        }
        return markers
    }, [git.status])
    const sortedResults = useMemo(
        () => sortFileSearchItems(searchResults.files, directorySort, locale),
        [directorySort, locale, searchResults.files],
    )
    const searchErrorMessage = useMemo(
        () => (searchResults.error ? formatFileSearchError(searchResults.error, t) : null),
        [searchResults.error, t],
    )
    const rootLabel = useMemo(() => {
        const base = workspacePath ?? sessionId
        const parts = base.split(/[/\\]/).filter(Boolean)
        return parts.length ? parts[parts.length - 1]! : base
    }, [workspacePath, sessionId])

    const { menuRef: moreMenuRef, menuStyle: moreMenuStyle } = useAnchoredMenu({
        isOpen: moreMenuOpen,
        onClose: () => setMoreMenuOpen(false),
        anchorPoint: moreAnchor,
        align: 'start',
    })

    useEffect(() => {
        try {
            localStorage.setItem(DIRECTORY_SORT_STORAGE_KEY, JSON.stringify(directorySort))
        } catch {
            // Sorting still works when storage is unavailable.
        }
    }, [directorySort])

    useEffect(() => {
        const el = scrollRef.current
        if (!el) return
        const key = `${SCROLL_KEY_PREFIX}${sessionId}:files`
        try {
            const saved = sessionStorage.getItem(key)
            if (saved !== null) el.scrollTop = Number(saved)
        } catch {
            // ignore
        }
        return () => {
            try {
                sessionStorage.setItem(key, String(el.scrollTop))
            } catch {
                // ignore
            }
        }
    }, [sessionId])

    const refresh = useCallback(() => {
        if (trimmedQuery) {
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessionFiles(sessionId, trimmedQuery) })
            return
        }
        void queryClient.invalidateQueries({ queryKey: ['session-directory', sessionId] })
        void queryClient.invalidateQueries({ queryKey: queryKeys.gitStatus(sessionId) })
    }, [queryClient, sessionId, trimmedQuery])

    const openFile = useCallback((path: string) => {
        openWorkspaceTab(sessionId, { kind: 'file', path, mode: 'file' })
    }, [sessionId])

    const openFileMenu = useCallback((path: string, point: AnchoredMenuPoint) => {
        setFileMenu({ path, point })
    }, [])

    const handleAddToComposer = useCallback((path: string) => {
        appendFileReferenceToComposerDraft(sessionId, path)
        getWorkspaceStore(sessionId).setCollapsed(true)
    }, [sessionId])

    const sortFields: Array<{ value: DirectorySortField; label: string }> = [
        { value: 'name', label: t('files.sort.name') },
        { value: 'modified', label: t('files.sort.modified') },
        { value: 'size', label: t('files.sort.size') },
    ]
    const sortDirections: Array<{ value: DirectorySortDirection; label: string }> = directorySort.field === 'name'
        ? [{ value: 'asc', label: t('files.sort.nameAsc') }, { value: 'desc', label: t('files.sort.nameDesc') }]
        : directorySort.field === 'modified'
            ? [{ value: 'asc', label: t('files.sort.oldest') }, { value: 'desc', label: t('files.sort.newest') }]
            : [{ value: 'asc', label: t('files.sort.smallest') }, { value: 'desc', label: t('files.sort.largest') }]
    const menuItemClass = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-base text-[var(--app-fg)] hover:bg-[var(--z-hover)] focus-visible:outline-none focus-visible:bg-[var(--z-hover)]'

    return (
        <div className="flex h-full min-h-0 w-full min-w-0 max-w-full flex-col" data-testid="workspace-files-tab">
            <div className="flex shrink-0 items-center gap-1 border-b border-[var(--app-divider)] px-2 py-1.5">
                <FolderIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)]" />
                <span className="min-w-0 flex-1 truncate text-ui-caption font-medium text-[var(--app-fg)]" title={workspacePath ?? rootLabel}>
                    {rootLabel}
                </span>
                <button
                    type="button"
                    aria-pressed={changedOnly}
                    data-testid="workspace-files-toggle-changed"
                    aria-label={t('workspace.files.changedOnly')}
                    title={t('workspace.files.changedOnly')}
                    disabled={!git.status && !git.isLoading}
                    onClick={() => setChangedOnly((value) => !value)}
                    className={`flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-ui-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                        changedOnly
                            ? 'bg-[var(--z-selected)] text-[var(--z-fg)]'
                            : 'text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                    }`}
                >
                    <GitFilterIcon className="h-4 w-4" />
                    {gitMarkers.size > 0 ? <span className="tabular-nums">{gitMarkers.size}</span> : null}
                </button>
                <button
                    type="button"
                    aria-label={showDirectories ? t('workspace.files.hideDirectories') : t('workspace.files.showDirectories')}
                    aria-pressed={showDirectories}
                    data-testid="workspace-files-toggle-directories"
                    onClick={() => setShowDirectories((value) => !value)}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                >
                    <DirectoryVisibilityIcon hidden={!showDirectories} className="h-4 w-4" />
                </button>
                <button
                    ref={moreButtonRef}
                    type="button"
                    aria-label={t('workspace.files.more')}
                    aria-haspopup="menu"
                    data-testid="workspace-files-more"
                    onClick={() => {
                        const rect = moreButtonRef.current?.getBoundingClientRect()
                        if (rect) setMoreAnchor({ x: rect.left, y: rect.bottom })
                        setMoreMenuOpen((open) => !open)
                    }}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                >
                    <MoreIcon className="h-4 w-4" />
                </button>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--app-divider)] px-2 py-1.5">
                <div className="relative min-w-0 flex-1">
                    <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--app-hint)]" />
                    <input
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder={t('files.page.searchPlaceholder')}
                        aria-label={t('files.page.searchPlaceholder')}
                        data-testid="workspace-files-search"
                        className="h-8 w-full rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] pl-8 pr-8 text-ui-base text-[var(--app-fg)] outline-none placeholder:text-[var(--app-hint)] focus:border-[var(--app-link)]"
                        autoCapitalize="none"
                        autoCorrect="off"
                    />
                    {query ? (
                        <button
                            type="button"
                            onClick={() => setQuery('')}
                            className="absolute inset-y-0 right-1.5 flex items-center rounded p-0.5 text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                            title={t('sessions.search.clear')}
                            aria-label={t('sessions.search.clear')}
                        >
                            <CloseIcon className="h-3.5 w-3.5" />
                        </button>
                    ) : null}
                </div>
                <div className="relative">
                    <button
                        type="button"
                        aria-label={t('files.sort.title')}
                        aria-expanded={sortPopoverOpen}
                        data-testid="workspace-files-sort"
                        onClick={() => setSortPopoverOpen((open) => !open)}
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                    >
                        <SortIcon className="h-4 w-4" />
                    </button>
                    {sortPopoverOpen ? (
                        <div className="absolute right-0 top-full z-30 mt-1 w-44 rounded-lg border border-[var(--z-border)] bg-[var(--z-menu)] p-1 shadow-lg" role="menu">
                            <div className="px-2 pb-1 text-ui-xs font-semibold text-[var(--app-hint)]">{t('files.sort.by')}</div>
                            {sortFields.map((field) => (
                                <button
                                    key={field.value}
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={directorySort.field === field.value}
                                    className={menuItemClass}
                                    onClick={() => setDirectorySort({ field: field.value, direction: directorySort.direction })}
                                >
                                    <span className="flex h-4 w-4 items-center justify-center">{directorySort.field === field.value ? <CheckIcon className="h-3.5 w-3.5" /> : null}</span>
                                    {field.label}
                                </button>
                            ))}
                            <div className="my-1 border-t border-[var(--app-divider)]" />
                            {sortDirections.map((direction) => (
                                <button
                                    key={direction.value}
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={directorySort.direction === direction.value}
                                    className={menuItemClass}
                                    onClick={() => setDirectorySort({ ...directorySort, direction: direction.value })}
                                >
                                    <span className="flex h-4 w-4 items-center justify-center">{directorySort.direction === direction.value ? <CheckIcon className="h-3.5 w-3.5" /> : null}</span>
                                    {direction.label}
                                </button>
                            ))}
                        </div>
                    ) : null}
                </div>
                <button
                    type="button"
                    onClick={refresh}
                    aria-label={t('files.page.refreshFilesystem')}
                    title={t('files.page.refreshFilesystem')}
                    data-testid="workspace-files-refresh"
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                >
                    <RefreshIcon className="h-4 w-4" />
                </button>
            </div>

            <div ref={scrollRef} data-berry-session-files-scroll="true" className="app-scroll-y w-full min-w-0 flex-1 min-h-0 overflow-x-hidden">
                {trimmedQuery ? (
                    searchResults.isLoading ? (
                        <SearchSkeleton label={t('loading.files')} />
                    ) : searchResults.error ? (
                        <div className="p-4 text-ui-sm text-[var(--app-hint)]">{searchErrorMessage}</div>
                    ) : searchResults.files.length === 0 ? (
                        <div className="p-4 text-ui-sm text-[var(--app-hint)]">
                            {t(searchResults.isPathSearch ? 'files.search.emptyPath' : 'files.search.empty')}
                        </div>
                    ) : (
                        <div>
                            {sortedResults.map((file, index) => (
                                <SearchResultRow
                                    key={file.fullPath}
                                    file={file}
                                    onOpen={() => openFile(file.fullPath)}
                                    onOpenMenu={(point) => openFileMenu(file.fullPath, point)}
                                    showDivider={index < sortedResults.length - 1}
                                />
                            ))}
                        </div>
                    )
                ) : showDirectories ? (
                    changedOnly && gitMarkers.size === 0 ? (
                        <div className="p-4 text-ui-sm text-[var(--app-hint)]" data-testid="workspace-files-no-changed">
                            {t('workspace.files.noChangedFiles')}
                        </div>
                    ) : (
                        <DirectoryTree
                            key={sessionId}
                            api={api}
                            sessionId={sessionId}
                            rootLabel={rootLabel}
                            onOpenFile={(path) => openFile(path)}
                            onRequestFileMenu={openFileMenu}
                            sort={directorySort}
                            gitMarkers={gitMarkers}
                            changedOnly={changedOnly}
                        />
                    )
                ) : (
                    <div className="p-4 text-ui-sm text-[var(--app-hint)]">{t('workspace.files.directoriesHidden')}</div>
                )}
            </div>

            {moreMenuOpen ? (
                <div
                    ref={moreMenuRef}
                    role="menu"
                    className="fixed z-50 w-52 rounded-lg border border-[var(--z-border)] bg-[var(--z-menu)] p-1 shadow-lg"
                    style={moreMenuStyle}
                >
                    <button type="button" role="menuitem" className={menuItemClass} onClick={() => { setMoreMenuOpen(false); refresh() }}>
                        {t('workspace.files.refresh')}
                    </button>
                    <button type="button" role="menuitemcheckbox" aria-checked={showDirectories} className={menuItemClass} onClick={() => { setMoreMenuOpen(false); setShowDirectories((value) => !value) }}>
                        <span className="flex h-4 w-4 items-center justify-center">{showDirectories ? <CheckIcon className="h-3.5 w-3.5" /> : null}</span>
                        {showDirectories ? t('workspace.files.hideDirectories') : t('workspace.files.showDirectories')}
                    </button>
                    <button type="button" role="menuitemcheckbox" aria-checked={changedOnly} className={menuItemClass} disabled={!git.status && !git.isLoading} onClick={() => { setMoreMenuOpen(false); setChangedOnly((value) => !value) }}>
                        <span className="flex h-4 w-4 items-center justify-center">{changedOnly ? <CheckIcon className="h-3.5 w-3.5" /> : null}</span>
                        {t('workspace.files.changedOnly')}
                    </button>
                    <div className="my-1 border-t border-[var(--app-divider)]" />
                    <button type="button" role="menuitem" className={menuItemClass} onClick={() => { setMoreMenuOpen(false); setSortPopoverOpen(true) }}>
                        {t('files.sort.title')}
                    </button>
                </div>
            ) : null}

            <FileActionMenu
                isOpen={fileMenu !== null}
                onClose={() => setFileMenu(null)}
                relativePath={fileMenu?.path ?? ''}
                absolutePath={resolveAbsoluteFilePath(workspacePath, fileMenu?.path ?? '')}
                anchorPoint={fileMenu?.point ?? { x: 0, y: 0 }}
                onAddToComposer={() => {
                    if (fileMenu) handleAddToComposer(fileMenu.path)
                }}
            />
        </div>
    )
}
