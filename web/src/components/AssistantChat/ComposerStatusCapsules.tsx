import type { TodoItem } from '@berry/protocol/types'
import { useTranslation } from '@/lib/use-translation'

export type ComposerFileChanges = {
    files: number
    added: number
    removed: number
    paths?: string[]
}

function CheckCircleIcon() {
    return (
        <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 text-[var(--app-badge-success-text)]" fill="none">
            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
            <path d="M5.3 8.2l1.8 1.8 3.6-3.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    )
}

function ListChecksIcon() {
    return (
        <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 text-[var(--app-hint)]" fill="none">
            <path d="M3 4.5l1 1 2-2M3 8.5l1 1 2-2M3 12.5l1 1 2-2M8 4.5h5M8 8.5h5M8 12.5h5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    )
}

function FileDiffIcon() {
    return (
        <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 text-[var(--app-hint)]" fill="none">
            <path d="M4 2.5h5l3 3v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
            <path d="M9 2.5v3h3M5.5 8h5M8 5.5v5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
    )
}

const CAPSULE_CLASS = 'inline-flex max-w-full items-center gap-1.5 rounded-full bg-[var(--app-secondary-bg)] px-2.5 py-1 text-xs leading-none text-[var(--app-fg)]'

export function ComposerStatusCapsules({
    todos,
    fileChanges,
}: {
    todos?: readonly TodoItem[] | null
    fileChanges?: ComposerFileChanges | null
}) {
    const { t } = useTranslation()
    const items = Array.isArray(todos) ? todos : []
    const total = items.length
    const completed = items.filter((item) => item.status === 'completed').length
    const inProgress = items.some((item) => item.status === 'in_progress')
    const todoStatus = inProgress ? 'running' : completed === total ? 'completed' : 'pending'
    const showFiles = Boolean(fileChanges && fileChanges.files > 0)

    if (total === 0 && !showFiles) return null
    return (
        <div data-testid="composer-status-capsules" className="mb-1.5 flex min-w-0 flex-wrap items-center gap-2 px-2 pt-1">
            {total > 0 ? (
                <span
                    data-testid="composer-todo-capsule"
                    className={CAPSULE_CLASS}
                    title={items.map((item) => `${item.status === 'completed' ? '✓' : '○'} ${item.content}`).join('\n')}
                >
                    {todoStatus === 'completed' ? <CheckCircleIcon /> : <ListChecksIcon />}
                    <span>{t(`chat.capsule.todo.${todoStatus}`)}</span>
                    <span className="text-[var(--app-hint)] tabular-nums">{completed}/{total}</span>
                </span>
            ) : null}
            {showFiles && fileChanges ? (
                <span
                    data-testid="composer-files-capsule"
                    className={CAPSULE_CLASS}
                    title={fileChanges.paths?.join('\n')}
                >
                    <FileDiffIcon />
                    <span>{t(fileChanges.files === 1 ? 'chat.capsule.files.one' : 'chat.capsule.files', { count: fileChanges.files })}</span>
                    {fileChanges.added > 0 ? <span className="tabular-nums text-[var(--app-diff-added-text)]">+{fileChanges.added}</span> : null}
                    {fileChanges.removed > 0 ? <span className="tabular-nums text-[var(--app-diff-removed-text)]">-{fileChanges.removed}</span> : null}
                </span>
            ) : null}
        </div>
    )
}
