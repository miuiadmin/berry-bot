import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import type { ConversationStatus } from '@/realtime/types'
import { PlusIcon, ScheduleIcon } from '@/components/icons'
import { TerminalIcon } from '@/components/ToolCard/icons'
import { useTranslation } from '@/lib/use-translation'
import type { Suggestion } from '@/hooks/useActiveSuggestions'
import { ComposerPopover } from './ComposerPopover'
import {
    ExpandIcon,
    MicIcon,
    NotepadTextIcon,
    PaperclipIcon,
    StickyNoteIcon,
} from '@/components/z/icons'

export type AddMenuAttachmentFiles = (files: readonly File[]) => void | Promise<void>

function addFilesFromInput(input: HTMLInputElement | null, onFiles: AddMenuAttachmentFiles) {
    const files = Array.from(input?.files ?? [])
    if (input) input.value = ''
    if (files.length > 0) void onFiles(files)
}

/**
 * ZCode-style "+" action menu: the single home for every composer-adjacent
 * action that is not one of the five bottom-row controls. No search box;
 * footer chips hint the editor triggers (@, /, $).
 */
export function ComposerAddMenu(props: {
    open: boolean
    onOpenChange: (open: boolean) => void
    triggerRef: RefObject<HTMLButtonElement | null>
    controlsDisabled: boolean
    isTouch: boolean
    hasSchedule: boolean
    hasAttachments?: boolean
    attachmentsEnabled: boolean
    onAttachFiles: AddMenuAttachmentFiles
    canInsertCommand: (name: string) => boolean
    onInsertCommand: (name: string) => void
    onOpenSchedule: () => void
    hasSessionTasks?: boolean
    onClearSchedule?: () => void
    scratchlistMode?: boolean
    onScratchlistToggle?: () => void
    showTerminal?: boolean
    terminalDisabled?: boolean
    onTerminal?: () => void
    voiceEnabled: boolean
    voiceStatus?: ConversationStatus
    onVoiceToggle?: () => void
    voiceMicMuted?: boolean
    onVoiceMicToggle?: () => void
    dictationEnabled: boolean
    expanded: boolean
    onExpandedToggle: () => void
    onRequestPrefix: (prefix: '@' | '/' | '$') => void
    skills?: readonly Suggestion[]
    files?: readonly Suggestion[]
    sessions?: readonly Suggestion[]
    onSelectSuggestion?: (suggestion: Suggestion) => void
}) {
    const { t } = useTranslation()
    const photosInputRef = useRef<HTMLInputElement>(null)
    const cameraInputRef = useRef<HTMLInputElement>(null)
    const filesInputRef = useRef<HTMLInputElement>(null)
    const [showAttachmentSources, setShowAttachmentSources] = useState(false)

    const anchorRef = useRef<HTMLButtonElement | null>(null)
    const listRef = useRef<HTMLDivElement>(null)
    const attachDisabled = props.controlsDisabled || props.hasSchedule || !props.attachmentsEnabled
    const scheduleDisabled = props.controlsDisabled || (props.hasAttachments === true && !props.hasSchedule)
    const voiceConnected = props.voiceStatus === 'connected' || props.voiceStatus === 'connecting'
    const close = () => {
        setShowAttachmentSources(false)
        props.onOpenChange(false)
    }
    const rowClass = 'flex h-8 w-full items-center gap-3 rounded-xl px-3 text-left text-ui-base text-[var(--z-fg)] transition-colors hover:bg-[var(--z-hover)] disabled:cursor-not-allowed disabled:opacity-50'
    const sectionClass = 'flex h-8 items-center px-3 text-ui-base font-semibold text-[var(--z-fg-subtle)]'

    const enabledMenuItems = () => Array.from(
        listRef.current?.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)') ?? []
    )

    useEffect(() => {
        if (!props.open) return
        const items = enabledMenuItems()
        items[0]?.focus()
    }, [props.open])

    const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'Escape') {
            event.preventDefault()
            close()
            anchorRef.current?.focus()
            return
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        const items = enabledMenuItems()
        if (items.length === 0) return
        event.preventDefault()
        const current = items.indexOf(document.activeElement as HTMLButtonElement)
        let next: number
        if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = items.length - 1
        else if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length
        else next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length
        items[next]?.focus()
    }

    const openAttachment = () => {
        if (attachDisabled) return
        if (props.isTouch) {
            setShowAttachmentSources((value) => !value)
            return
        }
        filesInputRef.current?.click()
    }

    return (
        <>
            <button
                ref={(node) => {
                    props.triggerRef.current = node
                    anchorRef.current = node
                }}
                type="button"
                data-testid="composer-add-button"
                aria-label={t('composer.addMenu.title')}
                title={t('composer.addMenu.title')}
                aria-haspopup="menu"
                aria-expanded={props.open}
                disabled={props.controlsDisabled}
                onClick={() => !props.controlsDisabled && props.onOpenChange(!props.open)}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--z-fg-subtle)] transition-colors hover:bg-[var(--z-hover)] hover:text-[var(--z-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)] disabled:cursor-not-allowed disabled:opacity-50"
            >
                <PlusIcon className="h-4 w-4" />
            </button>
            <ComposerPopover
                open={props.open}
                onClose={close}
                testId="composer-add-menu"
                ariaLabel={t('composer.addMenu.title')}
                role="menu"
                anchorRefs={[anchorRef]}
                className="left-0 right-0 w-full overflow-hidden rounded-2xl border border-[var(--z-border)] bg-[var(--z-menu)] shadow-xs"
            >
                <div ref={listRef} onKeyDown={handleMenuKeyDown} className="berry-hide-scrollbar max-h-[min(24rem,max(8rem,calc(var(--radix-popover-content-available-height,32rem)-6rem)))] overflow-y-auto px-1 py-1">
                    <div className={sectionClass}>{t('composer.addMenu.sectionAdd')}</div>
                    <button type="button" role="menuitem" data-testid="composer-add-attachment" disabled={attachDisabled} onClick={openAttachment} className={rowClass}>
                        <PaperclipIcon className="h-4 w-4 shrink-0" />
                        <span className="min-w-0 flex-1 truncate font-medium">{t('composer.attach')}</span>
                    </button>
                    {props.isTouch && showAttachmentSources ? (
                        <div className="ml-7 flex flex-col gap-0.5 pb-1" data-testid="composer-add-attachment-sources">
                            <button type="button" role="menuitem" disabled={attachDisabled} onClick={() => photosInputRef.current?.click()} className={rowClass}>
                                <span className="min-w-0 flex-1">{t('composer.attachmentPicker.photos')}</span>
                            </button>
                            <button type="button" role="menuitem" disabled={attachDisabled} onClick={() => cameraInputRef.current?.click()} className={rowClass}>
                                <span className="min-w-0 flex-1">{t('composer.attachmentPicker.camera')}</span>
                            </button>
                            <button type="button" role="menuitem" disabled={attachDisabled} onClick={() => filesInputRef.current?.click()} className={rowClass}>
                                <span className="min-w-0 flex-1">{t('composer.attachmentPicker.files')}</span>
                            </button>
                        </div>
                    ) : null}
                    {props.canInsertCommand('goal') ? (
                        <button
                            type="button"
                            role="menuitem"
                            data-testid="composer-add-goal"
                            disabled={props.controlsDisabled}
                            onClick={() => {
                                props.onInsertCommand('goal')
                                close()
                            }}
                            className={rowClass}
                        >
                            <NotepadTextIcon className="h-4 w-4 shrink-0" />
                            <span className="min-w-0 flex-1 truncate font-medium">{t('composer.addMenu.goal')}</span>
                        </button>
                    ) : null}
                    {props.canInsertCommand('workflow') ? (
                        <button
                            type="button"
                            role="menuitem"
                            data-testid="composer-add-workflow"
                            disabled={props.controlsDisabled}
                            onClick={() => {
                                props.onInsertCommand('workflow')
                                close()
                            }}
                            className={rowClass}
                        >
                            <GitWorkflowIcon />
                            <span className="min-w-0 flex-1 truncate font-medium">{t('composer.addMenu.workflow')}</span>
                        </button>
                    ) : null}

                    <div className={sectionClass}>{t('composer.addMenu.sectionTools')}</div>
                    {props.onOpenSchedule ? (
                        <button
                            type="button"
                            role="menuitem"
                            data-testid="composer-add-schedule"
                            disabled={scheduleDisabled}
                            onClick={() => {
                                if (props.hasSchedule && props.onClearSchedule) {
                                    props.onClearSchedule()
                                } else {
                                    props.onOpenSchedule()
                                }
                                close()
                            }}
                            className={rowClass}
                        >
                            <ScheduleIcon className="h-4 w-4 shrink-0" />
                            <span className="min-w-0 flex-1 truncate font-medium">
                                {props.hasSchedule
                                    ? t('composer.addMenu.scheduleActive')
                                    : t(props.hasSessionTasks ? 'composer.scheduleAndTasks' : 'composer.scheduleSend')}
                            </span>
                        </button>
                    ) : null}
                    {props.onScratchlistToggle ? (
                        <button
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={props.scratchlistMode === true}
                            data-testid="composer-add-scratchlist"
                            disabled={props.controlsDisabled}
                            onClick={() => {
                                props.onScratchlistToggle?.()
                                close()
                            }}
                            className={rowClass}
                        >
                            <StickyNoteIcon className="h-4 w-4 shrink-0" />
                            <span className="min-w-0 flex-1 truncate font-medium">{t('composer.addMenu.scratchlist')}</span>
                        </button>
                    ) : null}
                    {props.showTerminal ? (
                        <button
                            type="button"
                            role="menuitem"
                            data-testid="composer-add-terminal"
                            disabled={props.terminalDisabled}
                            onClick={() => {
                                props.onTerminal?.()
                                close()
                            }}
                            className={rowClass}
                        >
                            <TerminalIcon className="h-4 w-4 shrink-0" />
                            <span className="min-w-0 flex-1 truncate font-medium">{t('composer.terminal')}</span>
                        </button>
                    ) : null}
                    {props.voiceEnabled || props.onVoiceMicToggle ? (
                        <button
                            type="button"
                            role="menuitem"
                            data-testid="composer-add-voice"
                            disabled={props.controlsDisabled}
                            onClick={() => {
                                if (props.voiceMicMuted !== undefined && props.onVoiceMicToggle && voiceConnected) {
                                    props.onVoiceMicToggle()
                                } else {
                                    props.onVoiceToggle?.()
                                }
                                close()
                            }}
                            className={rowClass}
                        >
                            <MicIcon className="h-4 w-4 shrink-0" />
                            <span className="min-w-0 flex-1 truncate font-medium">
                                {voiceConnected && props.voiceMicMuted !== undefined && props.onVoiceMicToggle
                                    ? (props.voiceMicMuted ? t('voice.unmute') : t('voice.mute'))
                                    : props.dictationEnabled
                                        ? t('composer.dictate')
                                        : t('composer.voice')}
                            </span>
                        </button>
                    ) : null}
                    <button
                        type="button"
                        role="menuitem"
                        data-testid="composer-add-expand"
                        disabled={props.controlsDisabled}
                        onClick={() => {
                            props.onExpandedToggle()
                            close()
                        }}
                        className={rowClass}
                    >
                        <ExpandIcon className="h-4 w-4 shrink-0" />
                        <span className="min-w-0 flex-1 truncate font-medium">
                            {t(props.expanded ? 'composer.collapse' : 'composer.expand')}
                        </span>
                    </button>
                    {props.skills && props.skills.length > 0 && props.onSelectSuggestion ? (
                        <>
                            <div className={sectionClass} data-testid="composer-add-section-skills">{t('composer.addMenu.sectionSkills')}</div>
                            {props.skills.map((skill) => (
                                <button
                                    key={skill.key}
                                    type="button"
                                    role="menuitem"
                                    data-testid={`composer-add-skill-${skill.key}`}
                                    className={rowClass}
                                    onClick={() => {
                                        props.onSelectSuggestion?.(skill)
                                        close()
                                    }}
                                >
                                    <span className="w-4 shrink-0 text-center text-[var(--z-fg-subtle)]">$</span>
                                    <span className="min-w-0 flex-1 truncate font-medium">{skill.label}</span>
                                    {skill.description ? <span className="max-w-[45%] shrink-0 truncate text-ui-sm text-[var(--z-fg-subtle)]">{skill.description}</span> : null}
                                </button>
                            ))}
                        </>
                    ) : null}
                    {props.files && props.files.length > 0 && props.onSelectSuggestion ? (
                        <>
                            <div className={sectionClass} data-testid="composer-add-section-files">{t('composer.addMenu.sectionFiles')}</div>
                            {props.files.map((file) => (
                                <button
                                    key={file.key}
                                    type="button"
                                    role="menuitem"
                                    data-testid={`composer-add-file-${file.key}`}
                                    className={rowClass}
                                    onClick={() => {
                                        props.onSelectSuggestion?.(file)
                                        close()
                                    }}
                                >
                                    <span className="w-4 shrink-0 text-center text-[var(--z-fg-subtle)]">@</span>
                                    <span className="min-w-0 flex-1 truncate font-medium">{file.label}</span>
                                    {file.description ? <span className="max-w-[55%] shrink-0 truncate text-ui-sm text-[var(--z-fg-subtle)]">{file.description}</span> : null}
                                </button>
                            ))}
                        </>
                    ) : null}
                    {props.sessions && props.sessions.length > 0 && props.onSelectSuggestion ? (
                        <>
                            <div className={sectionClass} data-testid="composer-add-section-sessions">{t('composer.addMenu.sectionSessions')}</div>
                            {props.sessions.map((session) => (
                                <button
                                    key={session.key}
                                    type="button"
                                    role="menuitem"
                                    data-testid={`composer-add-session-${session.key}`}
                                    className={rowClass}
                                    onClick={() => {
                                        props.onSelectSuggestion?.(session)
                                        close()
                                    }}
                                >
                                    <span className="w-4 shrink-0 text-center text-[var(--z-fg-subtle)]">@</span>
                                    <span className="min-w-0 flex-1 truncate font-medium">{session.label}</span>
                                    {session.description ? <span className="max-w-[55%] shrink-0 truncate text-ui-sm text-[var(--z-fg-subtle)]">{session.description}</span> : null}
                                </button>
                            ))}
                        </>
                    ) : null}
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-2 border-t border-[var(--z-border)] px-4 py-3 text-ui-sm text-[var(--z-fg-subtle)]">
                    {([['@', 'composer.addMenu.contextShortcut'], ['/', 'composer.addMenu.capabilityShortcut'], ['$', 'composer.addMenu.skillShortcut']] as const).map(([prefix, key]) => (
                        <button
                            key={prefix}
                            type="button"
                            onClick={() => {
                                props.onRequestPrefix(prefix)
                                close()
                            }}
                            className="inline-flex items-center gap-2 text-left hover:text-[var(--z-fg)]"
                        >
                            <code className="flex h-5 min-w-5 items-center justify-center rounded bg-[var(--z-tooltip-tag)] px-1 font-mono text-ui-sm text-[var(--z-fg)]">{prefix}</code>
                            <span>{t(key)}</span>
                        </button>
                    ))}
                    <span className="inline-flex items-center gap-2">
                        <span className="flex h-5 w-5 items-center justify-center rounded-full border border-current text-ui-xs">i</span>
                        <span>{t('composer.addMenu.searchHint')}</span>
                    </span>
                </div>
            </ComposerPopover>

            <input ref={photosInputRef} type="file" accept="image/*" multiple tabIndex={-1} aria-hidden="true" className="hidden" onChange={(event) => addFilesFromInput(event.currentTarget, props.onAttachFiles)} />
            <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" tabIndex={-1} aria-hidden="true" className="hidden" onChange={(event) => addFilesFromInput(event.currentTarget, props.onAttachFiles)} />
            <input ref={filesInputRef} type="file" accept="*/*" multiple tabIndex={-1} aria-hidden="true" className="hidden" onChange={(event) => addFilesFromInput(event.currentTarget, props.onAttachFiles)} />
        </>
    )
}

function GitWorkflowIcon() {
    return (
        <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="3" width="6" height="6" rx="1" />
            <rect x="15" y="15" width="6" height="6" rx="1" />
            <path d="M9 6h4a4 4 0 0 1 4 4v5M15 18H9a4 4 0 0 0-4-4V9" />
        </svg>
    )
}