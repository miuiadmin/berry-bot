import { useState, type MouseEvent } from 'react'
import type { FileChangeEntry, FileChangeSummary } from '@/components/ToolCard/zcodeToolPresentation'
import { FileIcon } from '@/components/FileIcon'
import { ChevronRightIcon } from '@/components/ToolCard/icons'
import { encodeBase64 } from '@/lib/utils'
import { useTranslation } from '@/lib/use-translation'

function splitPath(path: string): { name: string; dir: string } {
    const normalized = path.replace(/\\/g, '/')
    const absolute = normalized.startsWith('/')
    const parts = normalized.split('/').filter(Boolean)
    const name = parts.at(-1) ?? path
    const dir = parts.slice(0, -1).join('/')
    return { name, dir: absolute && dir ? `/${dir}` : dir }
}

function fileRouteHref(sessionId: string | undefined, path: string, mode: 'diff' | 'file'): string {
    if (!sessionId) return '#'
    const params = new URLSearchParams()
    params.set('path', encodeBase64(path))
    if (mode === 'file') params.set('origin', 'chat')
    return `/sessions/${encodeURIComponent(sessionId)}/file?${params.toString()}`
}

/**
 * Turn-end changed-files card, modeled on ZCode's MessageChangeSummaryPanel:
 * a compact header with file/line totals and an expandable per-file list with
 * Review (diff) and Open (file preview) actions.
 */
export function MessageChangeSummaryPanel({
    summary,
    sessionId,
    onOpenFile,
}: {
    summary: FileChangeSummary
    sessionId?: string
    onOpenFile?: (path: string, mode: 'diff' | 'file') => void
}) {
    const { t } = useTranslation()
    const [open, setOpen] = useState(false)
    const entries: FileChangeEntry[] = summary.entries?.length
        ? summary.entries
        : summary.paths.map((path) => ({ path, added: 0, removed: 0 }))
    if (summary.files <= 0 || entries.length === 0) return null
    const label = t(
        summary.files === 1
            ? 'chat.changeSummary.filesChanged.one'
            : 'chat.changeSummary.filesChanged.other',
        { count: summary.files }
    )

    const openFile = (path: string, mode: 'diff' | 'file') => (event: MouseEvent<HTMLAnchorElement>) => {
        if (!onOpenFile) return
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        onOpenFile(path, mode)
    }

    const openRowDiff = (path: string) => (event: MouseEvent<HTMLDivElement>) => {
        if (!onOpenFile) return
        const target = event.target as HTMLElement | null
        if (target?.closest('a,button')) return
        onOpenFile(path, 'diff')
    }

    return (
        <div
            data-testid="message-change-summary"
            data-zcode-stream-animate="true"
            className="my-2 overflow-hidden rounded-xl border border-[var(--app-border)] bg-[var(--app-secondary-bg)]"
        >
            <div className="flex h-10 items-center justify-between gap-3 px-2 transition-colors hover:bg-[var(--app-subtle-bg)]">
                <button
                    type="button"
                    data-testid="message-change-summary-toggle"
                    aria-expanded={open}
                    aria-label={t(open ? 'chat.changeSummary.collapse' : 'chat.changeSummary.expand')}
                    onClick={() => setOpen((value) => !value)}
                    className="flex h-full min-w-0 flex-1 items-center gap-2 px-1 text-left text-ui-base text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                >
                    <ChevronRightIcon open={open} className="h-3.5 w-3.5 shrink-0 text-[var(--app-fg-subtlest)]" />
                    <span className="min-w-0 truncate text-ui-base font-medium text-[var(--app-fg)]">{label}</span>
                    <span className="shrink-0 inline-flex items-center gap-1.5 text-ui-base leading-none tabular-nums">
                        {summary.added > 0 ? <span className="text-[var(--app-diff-added-stat)]">+{summary.added}</span> : null}
                        {summary.removed > 0 ? <span className="text-[var(--app-diff-removed-stat)]">-{summary.removed}</span> : null}
                    </span>
                </button>
            </div>
            {open ? (
                <div className="grid w-full border-t border-[var(--app-border)]">
                    {entries.map((entry) => {
                        const { name, dir } = splitPath(entry.path)
                        const reviewHref = fileRouteHref(sessionId, entry.path, 'diff')
                        const openHref = fileRouteHref(sessionId, entry.path, 'file')
                        return (
                            <div
                                key={entry.path}
                                data-testid="message-change-file"
                                title={entry.path}
                                onClick={openRowDiff(entry.path)}
                                className={`flex min-w-0 items-center gap-1 px-2 py-2 text-left transition-colors hover:bg-[var(--app-subtle-bg)]/40${onOpenFile ? ' cursor-pointer' : ''}`}
                            >
                                <div className="flex min-w-0 flex-1 items-center gap-2">
                                    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                                        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                                            <FileIcon fileName={name} size={16} />
                                        </span>
                                        <span className="min-w-0 truncate text-ui-base font-medium text-[var(--app-fg)]">
                                            {name}
                                        </span>
                                        {dir ? (
                                            <span className="min-w-0 truncate text-ui-base text-[var(--app-fg-subtlest)]">
                                                {dir}
                                            </span>
                                        ) : null}
                                    </span>
                                    <span className="flex shrink-0 items-center gap-2 tabular-nums text-ui-base">
                                        {entry.added > 0 ? <span className="text-[var(--app-diff-added-stat)]">+{entry.added}</span> : null}
                                        {entry.removed > 0 ? <span className="text-[var(--app-diff-removed-stat)]">-{entry.removed}</span> : null}
                                    </span>
                                </div>
                                <div className="hidden shrink-0 items-center gap-1.5 sm:flex">
                                    <a
                                        href={reviewHref}
                                        onClick={openFile(entry.path, 'diff')}
                                        className="inline-flex h-7 items-center rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 text-ui-base text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                                    >
                                        {t('chat.changeSummary.review')}
                                    </a>
                                    <a
                                        href={openHref}
                                        onClick={openFile(entry.path, 'file')}
                                        className="inline-flex h-7 items-center rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 text-ui-base text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                                    >
                                        {t('chat.changeSummary.open')}
                                    </a>
                                </div>
                            </div>
                        )
                    })}
                </div>
            ) : null}
        </div>
    )
}
