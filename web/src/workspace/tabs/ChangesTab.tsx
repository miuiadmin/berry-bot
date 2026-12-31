import { useCallback, useMemo, useState } from 'react'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'
import { useGitStatusFiles } from '@/hooks/queries/useGitStatusFiles'
import { useSession } from '@/hooks/queries/useSession'
import { FileIcon } from '@/components/FileIcon'
import { ExpandableErrorMessage } from '@/components/ExpandableErrorMessage'
import { FileActionMenu } from '@/components/FileActionMenu'
import { useFileMenuTrigger } from '@/hooks/useFileMenuTrigger'
import type { AnchoredMenuPoint } from '@/hooks/useAnchoredMenu'
import { appendFileReferenceToComposerDraft } from '@/lib/file-composer'
import { resolveAbsoluteFilePath } from '@/lib/file-path'
import { formatGitStatusError, getDetachedBranchLabel, getProjectRootLabel } from '@/lib/files-i18n'
import type { GitFileStatus } from '@/types/api'
import { openWorkspaceTab } from '../store'
import type { ChangesSource, WorkspaceChangesTab } from '../types'

function GitBranchIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <line x1="6" y1="3" x2="6" y2="15" />
            <circle cx="6" cy="18" r="3" />
            <circle cx="18" cy="6" r="3" />
            <path d="M18 9a9 9 0 0 1-9 9" />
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

function StatusBadge(props: { status: GitFileStatus['status'] }) {
    const { label, color } = useMemo(() => {
        switch (props.status) {
            case 'added':
                return { label: 'A', color: 'var(--app-git-staged-color)' }
            case 'deleted':
                return { label: 'D', color: 'var(--app-git-deleted-color)' }
            case 'renamed':
                return { label: 'R', color: 'var(--app-git-renamed-color)' }
            case 'untracked':
                return { label: '?', color: 'var(--app-git-untracked-color)' }
            case 'conflicted':
                return { label: 'U', color: 'var(--app-git-deleted-color)' }
            default:
                return { label: 'M', color: 'var(--app-git-unstaged-color)' }
        }
    }, [props.status])
    return (
        <span className="inline-flex items-center justify-center rounded border px-1.5 py-0.5 text-[10px] font-semibold" style={{ color, borderColor: color }}>
            {label}
        </span>
    )
}

function LineChanges(props: { added: number; removed: number }) {
    if (!props.added && !props.removed) return null
    return (
        <span className="flex items-center gap-1 font-mono text-[11px]">
            {props.added ? <span className="text-[var(--app-diff-added-text)]">+{props.added}</span> : null}
            {props.removed ? <span className="text-[var(--app-diff-removed-text)]">-{props.removed}</span> : null}
        </span>
    )
}

function GitFileRow(props: {
    file: GitFileStatus
    onOpen: () => void
    onOpenMenu: (point: AnchoredMenuPoint) => void
}) {
    const { t } = useTranslation()
    const subtitle = getProjectRootLabel(props.file.filePath, t)
    const rowHandlers = useFileMenuTrigger({ onOpen: props.onOpen, onOpenMenu: props.onOpenMenu })
    return (
        <button
            type="button"
            {...rowHandlers}
            data-testid="workspace-changes-row"
            className="flex min-h-8 w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--app-subtle-bg)]"
        >
            <FileIcon fileName={props.file.fileName} size={18} />
            <div className="min-w-0 flex-1">
                <div className="truncate text-ui-base font-medium text-[var(--app-fg)]">{props.file.fileName}</div>
                <div className="truncate text-ui-xs text-[var(--app-hint)]">{subtitle}</div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
                <LineChanges added={props.file.linesAdded} removed={props.file.linesRemoved} />
                <StatusBadge status={props.file.status} />
            </div>
        </button>
    )
}

function GitSkeleton() {
    return (
        <div className="animate-pulse space-y-3 p-3" role="status" aria-live="polite">
            {Array.from({ length: 6 }).map((_, index) => (
                <div key={index} className="flex items-center gap-3">
                    <div className="h-5 w-5 rounded bg-[var(--app-subtle-bg)]" />
                    <div className="h-3 w-1/2 rounded bg-[var(--app-subtle-bg)]" />
                </div>
            ))}
        </div>
    )
}

export function isNotGitRepositoryError(message: string | null | undefined): boolean {
    if (!message) return false
    return /not a git repository/i.test(message) || /not a git repo/i.test(message)
}

export function ChangesTab(props: {
    sessionId: string
    workspacePath?: string | null
    tab: WorkspaceChangesTab
    active: boolean
}) {
    const { sessionId, tab } = props
    const { api } = useAppContext()
    const { t } = useTranslation()
    const { session } = useSession(api, sessionId)
    const workspacePath = props.workspacePath ?? session?.metadata?.path ?? null
    const [source, setSource] = useState<ChangesSource>(tab.source ?? 'all')
    const [fileMenu, setFileMenu] = useState<{ path: string; point: AnchoredMenuPoint } | null>(null)
    const {
        status,
        error,
        isLoading,
        refetch,
    } = useGitStatusFiles(api, sessionId)

    const errorMessage = useMemo(() => (error ? formatGitStatusError(error, t) : null), [error, t])
    const notRepo = isNotGitRepositoryError(error)

    const openDiff = useCallback((file: GitFileStatus) => {
        openWorkspaceTab(sessionId, {
            kind: 'file',
            path: file.fullPath,
            staged: file.isStaged,
            mode: 'diff',
        })
    }, [sessionId])

    const handleAddToComposer = useCallback((path: string) => {
        appendFileReferenceToComposerDraft(sessionId, path)
    }, [sessionId])

    const stagedFiles = status?.stagedFiles ?? []
    const unstagedFiles = status?.unstagedFiles ?? []
    const visibleStaged = source === 'unstaged' ? [] : stagedFiles
    const visibleUnstaged = source === 'staged' ? [] : unstagedFiles
    const branchLabel = getDetachedBranchLabel(status?.branch, t)
    const branchFailed = Boolean(status && !status.branch)

    return (
        <div className="flex h-full min-h-0 w-full min-w-0 max-w-full flex-col" data-testid="workspace-changes-tab">
            <div className="flex shrink-0 items-center gap-2 border-b border-[var(--app-divider)] px-2 py-1.5">
                <select
                    value={source}
                    onChange={(event) => setSource(event.target.value as ChangesSource)}
                    aria-label={t('workspace.changes.source.label')}
                    data-testid="workspace-changes-source"
                    className="h-8 min-w-0 flex-1 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-2 text-ui-base text-[var(--app-fg)] outline-none focus:border-[var(--app-link)]"
                >
                    <option value="unstaged">{t('workspace.changes.source.unstaged')}</option>
                    <option value="staged">{t('workspace.changes.source.staged')}</option>
                    <option value="all">{t('workspace.changes.source.all')}</option>
                </select>
                <button
                    type="button"
                    onClick={() => { void refetch() }}
                    aria-label={t('files.page.refresh')}
                    title={t('files.page.refresh')}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                >
                    <RefreshIcon className="h-4 w-4" />
                </button>
            </div>

            {status ? (
                <div className="shrink-0 border-b border-[var(--app-divider)] px-3 py-2">
                    <div className="flex items-center gap-2 text-ui-sm">
                        <GitBranchIcon className="h-4 w-4 text-[var(--app-hint)]" />
                        <span className="truncate font-semibold text-[var(--app-fg)]">{branchLabel}</span>
                    </div>
                    <div className="text-ui-xs text-[var(--app-hint)]">
                        {t('files.branch.summary', { staged: status.totalStaged, unstaged: status.totalUnstaged })}
                    </div>
                </div>
            ) : null}

            <div className="app-scroll-y flex-1 min-h-0 overflow-y-auto">
                {isLoading ? (
                    <GitSkeleton />
                ) : error && !notRepo ? (
                    <div>
                        <ExpandableErrorMessage
                            message={errorMessage ?? ''}
                            expandLabel={t('files.changes.expandError')}
                            collapseLabel={t('files.changes.collapseError')}
                            className="border-b border-[var(--app-divider)] bg-amber-500/10 px-3 py-2 text-xs text-[var(--app-hint)]"
                        />
                        {!status ? (
                            <div className="p-4 text-ui-sm text-[var(--app-hint)]">{t('files.changes.empty.unavailable')}</div>
                        ) : null}
                    </div>
                ) : status && branchFailed && visibleStaged.length === 0 && visibleUnstaged.length === 0 ? (
                    <div className="p-4 text-ui-sm text-[var(--app-hint)]" data-testid="workspace-changes-empty">
                        {t('workspace.changes.branchFailed')}
                    </div>
                ) : notRepo ? (
                    <div className="flex flex-col items-start gap-1 p-4" data-testid="workspace-changes-not-repo">
                        <div className="text-ui-base font-medium text-[var(--app-fg)]">{t('workspace.changes.notRepo.title')}</div>
                        <div className="text-ui-sm text-[var(--app-hint)]">{t('workspace.changes.notRepo.description')}</div>
                    </div>
                ) : !status ? (
                    <div className="p-4 text-ui-sm text-[var(--app-hint)]">{t('files.changes.empty.unavailable')}</div>
                ) : visibleStaged.length === 0 && visibleUnstaged.length === 0 ? (
                    <div className="p-4 text-ui-sm text-[var(--app-hint)]" data-testid="workspace-changes-empty">
                        {t('workspace.changes.empty')}
                    </div>
                ) : (
                    <div>
                        {visibleStaged.length > 0 ? (
                            <div>
                                <div className="border-b border-[var(--app-divider)] px-3 py-2 text-ui-sm font-semibold text-[var(--app-git-staged-color)]">
                                    {t('files.changes.section.staged', { n: visibleStaged.length })}
                                </div>
                                {visibleStaged.map((file, index) => (
                                    <GitFileRow
                                        key={`staged-${file.fullPath}-${index}`}
                                        file={file}
                                        onOpen={() => openDiff(file)}
                                        onOpenMenu={(point) => setFileMenu({ path: file.fullPath, point })}
                                    />
                                ))}
                            </div>
                        ) : null}
                        {visibleUnstaged.length > 0 ? (
                            <div>
                                <div className="border-b border-[var(--app-divider)] px-3 py-2 text-ui-sm font-semibold text-[var(--app-git-unstaged-color)]">
                                    {t('files.changes.section.unstaged', { n: visibleUnstaged.length })}
                                </div>
                                {visibleUnstaged.map((file, index) => (
                                    <GitFileRow
                                        key={`unstaged-${file.fullPath}-${index}`}
                                        file={file}
                                        onOpen={() => openDiff(file)}
                                        onOpenMenu={(point) => setFileMenu({ path: file.fullPath, point })}
                                    />
                                ))}
                            </div>
                        ) : null}
                    </div>
                )}
            </div>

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
