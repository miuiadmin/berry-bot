import type { TodoItem } from '@berry/protocol/types'
import type { FileChangeSummary } from '@/components/ToolCard/zcodeToolPresentation'
import { useTranslation } from '@/lib/use-translation'

function CheckCircleIcon() {
    return (
        <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="m8 12.2 2.7 2.7 5.4-5.7" />
        </svg>
    )
}

function ListChecksIcon() {
    return (
        <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="m4 6.5 1.5 1.5 2.5-3M4 12l1.5 1.5 2.5-3M4 17.5 5.5 19l2.5-3M11 6.5h9M11 12h9M11 17.5h9" />
        </svg>
    )
}

function FileDiffIcon() {
    return (
        <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6 3.5h7l4 4V20a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
            <path d="M13 3.5v4h4M8.5 12h7M12 8.5v7" />
        </svg>
    )
}

/**
 * The session's live work summary, shown in the session top bar instead of
 * ZCode-style composer capsules: todo progress and the latest turn's file
 * changes + line stats.
 */
export function SessionHeaderWorkStatus({
    todos,
    fileChanges,
}: {
    todos?: readonly TodoItem[] | null
    fileChanges?: FileChangeSummary | null
}) {
    const { t } = useTranslation()
    const items = Array.isArray(todos) ? todos : []
    const total = items.length
    const completed = items.filter((item) => item.status === 'completed').length
    const inProgress = items.some((item) => item.status === 'in_progress')
    const todoStatus = inProgress ? 'running' : completed === total ? 'completed' : 'pending'
    const showFiles = Boolean(fileChanges && fileChanges.files > 0)

    if (total === 0 && !showFiles) return null

    const todoLabel = t(`chat.capsule.todo.${todoStatus}`)
    const filesLabel = fileChanges
        ? t(fileChanges.files === 1 ? 'chat.capsule.files.one' : 'chat.capsule.files', { count: fileChanges.files })
        : ''

    return (
        <div data-testid="session-header-work-status" className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[var(--app-hint)]">
            {total > 0 ? (
                <span
                    data-testid="session-header-todos"
                    className="inline-flex min-w-0 shrink-0 items-center gap-1"
                    title={items.map((item) => `${item.status === 'completed' ? '✓' : '○'} ${item.content}`).join('\n')}
                    aria-label={`${t('tool.todo')} ${completed}/${total} ${todoLabel}`}
                >
                    <span className={todoStatus === 'completed' ? 'flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[var(--app-badge-success-text)]' : 'flex h-3.5 w-3.5 shrink-0 items-center justify-center'}>
                        {todoStatus === 'completed' ? <CheckCircleIcon /> : <ListChecksIcon />}
                    </span>
                    <span className="hidden sm:inline">{todoLabel}</span>
                    <span className="tabular-nums">{completed}/{total}</span>
                </span>
            ) : null}
            {showFiles && fileChanges ? (
                <span
                    data-testid="session-header-files"
                    className="inline-flex min-w-0 shrink-0 items-center gap-1"
                    title={fileChanges.paths?.join('\n')}
                    aria-label={`${filesLabel} +${fileChanges.added} -${fileChanges.removed}`}
                >
                    <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                        <FileDiffIcon />
                    </span>
                    <span className="hidden sm:inline">{filesLabel}</span>
                    <span className="inline-flex items-center gap-1 tabular-nums">
                        {fileChanges.added > 0 ? <span className="text-[var(--app-diff-added-stat)]">+{fileChanges.added}</span> : null}
                        {fileChanges.removed > 0 ? <span className="text-[var(--app-diff-removed-stat)]">−{fileChanges.removed}</span> : null}
                    </span>
                </span>
            ) : null}
        </div>
    )
}
