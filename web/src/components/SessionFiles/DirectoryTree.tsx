import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ApiClient } from '@/api/client'
import { FileIcon } from '@/components/FileIcon'
import { useSessionDirectory } from '@/hooks/queries/useSessionDirectory'
import { useFileMenuTrigger } from '@/hooks/useFileMenuTrigger'
import type { AnchoredMenuPoint } from '@/hooks/useAnchoredMenu'
import { formatDirectoryError } from '@/lib/files-i18n'
import { describePermissionDenied, type PermissionDeniedInfo } from '@/lib/permissionGuidance'
import { useTranslation } from '@/lib/use-translation'
import { useToast } from '@/lib/toast-context'
import { downloadBase64File } from '@/lib/file-download'
import { formatFileMetadata } from '@/lib/file-metadata'
import { sortDirectoryEntries, type DirectorySort } from '@/lib/directory-sort'

function ChevronIcon(props: { className?: string; collapsed: boolean }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={`${props.className ?? ''} transition-transform duration-200 ${props.collapsed ? '' : 'rotate-90'}`}
        >
            <polyline points="9 18 15 12 9 6" />
        </svg>
    )
}

function FolderIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        </svg>
    )
}

function DownloadIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className}>
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
    )
}

function DirectorySkeleton(props: { depth: number; rows?: number }) {
    const rows = props.rows ?? 4
    const indent = 12 + props.depth * 14

    return (
        <div className="animate-pulse">
            {Array.from({ length: rows }).map((_, index) => (
                <div
                    key={`dir-skel-${props.depth}-${index}`}
                    className="flex h-7 items-center gap-2 px-3"
                    style={{ paddingLeft: indent }}
                >
                    <div className="h-4 w-4 rounded bg-[var(--app-subtle-bg)]" />
                    <div className="h-3 w-40 rounded bg-[var(--app-subtle-bg)]" />
                </div>
            ))}
        </div>
    )
}

function DirectoryErrorRow(props: { depth: number; message: string }) {
    const indent = 12 + props.depth * 14
    return (
        <div
            className="flex h-7 items-center px-3 text-xs text-[var(--app-hint)] bg-amber-500/10"
            style={{ paddingLeft: indent }}
        >
            {props.message}
        </div>
    )
}

function PermissionDeniedRow(props: { depth: number; permission: PermissionDeniedInfo }) {
    const { t } = useTranslation()
    const guide = describePermissionDenied(props.permission, null, t)
    const indent = 12 + props.depth * 14
    return (
        <div
            data-testid="permission-denied-guide"
            data-guidance-kind={guide.kind}
            className="mx-2 my-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-[var(--app-fg)]"
            style={{ marginLeft: indent }}
        >
            <div className="font-medium">{guide.title}</div>
            <div className="mt-1 text-[var(--app-hint)]">{guide.body}</div>
            {guide.path ? (
                <div className="mt-1 break-all font-mono text-[11px]">{guide.path}</div>
            ) : null}
            {guide.osCode ? (
                <div className="mt-0.5 text-[11px] text-[var(--app-hint)]">{guide.osCode}</div>
            ) : null}
            {guide.requiresElevation ? (
                <div className="mt-1 text-[11px]">{t('permission.elevationHint')}</div>
            ) : null}
            {guide.command ? (
                <div className="mt-1">
                    <div className="text-[11px] text-[var(--app-hint)]">{t('permission.command.label')}</div>
                    <code className="mt-0.5 block break-all rounded bg-[var(--app-subtle-bg)] px-1.5 py-1 font-mono text-[11px]">
                        {guide.command}
                    </code>
                </div>
            ) : null}
        </div>
    )
}

type FileMenuRequestHandler = (path: string, point: AnchoredMenuPoint) => void

export type GitTreeMarker = {
    letter: string
    tone: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'
}

const GIT_TONE_CLASS: Record<GitTreeMarker['tone'], string> = {
    added: 'text-[var(--z-git-staged)]',
    modified: 'text-[var(--z-git-unstaged)]',
    deleted: 'text-[var(--z-git-deleted)]',
    renamed: 'text-[var(--z-git-renamed)]',
    untracked: 'text-[var(--z-git-untracked)]',
    conflicted: 'text-[var(--z-destructive)]',
}

function DirectoryFileRow(props: {
    fileName: string
    metadata: string | null
    indent: number
    isDownloading: boolean
    downloadDisabled: boolean
    gitMarker?: GitTreeMarker
    onOpen: () => void
    onDownload: () => void
    onOpenMenu?: (point: AnchoredMenuPoint) => void
}) {
    const { t } = useTranslation()
    const rowHandlers = useFileMenuTrigger({
        onOpen: props.onOpen,
        onOpenMenu: props.onOpenMenu,
    })

    return (
        <div
            className="flex h-7 w-full items-center gap-2 px-3 text-left hover:bg-[var(--app-subtle-bg)] transition-colors"
            style={{ paddingLeft: props.indent }}
        >
            <span className="h-4 w-4 shrink-0" />
            <FileIcon fileName={props.fileName} size={16} />
            <button
                type="button"
                {...rowHandlers}
                title={props.metadata ? `${props.fileName} · ${props.metadata}` : props.fileName}
                className="min-w-0 flex-1 truncate text-left text-ui-base"
            >
                {props.fileName}
            </button>
            {props.gitMarker ? (
                <span
                    data-testid="directory-git-marker"
                    className={`w-3 shrink-0 text-center font-mono text-ui-xs font-semibold ${GIT_TONE_CLASS[props.gitMarker.tone]}`}
                    aria-label={props.gitMarker.letter}
                >
                    {props.gitMarker.letter}
                </span>
            ) : null}
            <button
                type="button"
                onClick={props.onDownload}
                disabled={props.downloadDisabled}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)] disabled:cursor-wait disabled:opacity-50"
                title={t('files.directories.download')}
                aria-label={t('files.directories.downloadNamed', { name: props.fileName })}
            >
                <DownloadIcon className={`h-3.5 w-3.5 ${props.isDownloading ? 'animate-pulse' : ''}`} />
            </button>
        </div>
    )
}

function DirectoryNode(props: {
    api: ApiClient | null
    sessionId: string
    path: string
    label: string
    depth: number
    onOpenFile: (path: string) => void
    onRequestFileMenu?: FileMenuRequestHandler
    expanded: Set<string>
    onToggle: (path: string) => void
    sort: DirectorySort
    gitMarkers?: ReadonlyMap<string, GitTreeMarker>
    changedOnly?: boolean
}) {
    const { t, locale } = useTranslation()
    const toast = useToast()
    const [downloadingPath, setDownloadingPath] = useState<string | null>(null)
    const isExpanded = props.expanded.has(props.path)
    const { entries, error, permission, isLoading } = useSessionDirectory(props.api, props.sessionId, props.path, {
        enabled: isExpanded
    })

    const sortedEntries = useMemo(
        () => sortDirectoryEntries(entries, props.sort, locale),
        [entries, locale, props.sort],
    )
    const directories = useMemo(() => sortedEntries.filter((entry) => entry.type === 'directory'), [sortedEntries])
    const files = useMemo(() => sortedEntries.filter((entry) => entry.type === 'file'), [sortedEntries])
    const visibleDirectories = useMemo(() => {
        if (!props.changedOnly || !props.gitMarkers) return directories
        const keys = [...props.gitMarkers.keys()]
        return directories.filter((entry) => {
            const entryPath = props.path ? `${props.path}/${entry.name}` : entry.name
            return keys.some((key) => key === entryPath || key.startsWith(`${entryPath}/`))
        })
    }, [directories, props.changedOnly, props.gitMarkers, props.path])
    const visibleFiles = useMemo(() => {
        if (!props.changedOnly || !props.gitMarkers) return files
        return files.filter((entry) => {
            const entryPath = props.path ? `${props.path}/${entry.name}` : entry.name
            return props.gitMarkers!.has(entryPath)
        })
    }, [files, props.changedOnly, props.gitMarkers, props.path])
    const childDepth = props.depth + 1

    const indent = 12 + props.depth * 12
    const childIndent = 12 + childDepth * 12

    const handleDownload = async (filePath: string, fileName: string) => {
        if (!props.api || downloadingPath) return
        setDownloadingPath(filePath)
        try {
            const result = await props.api.readSessionFile(props.sessionId, filePath)
            if (!result.success || result.content === undefined) {
                throw new Error(result.error ?? t('files.directories.download.error.default'))
            }
            downloadBase64File(fileName, result.content)
        } catch (error) {
            toast.addToast({
                title: t('files.directories.download.error.title'),
                body: error instanceof Error ? error.message : t('files.directories.download.error.default'),
                sessionId: props.sessionId,
                url: `/sessions/${props.sessionId}/files?tab=directories`,
            })
        } finally {
            setDownloadingPath(null)
        }
    }

    return (
        <div>
            <button
                type="button"
                onClick={() => props.onToggle(props.path)}
                className="flex h-7 w-full items-center gap-2 px-3 text-left hover:bg-[var(--app-subtle-bg)] transition-colors"
                style={{ paddingLeft: indent }}
            >
                <ChevronIcon collapsed={!isExpanded} className="text-[var(--app-hint)]" />
                <FolderIcon className="text-[var(--app-link)]" />
                <div className="min-w-0 flex-1">
                    <div className="truncate text-ui-base">{props.label}</div>
                </div>
            </button>

            {isExpanded ? (
                isLoading ? (
                    <DirectorySkeleton depth={childDepth} />
                ) : error ? (
                    permission ? (
                        <PermissionDeniedRow depth={childDepth} permission={permission} />
                    ) : (
                        <DirectoryErrorRow depth={childDepth} message={formatDirectoryError(error, t)} />
                    )
                ) : (
                    <div>
                        {visibleDirectories.map((entry) => {
                            const childPath = props.path ? `${props.path}/${entry.name}` : entry.name
                            return (
                                <DirectoryNode
                                    key={childPath}
                                    api={props.api}
                                    sessionId={props.sessionId}
                                    path={childPath}
                                    label={entry.name}
                                    depth={childDepth}
                                    onOpenFile={props.onOpenFile}
                                    onRequestFileMenu={props.onRequestFileMenu}
                                    expanded={props.expanded}
                                    onToggle={props.onToggle}
                                    sort={props.sort}
                                    gitMarkers={props.gitMarkers}
                                    changedOnly={props.changedOnly}
                                />
                            )
                        })}

                        {visibleFiles.map((entry) => {
                            const filePath = props.path ? `${props.path}/${entry.name}` : entry.name
                            const metadata = formatFileMetadata(entry.size, entry.modified, locale)
                            const isDownloading = downloadingPath === filePath
                            return (
                                <DirectoryFileRow
                                    key={filePath}
                                    fileName={entry.name}
                                    metadata={metadata}
                                    indent={childIndent}
                                    isDownloading={isDownloading}
                                    downloadDisabled={Boolean(downloadingPath)}
                                    gitMarker={props.gitMarkers?.get(filePath)}
                                    onOpen={() => props.onOpenFile(filePath)}
                                    onDownload={() => void handleDownload(filePath, entry.name)}
                                    onOpenMenu={props.onRequestFileMenu
                                        ? (point) => props.onRequestFileMenu!(filePath, point)
                                        : undefined}
                                />
                            )
                        })}

                        {visibleDirectories.length === 0 && visibleFiles.length === 0 ? (
                            <div
                                className="flex h-7 items-center px-3 text-ui-sm text-[var(--app-hint)]"
                                style={{ paddingLeft: childIndent }}
                            >
                                {props.changedOnly && props.gitMarkers
                                    ? t('workspace.files.noChangedFiles')
                                    : t('files.directories.empty')}
                            </div>
                        ) : null}
                    </div>
                )
            ) : null}
        </div>
    )
}

const STORAGE_KEY_PREFIX = 'berry-dir-expanded-'

function readExpanded(sessionId: string): Set<string> {
    try {
        const raw = sessionStorage.getItem(STORAGE_KEY_PREFIX + sessionId)
        if (raw) {
            const parsed = JSON.parse(raw)
            if (Array.isArray(parsed)) return new Set(parsed as string[])
        }
    } catch {
        // ignore
    }
    return new Set([''])
}

function writeExpanded(sessionId: string, expanded: Set<string>) {
    try {
        sessionStorage.setItem(STORAGE_KEY_PREFIX + sessionId, JSON.stringify([...expanded]))
    } catch {
        // ignore
    }
}

export function DirectoryTree(props: {
    api: ApiClient | null
    sessionId: string
    rootLabel: string
    onOpenFile: (path: string) => void
    onRequestFileMenu?: FileMenuRequestHandler
    sort: DirectorySort
    gitMarkers?: ReadonlyMap<string, GitTreeMarker>
    changedOnly?: boolean
}) {
    const [expanded, setExpanded] = useState<Set<string>>(() => readExpanded(props.sessionId))

    useEffect(() => {
        writeExpanded(props.sessionId, expanded)
    }, [props.sessionId, expanded])

    const handleToggle = useCallback((path: string) => {
        setExpanded((prev) => {
            const next = new Set(prev)
            if (next.has(path)) {
                next.delete(path)
            } else {
                next.add(path)
            }
            return next
        })
    }, [])

    return (
        <div className="w-full min-w-0 border-t border-[var(--app-divider)]">
            <DirectoryNode
                api={props.api}
                sessionId={props.sessionId}
                path=""
                label={props.rootLabel}
                depth={0}
                onOpenFile={props.onOpenFile}
                onRequestFileMenu={props.onRequestFileMenu}
                expanded={expanded}
                onToggle={handleToggle}
                sort={props.sort}
                gitMarkers={props.gitMarkers}
                changedOnly={props.changedOnly}
            />
        </div>
    )
}
