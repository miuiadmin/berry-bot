import { useId, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { BotSummary } from '@berry/protocol'
import { apiErrorMessage, type ApiClient } from '@/api/client'
import { ArchiveIcon } from '@/components/icons'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { invalidateBotSummaries, useBotMutations, useBots } from '@/hooks/queries/useBots'
import { useSessionListView } from '@/hooks/useSessionListView'
import { botDisplayStatus, listableBots } from '@/lib/bots'
import { useTranslation } from '@/lib/use-translation'
import { BotIcon } from './BotIcon'
import { useTwoStepConfirm } from './useTwoStepConfirm'

const STATUS_TONE_CLASS = {
    normal: 'text-[var(--app-hint)]',
    warning: 'text-[var(--app-warning-text)]',
    danger: 'text-red-500'
} as const

function GroupChevronIcon({ collapsed }: { collapsed: boolean }) {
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
            aria-hidden="true"
            className={`h-3.5 w-3.5 shrink-0 text-[var(--app-hint)] transition-transform duration-200 ${collapsed ? '' : 'rotate-90'}`}
        >
            <polyline points="9 18 15 12 9 6" />
        </svg>
    )
}

/** The one action a failed bot without a home chat can still take; two clicks, since archiving is final. */
function RowArchiveButton({ onArchive, busy }: { onArchive: () => void; busy: boolean }) {
    const { t } = useTranslation()
    const archive = useTwoStepConfirm(onArchive)
    const label = archive.armed ? t('bots.row.confirmArchive') : t('bots.row.archive')
    return (
        <button
            type="button"
            aria-label={label}
            disabled={busy}
            onClick={archive.onClick}
            onBlur={archive.onBlur}
            className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                archive.armed ? 'bg-red-600 text-white' : 'text-[var(--app-hint)] hover:bg-[var(--app-secondary-bg)] hover:text-red-600'
            }`}
            data-testid="bot-row-archive"
        >
            {label}
        </button>
    )
}

/**
 * The way to archive a bot that is up, at the end of its row: the one thing
 * the owner does to a bot from the list. It takes the room it needs whether
 * it is shown or not, so the row does not move when it appears. Shown on
 * hover and on keyboard focus, and always where there is no hover to reveal
 * it (touch).
 */
function RowArchiveAction({ onArchive, busy }: { onArchive: () => void; busy: boolean }) {
    const { t } = useTranslation()
    const label = t('bots.ledger.archive')
    return (
        <button
            type="button"
            aria-label={label}
            title={label}
            disabled={busy}
            onClick={onArchive}
            data-testid="bot-row-archive-action"
            className="pointer-events-none mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] opacity-0 transition-[opacity,color,background-color] group-hover/bot-row:pointer-events-auto group-hover/bot-row:opacity-100 group-focus-within/bot-row:pointer-events-auto group-focus-within/bot-row:opacity-100 hover:bg-[var(--app-bg)] hover:text-red-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:cursor-not-allowed [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"
        >
            <ArchiveIcon className="h-4 w-4" />
        </button>
    )
}

function BotRow({ bot, compact, selected, onOpen, onArchive, onArchiveRequest, archiveBusy }: {
    bot: BotSummary
    compact: boolean
    selected: boolean
    onOpen: (sessionId: string) => void
    /** Archives at once: the two-click button of a bot that has nothing left to open. */
    onArchive: (botId: string) => void
    /** Asks first: the row action of a bot that is up. */
    onArchiveRequest: (bot: BotSummary) => void
    archiveBusy: boolean
}) {
    const { t } = useTranslation()
    const status = botDisplayStatus(bot)
    if (!status) return null
    const needs = bot.counts.needsYou
    const iconClass = compact ? 'h-4 w-4' : 'h-6 w-6'
    const rowPadding = compact ? 'py-1.5 pl-2.5 pr-1' : 'py-2 pl-2.5 pr-1'
    const rowGap = compact ? 'gap-2' : 'gap-2.5'
    const body = (
        <>
            <span
                className={`relative inline-flex shrink-0 items-center justify-center ${iconClass}`}
                data-testid={`bot-row-icon-${bot.id}`}
            >
                <BotIcon aria-hidden="true" className={`${iconClass} text-[var(--app-fg)]`} />
            </span>
            <span className="min-w-0 flex-1 truncate text-sm text-[var(--app-fg)]">{bot.name}</span>
            <span className={`shrink-0 text-[11px] ${STATUS_TONE_CLASS[status.tone]}`}>
                {t(`bots.status.${status.key}`)}
            </span>
            {needs > 0 ? (
                <span
                    data-testid="bot-needs-you-badge"
                    className="inline-flex min-w-[18px] shrink-0 items-center justify-center rounded-full bg-red-600 px-1.5 text-[11px] font-semibold leading-4 text-white tabular-nums"
                >
                    <span className="sr-only">{t('bots.needsYou.badge', { count: needs })}</span>
                    <span aria-hidden="true">{needs > 99 ? '99+' : needs}</span>
                </span>
            ) : null}
        </>
    )
    const title = bot.lastError ?? undefined
    // A bot with no home chat (still being made, or its conversation is gone) can be seen but not opened.
    if (!bot.homeChatSessionId) {
        return (
            <li className="session-list-row relative flex w-full min-w-0 items-center rounded-lg transition-colors">
                <div className={`flex w-full min-w-0 items-center ${rowGap} rounded-lg ${rowPadding} opacity-70`} title={title}>
                    {body}
                    {bot.state === 'failed' ? <RowArchiveButton onArchive={() => onArchive(bot.id)} busy={archiveBusy} /> : null}
                </div>
            </li>
        )
    }
    return (
        <li
            className="session-list-row group/bot-row relative flex w-full min-w-0 items-center rounded-lg transition-colors hover:bg-[var(--app-secondary-bg)]"
            data-testid={`bot-row-${bot.id}`}
        >
            <button
                type="button"
                onClick={() => onOpen(bot.homeChatSessionId as string)}
                title={title}
                aria-current={selected ? 'page' : undefined}
                className={`session-list-item flex min-w-0 flex-1 items-center ${rowGap} rounded-lg ${rowPadding} text-left select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]`}
            >
                {body}
            </button>
            {/* Nothing to archive while the bot is still being made. */}
            {bot.state !== 'creating' ? <RowArchiveAction onArchive={() => onArchiveRequest(bot)} busy={archiveBusy} /> : null}
        </li>
    )
}

/**
 * The sidebar's "Bots" group: structured and styled identically to the other
 * collapsible session-list groups (chevron, group title, count, indented rows
 * with aligned leading icons), matching Berry Bot Android's `BotsSection.kt`.
 * Renders nothing on a hub without bot routes, while loading, or when empty.
 */
export function BotsSection({
    api,
    onSelect,
    selectedSessionId = null,
    collapsed,
    onToggleCollapsed,
    compactRows,
}: {
    api: ApiClient | null
    /** Opens the bot's home chat like a session row does. */
    onSelect: (sessionId: string) => void
    /** Active session id so the matching bot row gets the same selected highlight as session rows. */
    selectedSessionId?: string | null
    /** Controlled fold state (owned by `SessionList`'s persisted section folds when wired). */
    collapsed?: boolean
    onToggleCollapsed?: () => void
    /** Optional compact density override; defaults to the shared `useSessionListView().compactRows`. */
    compactRows?: boolean
}) {
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const { view: listView } = useSessionListView()
    const { bots, isLoading, error, unsupported } = useBots(api)
    const { archiveBot } = useBotMutations(api)
    const [localCollapsed, setLocalCollapsed] = useState(false)
    const [archiveError, setArchiveError] = useState<string | null>(null)
    /** The bot whose row action was used, while the confirmation is open. */
    const [archiveRequest, setArchiveRequest] = useState<BotSummary | null>(null)
    const headingId = useId()
    const listed = useMemo(() => listableBots(bots), [bots])

    const effectiveCollapsed = onToggleCollapsed !== undefined ? Boolean(collapsed) : localCollapsed
    const effectiveCompact = compactRows ?? listView.compactRows
    const handleToggle = () => {
        if (onToggleCollapsed) {
            onToggleCollapsed()
        } else {
            setLocalCollapsed((prev) => !prev)
        }
    }

    if (!api || unsupported || isLoading) return null

    const archive = async (botId: string) => {
        setArchiveError(null)
        try {
            await archiveBot.mutateAsync(botId)
        } catch (cause) {
            setArchiveError(apiErrorMessage(cause, t('bots.ledger.archiveFailed')))
        }
    }

    if (error && bots.length === 0) {
        return (
            <section aria-label={t('bots.section.title')} data-testid="bots-section">
                <div role="alert" className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-red-500">
                    <span className="min-w-0 flex-1">{t('bots.section.loadFailed')}</span>
                    <button
                        type="button"
                        onClick={() => { void invalidateBotSummaries(queryClient) }}
                        className="shrink-0 rounded px-2 py-0.5 text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)]"
                    >
                        {t('bots.ledger.retry')}
                    </button>
                </div>
            </section>
        )
    }
    // Nothing to list: no group at all. Creating a bot is not done from here.
    if (listed.length === 0) return null

    return (
        <section aria-label={t('bots.section.title')} data-testid="bots-section">
            <div
                className="group/bots flex min-w-0 w-full select-none cursor-pointer items-center gap-2 rounded-lg py-1.5 pl-2 pr-2 transition-colors hover:bg-[var(--app-secondary-bg)]"
                role="button"
                tabIndex={0}
                aria-expanded={!effectiveCollapsed}
                data-testid="section-header-bots"
                onClick={handleToggle}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        handleToggle()
                    }
                }}
                title={t('bots.section.title')}
            >
                <GroupChevronIcon collapsed={effectiveCollapsed} />
                <span id={headingId} className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--app-fg)]">
                    {t('bots.section.title')}
                </span>
                <span className="shrink-0 text-[11px] tabular-nums text-[var(--app-hint)]">
                    ({listed.length})
                </span>
            </div>
            <div className="collapsible-panel" data-open={!effectiveCollapsed || undefined}>
                <div className="collapsible-inner">
                    {!effectiveCollapsed ? (
                        <>
                            <ul aria-labelledby={headingId} className="flex flex-col gap-0.5 ml-3 pl-1 py-1">
                                {listed.map((bot) => (
                                    <BotRow
                                        key={bot.id}
                                        bot={bot}
                                        compact={effectiveCompact}
                                        selected={bot.homeChatSessionId !== null && bot.homeChatSessionId === selectedSessionId}
                                        onOpen={onSelect}
                                        onArchive={(botId) => { void archive(botId) }}
                                        onArchiveRequest={setArchiveRequest}
                                        archiveBusy={archiveBot.isPending}
                                    />
                                ))}
                            </ul>
                            {archiveError ? <p role="alert" className="ml-3 pl-3 pr-2 py-1 text-xs text-red-500">{archiveError}</p> : null}
                        </>
                    ) : null}
                </div>
            </div>
            <ConfirmDialog
                isOpen={archiveRequest !== null}
                onClose={() => setArchiveRequest(null)}
                title={t('bots.row.archiveTitle', { bot: archiveRequest?.name ?? '' })}
                description={t('bots.ledger.archiveDesc')}
                confirmLabel={t('bots.ledger.archiveConfirm')}
                confirmingLabel={t('bots.ledger.archiveConfirm')}
                onConfirm={async () => {
                    const target = archiveRequest
                    if (!target) return
                    // The window says a refusal itself; the list under it has nothing to add.
                    try {
                        await archiveBot.mutateAsync(target.id)
                    } catch (cause) {
                        throw new Error(apiErrorMessage(cause, t('bots.ledger.archiveFailed')))
                    }
                }}
                isPending={archiveBot.isPending}
                destructive
            />
        </section>
    )
}
