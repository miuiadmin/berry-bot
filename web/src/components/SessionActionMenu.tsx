import { useCallback, useId, useLayoutEffect, useRef } from 'react'
import { useTranslation } from '@/lib/use-translation'
import { safeCopyToClipboard } from '@/lib/clipboard'
import { buildSessionReferenceText } from '@/lib/sessionReference'
import { usePlatform } from '@/hooks/usePlatform'
import { useAnchoredMenu } from '@/hooks/useAnchoredMenu'
import { ArchiveIcon, CheckIcon, CopyIcon, ForkIcon, RefreshIcon } from '@/components/icons'
import { buildSessionWindowPath } from '@/lib/sessionNavigation'
import { getSessionManualUnreadAt, sessionNeedsReadAction, markListedSessionSeen, markSessionUnread, useSessionLastSeenVersion } from '@/lib/sessionLastSeen'
import type { SessionSummary } from '@/types/api'

// Keep recovery instructions in the scrolling menu, including on touch screens.
function MenuHint({ id, text }: { id: string; text?: string }) {
    return text ? <p id={id} className="max-w-72 px-3 pb-2 text-sm leading-snug text-[var(--app-hint)]">{text}</p> : null
}

type ReadTarget = Pick<SessionSummary, 'id' | 'contentRevision' | 'readState'>

function ReadAction({ session, className, onClose }: { session: ReadTarget; className: string; onClose: () => void }) {
    const { t } = useTranslation()
    useSessionLastSeenVersion()
    const unread = sessionNeedsReadAction(session)
    const manual = getSessionManualUnreadAt(session.id, session.readState) !== null
    const actions = useRef(new Set<HTMLButtonElement>())
    const restoreFocus = useRef(false)
    const actionRef = useCallback((button: HTMLButtonElement | null) => {
        if (!button) return
        actions.current.add(button)
        return () => {
            if (document.activeElement === button) restoreFocus.current = true
            actions.current.delete(button)
        }
    }, [])
    useLayoutEffect(() => {
        if (restoreFocus.current && document.activeElement === document.body) {
            actions.current.values().next().value?.focus()
        }
        restoreFocus.current = false
    }, [unread, manual])
    const markUnread = () => { onClose(); markSessionUnread(session.id, session.readState) }
    const markRead = () => { onClose(); markListedSessionSeen(session) }
    return (
        <>
            {unread && <button ref={actionRef} type="button" role="menuitem" className={className} onClick={markRead}>
                <CheckIcon className="text-[var(--app-hint)]" />
                {t('session.action.markRead')}
            </button>}
            {!manual && <button ref={actionRef} type="button" role="menuitem" className={className} onClick={markUnread}>
                <UnreadIcon className="text-[var(--app-hint)]" />
                {t('session.action.markUnread')}
            </button>}
        </>
    )
}

export type SessionActionMenuLinkedPr = {
    /** Chip glyph (emoji / `PR` / `?`) — leading the status explanation. */
    glyph: string
    /** Status line without glyph: `owner/repo#N · status · …` */
    detail: string
    href: string
}

type SessionActionMenuProps = {
    isOpen: boolean
    onClose: () => void
    sessionId: string
    sessionTitle: string
    sessionActive: boolean
    canArchive?: boolean
    onRename: () => void
    onLinkPr?: () => void
    /** When linked, shown at the top of the long-press / more menu. */
    linkedPr?: SessionActionMenuLinkedPr | null
    sessionPinned?: boolean
    sessionGlobalPinned?: boolean
    onSetPinMode?: (mode: 'none' | 'project' | 'global') => void
    onExport?: () => void
    readTarget?: ReadTarget
    /** Present only when the hub has a translation provider configured. */
    onToggleTranslateInput?: () => void
    translateInputEnabled?: boolean
    onToggleHistoryRetention?: () => void
    historyRetentionPinned?: boolean
    onForkSession?: () => void
    forkDisabledReason?: string
    onSyncCodex?: () => void
    onSyncPi?: () => void
    /**
     * The outline toggle, moved out of the header's icon row: one icon fewer keeps the title and its metadata from
     * being squeezed on a narrow window, and the outline is a reading aid, not a per-message control.
     */
    onToggleOutline?: () => void
    outlineActive?: boolean
    onToggleConciseView?: () => void
    conciseViewActive?: boolean
    onToggleLedger?: () => void
    ledgerActive?: boolean
    ledgerBadge?: number
    /** Workspace shortcuts (view group). */
    onOpenFiles?: () => void
    onReviewChanges?: () => void
    onOpenTerminal?: () => void
    onNewTab?: () => void
    /** Only when the session is driven by the local CLI (controlledByUser). */
    onSwitchToRemote?: () => void
    /** Developer mode: how this session's open went (timing of the first row and of the requests). */
    onShowOpenTrace?: () => void
    onArchive: () => void
    onReopen?: () => void
    reopenDisabledReason?: string
    /** Soft-fail tip when reopen is allowed but chat-store probe could not verify. */
    reopenHint?: string
    /**
     * Ends this session's process and opens it again in a process of the build
     * its machine's runner starts now. Only a running session has one: a
     * session that is stopped has `Reopen` instead.
     */
    onRestartSession?: () => void
    restartDisabledReason?: string
    onDelete: () => void
    anchorPoint: { x: number; y: number }
    menuId?: string
}

function EditIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
            <path d="m15 5 4 4" />
        </svg>
    )
}

function UnreadIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            className={props.className}
        >
            <circle cx="12" cy="12" r="4" fill="currentColor" />
        </svg>
    )
}

function TranslateIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24"
            fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round" className={props.className}>
            <path d="m5 8 6 6" />
            <path d="m4 14 6-6 2-3" />
            <path d="M2 5h12" />
            <path d="M7 2h1" />
            <path d="m22 22-5-10-5 10" />
            <path d="M14 18h6" />
        </svg>
    )
}

function PinIcon(props: { className?: string; filled?: boolean }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24"
            fill={props.filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round" className={props.className}>
            <path d="M12 17v5" />
            <path d="M5 17h14" />
            <path d="M7 4V2h10v2l-2 5v4l2 2H7l2-2V9Z" />
        </svg>
    )
}

function OutlineIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M8 6h13" />
            <path d="M8 12h13" />
            <path d="M8 18h13" />
            <path d="M3 6h.01" />
            <path d="M3 12h.01" />
            <path d="M3 18h.01" />
        </svg>
    )
}

function DownloadIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" x2="12" y1="15" y2="3" />
        </svg>
    )
}

function ReopenIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
        </svg>
    )
}

function SyncIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
            <path d="M21 3v5h-5" />
            <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
            <path d="M3 21v-5h5" />
        </svg>
    )
}

function TrashIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M3 6h18" />
            <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
            <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
            <line x1="10" x2="10" y1="11" y2="17" />
            <line x1="14" x2="14" y1="11" y2="17" />
        </svg>
    )
}

function OpenWindowIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <rect x="3" y="7" width="13" height="13" rx="2" />
            <rect x="8" y="3" width="13" height="13" rx="2" fill="var(--app-bg)" />
        </svg>
    )
}

function GaugeIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M12 15l3.5-5" />
            <path d="M20.5 16a8.5 8.5 0 1 0-17 0" />
        </svg>
    )
}

export function SessionActionMenu(props: SessionActionMenuProps) {
    const { t } = useTranslation()
    const { haptic, isTelegram } = usePlatform()
    const {
        isOpen,
        onClose,
        sessionId,
        sessionTitle,
        sessionActive,
        canArchive = sessionActive,
        onRename,
        onLinkPr,
        linkedPr,
        sessionPinned = false,
        sessionGlobalPinned = false,
        onSetPinMode,
        onExport,
        readTarget,
        onToggleTranslateInput,
        translateInputEnabled = false,
        onToggleHistoryRetention,
        historyRetentionPinned = false,
        onForkSession,
        forkDisabledReason,
        onSyncCodex,
        onSyncPi,
        onShowOpenTrace,
        onToggleOutline,
        outlineActive = false,
        onToggleConciseView,
        conciseViewActive = false,
        onToggleLedger,
        ledgerActive = false,
        ledgerBadge = 0,
        onOpenFiles,
        onReviewChanges,
        onOpenTerminal,
        onNewTab,
        onSwitchToRemote,
        onArchive,
        onReopen,
        reopenDisabledReason,
        reopenHint,
        onRestartSession,
        restartDisabledReason,
        onDelete,
        anchorPoint,
        menuId
    } = props
    const { menuRef, menuStyle } = useAnchoredMenu({ isOpen, onClose, anchorPoint })
    const internalId = useId()
    const resolvedMenuId = menuId ?? `session-action-menu-${internalId}`
    const headingId = `${resolvedMenuId}-heading`

    const handleRename = () => {
        onClose()
        onRename()
    }

    const handleLinkPr = () => {
        onClose()
        onLinkPr?.()
    }

    const handleCopyReference = async () => {
        onClose()
        try {
            await safeCopyToClipboard(buildSessionReferenceText(sessionTitle, sessionId))
            haptic.notification('success')
        } catch {
            haptic.notification('error')
        }
    }

    const handleSetPinMode = (mode: 'none' | 'project' | 'global') => {
        onClose()
        onSetPinMode?.(mode)
    }

    const handleArchive = () => {
        onClose()
        onArchive()
    }

    const handleRestartSession = () => {
        onClose()
        onRestartSession?.()
    }

    const handleReopen = () => {
        onClose()
        onReopen?.()
    }

    const handleExport = () => {
        onClose()
        onExport?.()
    }

    const handleToggleTranslateInput = () => {
        onClose()
        onToggleTranslateInput?.()
    }

    const handleToggleHistoryRetention = () => {
        onClose()
        onToggleHistoryRetention?.()
    }

    const handleForkSession = () => {
        onClose()
        onForkSession?.()
    }

    const handleSyncCodex = () => {
        onClose()
        onSyncCodex?.()
    }

    const handleSyncPi = () => {
        onClose()
        onSyncPi?.()
    }

    const handleShowOpenTrace = () => {
        onClose()
        onShowOpenTrace?.()
    }

    const handleToggleOutline = () => {
        onClose()
        onToggleOutline?.()
    }

    const handleToggleConciseView = () => {
        onClose()
        onToggleConciseView?.()
    }

    const handleToggleLedger = () => {
        onClose()
        onToggleLedger?.()
    }

    const handleOpenFiles = () => {
        onClose()
        onOpenFiles?.()
    }

    const handleReviewChanges = () => {
        onClose()
        onReviewChanges?.()
    }

    const handleOpenTerminal = () => {
        onClose()
        onOpenTerminal?.()
    }

    const handleNewTab = () => {
        onClose()
        onNewTab?.()
    }

    const handleSwitchToRemote = () => {
        onClose()
        onSwitchToRemote?.()
    }

    const handleDelete = () => {
        onClose()
        onDelete()
    }

    if (!isOpen) return null

    // The left text inset includes the icon and gap; mirror it on the right so
    // the text-to-border distance is symmetric without counting the icon twice.
    const baseItemClassName =
        'flex w-full min-w-0 min-h-11 items-center gap-3 whitespace-normal [overflow-wrap:anywhere] [&>svg]:size-[18px] [&>svg]:shrink-0 rounded-md py-2 pl-3 pr-[42px] text-left text-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]'

    const linkedPrHeadingId = `${resolvedMenuId}-linked-pr`

    const sectionHeadingClass =
        'px-3 pb-1 pt-2 text-ui-xs font-semibold uppercase tracking-wide text-[var(--app-hint)]'
    const divider = <div role="separator" className="mx-2 my-1 h-px bg-[var(--z-border)]" />

    const CheckMark = (props: { checked: boolean }) => (
        props.checked ? (
            <span aria-hidden="true" data-testid="menu-item-check" className="ml-auto flex h-4 w-4 shrink-0 items-center justify-center text-[var(--app-link)]">
                <CheckIcon className="h-4 w-4" />
            </span>
        ) : null
    )

    return (
        <div
            ref={menuRef}
            className="fixed z-50 box-border w-max max-w-[min(22rem,calc(100vw-16px))] [overflow-wrap:anywhere] max-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom)-16px)] overflow-y-auto rounded-lg border border-[var(--z-border)] bg-[var(--z-menu)] p-1 shadow-lg animate-menu-pop"
            style={menuStyle}
        >
            {linkedPr ? (
                <div
                    id={linkedPrHeadingId}
                    className="border-b border-[var(--app-border)] px-3 py-2"
                    data-testid="session-action-menu-linked-pr"
                >
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--app-hint)]">
                        {t('session.menu.linkedPr')}
                    </div>
                    <a
                        href={linkedPr.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="mt-1 flex items-start gap-2 whitespace-normal text-sm font-medium leading-snug text-[var(--app-link)] hover:underline"
                        onClick={onClose}
                    >
                        <span className="w-[18px] shrink-0 text-base leading-snug" aria-hidden="true">
                            {linkedPr.glyph}
                        </span>
                        <span className="min-w-0">{linkedPr.detail}</span>
                    </a>
                </div>
            ) : null}
            <div
                id={resolvedMenuId}
                role="menu"
                aria-labelledby={headingId}
                className="flex flex-col gap-0.5"
            >
                <div id={headingId} role="presentation" data-testid="session-menu-group-view" className={sectionHeadingClass}>
                    {t('session.menu.group.view')}
                </div>

                {onToggleConciseView ? (
                    <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={conciseViewActive}
                        data-testid="session-menu-concise"
                        className={`${baseItemClassName} ${conciseViewActive ? 'bg-[var(--z-selected)]' : ''} hover:bg-[var(--z-hover)]`}
                        onClick={handleToggleConciseView}
                    >
                        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-[18px] w-[18px] text-[var(--app-hint)]">
                            <path d="M4 6h16M4 12h10M4 18h16" />
                        </svg>
                        {t(conciseViewActive ? 'session.conciseView.disable' : 'session.conciseView.enable')}
                        <CheckMark checked={conciseViewActive} />
                    </button>
                ) : null}

                {onToggleOutline ? (
                    <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={outlineActive}
                        className={`${baseItemClassName} ${outlineActive ? 'bg-[var(--z-selected)]' : ''} hover:bg-[var(--z-hover)]`}
                        onClick={handleToggleOutline}
                    >
                        <OutlineIcon className="h-[18px] w-[18px] text-[var(--app-hint)]" />
                        {outlineActive ? t('session.outline.close') : t('session.outline.open')}
                        <CheckMark checked={outlineActive} />
                    </button>
                ) : null}

                {onToggleLedger ? (
                    <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={ledgerActive}
                        data-testid="session-menu-ledger"
                        className={`${baseItemClassName} ${ledgerActive ? 'bg-[var(--z-selected)]' : ''} hover:bg-[var(--z-hover)]`}
                        onClick={handleToggleLedger}
                    >
                        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-[18px] w-[18px] text-[var(--app-hint)]">
                            <path d="M5 4h14v16H5zM9 8h6M9 12h6M9 16h4" />
                        </svg>
                        {t(ledgerActive ? 'bots.ledger.close' : 'bots.ledger.open')}
                        {ledgerBadge > 0 ? (
                            <span
                                data-testid="session-header-ledger-badge"
                                className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-red-600 px-1.5 text-[11px] font-semibold leading-none text-white tabular-nums"
                            >
                                {ledgerBadge > 99 ? '99+' : ledgerBadge}
                            </span>
                        ) : null}
                        <CheckMark checked={ledgerActive} />
                    </button>
                ) : null}

                {onOpenFiles ? (
                    <button
                        type="button"
                        role="menuitem"
                        data-testid="session-menu-open-files"
                        className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                        onClick={handleOpenFiles}
                    >
                        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-[18px] w-[18px] text-[var(--app-hint)]">
                            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                        </svg>
                        {t('workspace.menu.openFiles')}
                    </button>
                ) : null}

                {onReviewChanges ? (
                    <button
                        type="button"
                        role="menuitem"
                        data-testid="session-menu-review-changes"
                        className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                        onClick={handleReviewChanges}
                    >
                        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-[18px] w-[18px] text-[var(--app-hint)]">
                            <line x1="6" y1="3" x2="6" y2="15" />
                            <circle cx="6" cy="18" r="3" />
                            <circle cx="18" cy="6" r="3" />
                            <path d="M18 9a9 9 0 0 1-9 9" />
                        </svg>
                        {t('workspace.menu.reviewChanges')}
                    </button>
                ) : null}

                {onOpenTerminal ? (
                    <button
                        type="button"
                        role="menuitem"
                        data-testid="session-menu-terminal"
                        className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                        onClick={handleOpenTerminal}
                    >
                        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-[18px] w-[18px] text-[var(--app-hint)]">
                            <rect x="3" y="4" width="18" height="16" rx="2" />
                            <path d="m7 9 3 3-3 3M12 15h5" />
                        </svg>
                        {t('chat.terminal')}
                    </button>
                ) : null}

                {onNewTab ? (
                    <button
                        type="button"
                        role="menuitem"
                        data-testid="session-menu-new-tab"
                        className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                        onClick={handleNewTab}
                    >
                        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-[18px] w-[18px] text-[var(--app-hint)]">
                            <path d="M12 5v14M5 12h14" />
                        </svg>
                        {t('workspace.menu.newTab')}
                    </button>
                ) : null}

                {divider}

                <div role="presentation" data-testid="session-menu-group-session" className={sectionHeadingClass}>
                    {t('session.menu.group.session')}
                </div>

                {onSwitchToRemote ? (
                    <button
                        type="button"
                        role="menuitem"
                        data-testid="session-menu-switch-remote"
                        className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                        onClick={handleSwitchToRemote}
                    >
                        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-[18px] w-[18px] text-[var(--app-hint)]">
                            <rect x="3" y="4" width="18" height="12" rx="2" />
                            <path d="M8 20h8M12 16v4" />
                        </svg>
                        {t('chat.switchRemote')}
                    </button>
                ) : null}

                {onToggleTranslateInput ? (
                    <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={translateInputEnabled}
                        className={`${baseItemClassName} ${translateInputEnabled ? 'bg-[var(--z-selected)]' : ''} hover:bg-[var(--z-hover)]`}
                        onClick={handleToggleTranslateInput}
                    >
                        <TranslateIcon className={translateInputEnabled ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)]'} />
                        {t(translateInputEnabled ? 'session.action.translateInputOff' : 'session.action.translateInputOn')}
                        <CheckMark checked={translateInputEnabled} />
                    </button>
                ) : null}

                {onToggleHistoryRetention ? (
                    <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={historyRetentionPinned}
                        className={`${baseItemClassName} ${historyRetentionPinned ? 'bg-[var(--z-selected)]' : ''} hover:bg-[var(--z-hover)]`}
                        onClick={handleToggleHistoryRetention}
                    >
                        <PinIcon filled={historyRetentionPinned} className={historyRetentionPinned ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)]'} />
                        {t(historyRetentionPinned ? 'session.action.unpinHistoryRetention' : 'session.action.pinHistoryRetention')}
                        <CheckMark checked={historyRetentionPinned} />
                    </button>
                ) : null}

                {onSetPinMode ? (
                    <>
                        <button
                            type="button"
                            role="menuitem"
                            className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                            onClick={() => handleSetPinMode(sessionPinned ? 'none' : 'project')}
                        >
                            <PinIcon filled={sessionPinned} className="text-[var(--app-hint)]" />
                            {t(sessionPinned ? 'session.action.unpinProject' : 'session.action.pinProject')}
                            <CheckMark checked={sessionPinned} />
                        </button>
                        <button
                            type="button"
                            role="menuitem"
                            className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                            onClick={() => handleSetPinMode(sessionGlobalPinned ? 'none' : 'global')}
                        >
                            <PinIcon filled={sessionGlobalPinned} className="text-[var(--app-hint)]" />
                            {t(sessionGlobalPinned ? 'session.action.unpinGlobal' : 'session.action.pinGlobal')}
                            <CheckMark checked={sessionGlobalPinned} />
                        </button>
                    </>
                ) : null}

                {readTarget ? <ReadAction session={readTarget} onClose={onClose}
                    className={`${baseItemClassName} hover:bg-[var(--z-hover)]`} /> : null}

                {divider}

                <div role="presentation" data-testid="session-menu-group-actions" className={sectionHeadingClass}>
                    {t('session.menu.group.actions')}
                </div>

                <button
                    type="button"
                    role="menuitem"
                    className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                    onClick={handleRename}
                >
                    <EditIcon className="text-[var(--app-hint)]" />
                    {t('session.action.rename')}
                </button>

                {onLinkPr ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                        onClick={handleLinkPr}
                    >
                        <EditIcon className="text-[var(--app-hint)]" />
                        {t('session.menu.linkPr')}
                    </button>
                ) : null}

                <button
                    type="button"
                    role="menuitem"
                    className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                    onClick={() => void handleCopyReference()}
                >
                    <CopyIcon className="h-[18px] w-[18px] text-[var(--app-hint)]" />
                    {t('session.action.copyReference')}
                </button>

                {onForkSession || forkDisabledReason ? (
                    <>
                        <button
                            type="button"
                            role="menuitem"
                            aria-disabled={forkDisabledReason ? true : undefined}
                            aria-describedby={forkDisabledReason ? `${resolvedMenuId}-fork-hint` : undefined}
                            className={`${baseItemClassName} ${forkDisabledReason
                                ? 'cursor-not-allowed opacity-50'
                                : 'hover:bg-[var(--z-hover)]'}`}
                            onClick={forkDisabledReason ? undefined : handleForkSession}
                        >
                            <ForkIcon className="h-[18px] w-[18px] text-[var(--app-hint)]" />
                            {t('session.action.fork')}
                        </button>
                        <MenuHint id={`${resolvedMenuId}-fork-hint`} text={forkDisabledReason} />
                    </>
                ) : null}

                {!isTelegram ? (
                    <a
                        href={buildSessionWindowPath(sessionId)}
                        target="_blank"
                        rel="noopener noreferrer"
                        role="menuitem"
                        className={`${baseItemClassName} hidden split:flex hover:bg-[var(--z-hover)]`}
                        onClick={onClose}
                    >
                        <OpenWindowIcon className="text-[var(--app-hint)]" />
                        {t('session.action.openSeparateWindow')}
                    </a>
                ) : null}

                {onExport ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                        onClick={handleExport}
                    >
                        <DownloadIcon className="text-[var(--app-hint)]" />
                        {t('session.action.export')}
                    </button>
                ) : null}

                {onSyncCodex ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                        onClick={handleSyncCodex}
                    >
                        <SyncIcon className="text-[var(--app-hint)]" />
                        {t('session.action.syncCodex')}
                    </button>
                ) : null}

                {onSyncPi ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                        onClick={handleSyncPi}
                    >
                        <SyncIcon className="text-[var(--app-hint)]" />
                        {t('session.action.syncPi')}
                    </button>
                ) : null}

                {onShowOpenTrace ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} hover:bg-[var(--z-hover)]`}
                        onClick={handleShowOpenTrace}
                    >
                        <GaugeIcon className="text-[var(--app-hint)]" />
                        {t('session.action.openTrace')}
                    </button>
                ) : null}

                {sessionActive && (onRestartSession || restartDisabledReason) ? (
                    <>
                        <button
                            type="button"
                            role="menuitem"
                            aria-disabled={restartDisabledReason ? true : undefined}
                            aria-describedby={restartDisabledReason ? `${resolvedMenuId}-restart-hint` : undefined}
                            className={`${baseItemClassName} ${restartDisabledReason
                                ? 'cursor-not-allowed opacity-50'
                                : 'hover:bg-[var(--z-hover)]'}`}
                            onClick={restartDisabledReason ? undefined : handleRestartSession}
                        >
                            <RefreshIcon className="text-[var(--app-hint)]" />
                            {t('session.action.restart')}
                        </button>
                        <MenuHint id={`${resolvedMenuId}-restart-hint`} text={restartDisabledReason} />
                    </>
                ) : null}

                {canArchive ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} text-red-500 hover:bg-red-500/10`}
                        onClick={handleArchive}
                    >
                        <ArchiveIcon className="h-[18px] w-[18px] text-red-500" />
                        {t('session.action.archive')}
                    </button>
                ) : null}
                {!sessionActive && (
                    <>
                        {onReopen || reopenDisabledReason || reopenHint ? (
                            <>
                                <button
                                    type="button"
                                    role="menuitem"
                                    aria-disabled={reopenDisabledReason ? true : undefined}
                                    aria-describedby={
                                        reopenDisabledReason || reopenHint
                                            ? `${resolvedMenuId}-reopen-hint`
                                            : undefined
                                    }
                                    className={`${baseItemClassName} ${reopenDisabledReason
                                        ? 'cursor-not-allowed opacity-50'
                                        : 'hover:bg-[var(--z-hover)]'}`}
                                    onClick={reopenDisabledReason ? undefined : handleReopen}
                                >
                                    <ReopenIcon className="text-[var(--app-hint)]" />
                                    {t('session.action.reopen')}
                                </button>
                                <MenuHint id={`${resolvedMenuId}-reopen-hint`} text={reopenDisabledReason ?? reopenHint} />
                            </>
                        ) : null}
                        <button
                            type="button"
                            role="menuitem"
                            className={`${baseItemClassName} text-red-500 hover:bg-red-500/10`}
                            onClick={handleDelete}
                        >
                            <TrashIcon className="text-red-500" />
                            {t('session.action.delete')}
                        </button>
                    </>
                )}
            </div>
        </div>
    )
}
