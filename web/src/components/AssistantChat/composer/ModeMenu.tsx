import { useMemo, useRef, type RefObject } from 'react'
import type { CopilotAgentMode, PermissionMode } from '@berry/protocol'
import type { CodexCollaborationMode } from '@/types/api'
import { CheckIcon, HandIcon } from '@/components/icons'
import { NotepadTextIcon, ShieldAlertIcon, ShieldCheckIcon } from '@/components/z/icons'
import { useTranslation } from '@/lib/use-translation'
import { ComposerPopover } from './ComposerPopover'

type PermissionOption = { mode: PermissionMode; label: string; tone?: string }
type ModeOption = { mode: string; label: string }

const MODE_LABEL_KEY: Record<string, string> = {
    default: 'composer.mode.default',
    acceptEdits: 'composer.mode.acceptEdits',
    auto: 'composer.mode.auto',
    plan: 'composer.mode.plan',
    ask: 'composer.mode.ask',
    debug: 'composer.mode.debug',
    autoReview: 'composer.mode.autoReview',
    bypassPermissions: 'composer.mode.bypassPermissions',
    'read-only': 'composer.mode.readOnly',
    'safe-yolo': 'composer.mode.safeYolo',
    yolo: 'composer.mode.yolo',
    'request-review': 'composer.mode.requestReview',
    'always-proceed': 'composer.mode.alwaysProceed',
    interactive: 'composer.mode.copilotInteractive',
    autopilot: 'composer.mode.copilotAutopilot',
}

const MODE_DESC_KEY: Record<string, string> = {
    default: 'composer.mode.desc.default',
    'read-only': 'composer.mode.desc.readOnly',
    plan: 'composer.mode.desc.plan',
    acceptEdits: 'composer.mode.desc.acceptEdits',
    auto: 'composer.mode.desc.auto',
    autoReview: 'composer.mode.desc.autoReview',
    ask: 'composer.mode.desc.ask',
    debug: 'composer.mode.desc.debug',
    bypassPermissions: 'composer.mode.desc.fullAccess',
    yolo: 'composer.mode.desc.fullAccess',
    'always-proceed': 'composer.mode.desc.fullAccess',
    'safe-yolo': 'composer.mode.desc.safeYolo',
    'request-review': 'composer.mode.desc.default',
    interactive: 'composer.mode.desc.copilotInteractive',
    autopilot: 'composer.mode.desc.copilotAutopilot',
}

function modeIcon(mode: string | null | undefined) {
    switch (mode) {
        case 'plan':
            return NotepadTextIcon
        case 'bypassPermissions':
        case 'yolo':
        case 'always-proceed':
            return ShieldAlertIcon
        case 'default':
        case 'ask':
        case 'request-review':
        case undefined:
        case null:
            return HandIcon
        default:
            return ShieldCheckIcon
    }
}

function modeToneClass(mode: string | null | undefined): string {
    switch (mode) {
        case 'bypassPermissions':
        case 'yolo':
        case 'always-proceed':
            return 'text-[var(--z-warning)]'
        case 'plan':
        case 'ask':
        case 'debug':
            return 'text-[var(--z-icon-blue)]'
        default:
            return 'text-[var(--z-fg-subtle)]'
    }
}

/**
 * ZCode-style session mode control (shield trigger + mode popup). Every flavor
 * feeds its own real options; Codex's collaboration plan is the independent
 * checkbox row, Copilot's agent modes stay separate radio rows, and the
 * permission modes remain the flavor's own list.
 */
export function ModeMenu(props: {
    open: boolean
    onOpenChange: (open: boolean) => void
    triggerRef: RefObject<HTMLButtonElement | null>
    controlsDisabled: boolean
    showPermissionSettings: boolean
    permissionMode: PermissionMode | undefined
    permissionModeOptions: PermissionOption[]
    onPermissionChange: (mode: PermissionMode) => void
    showCollaborationSettings: boolean
    collaborationMode: CodexCollaborationMode | undefined
    collaborationModeOptions: ModeOption[]
    onCollaborationChange: (mode: CodexCollaborationMode) => void
    showCopilotAgentModeSettings: boolean
    copilotAgentMode: CopilotAgentMode | undefined
    copilotAgentModeOptions: ModeOption[]
    onCopilotAgentModeChange: (mode: CopilotAgentMode) => void
}) {
    const { t } = useTranslation()
    const popoverAnchorRef = useRef<HTMLButtonElement | null>(null)
    const visible = props.showPermissionSettings || props.showCollaborationSettings || props.showCopilotAgentModeSettings
    if (!visible) return null

    const planChecked = props.showCollaborationSettings
        ? props.collaborationMode === 'plan'
        : props.showCopilotAgentModeSettings
            ? props.copilotAgentMode === 'plan'
            : false
    const currentMode = props.showCollaborationSettings
        ? (props.collaborationMode === 'plan' ? 'plan' : 'default')
        : props.showCopilotAgentModeSettings
            ? (props.copilotAgentMode ?? 'interactive')
            : props.permissionMode
    const labelOf = (mode: string, fallback: string) => {
        const key = MODE_LABEL_KEY[mode]
        return key ? t(key) : fallback
    }
    const descOf = (mode: string, fallback = '') => {
        const key = MODE_DESC_KEY[mode]
        return key ? t(key) : fallback
    }
    const currentLabel = props.showCollaborationSettings
        ? (props.collaborationMode === 'plan' ? t('composer.mode.plan') : t('composer.mode.default'))
        : props.showCopilotAgentModeSettings
            ? labelOf(props.copilotAgentMode ?? 'interactive', props.copilotAgentMode ?? 'Interactive')
            : (() => {
                const option = props.permissionModeOptions.find((entry) => entry.mode === props.permissionMode)
                return option ? labelOf(option.mode, option.label) : t('composer.mode.default')
            })()
    const Icon = modeIcon(currentMode)
    const hasAnyOption = props.permissionModeOptions.length > 0
        || props.collaborationModeOptions.length > 0
        || props.copilotAgentModeOptions.length > 0
    const close = () => props.onOpenChange(false)

    return (
        <>
            <button
                ref={(node) => {
                    props.triggerRef.current = node
                    popoverAnchorRef.current = node
                }}
                type="button"
                data-testid="composer-mode-button"
                aria-label={t('composer.mode.label', { mode: currentLabel })}
                title={t('composer.mode.label', { mode: currentLabel })}
                aria-haspopup="menu"
                aria-expanded={props.open}
                disabled={props.controlsDisabled || !hasAnyOption}
                onClick={() => !props.controlsDisabled && props.onOpenChange(!props.open)}
                className="inline-flex h-7 max-w-[9.5rem] shrink-0 items-center gap-1 rounded-lg px-2 text-ui-base text-[var(--z-fg-subtle)] transition-colors hover:bg-[var(--z-hover)] hover:text-[var(--z-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)] disabled:cursor-not-allowed disabled:opacity-50"
            >
                <Icon className={`h-4 w-4 shrink-0 ${modeToneClass(currentMode)}`} />
                <span className="hidden max-w-24 truncate text-ui-sm font-medium text-[var(--z-fg)] sm:inline">{currentLabel}</span>
            </button>
            <ComposerPopover
                open={props.open}
                onClose={close}
                testId="composer-mode-popup"
                ariaLabel={t('composer.mode.menuLabel')}
                role="menu"
                anchorRefs={[popoverAnchorRef]}
                className="right-0 w-64 max-w-[calc(100vw-1.5rem)] rounded-lg border border-[var(--z-border)] bg-[var(--z-menu)] p-1 text-ui-base text-[var(--z-fg)] shadow-md"
            >
                <div className="flex flex-col gap-0.5">
                    {props.showCollaborationSettings ? (
                        <>
                            <button
                                type="button"
                                role="menuitemcheckbox"
                                aria-checked={planChecked}
                                data-testid="composer-mode-option-plan"
                                disabled={props.controlsDisabled}
                                onClick={() => {
                                    if (props.controlsDisabled) return
                                    props.onCollaborationChange(planChecked ? 'default' : 'plan')
                                    close()
                                }}
                                className="flex min-h-[3.25rem] w-full items-start gap-3 rounded-md px-2 py-2 text-left transition-colors hover:bg-[var(--z-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                <NotepadTextIcon className="mt-0.5 h-4 w-4 shrink-0 text-[var(--z-fg)]" />
                                <span className="min-w-0 flex-1">
                                    <span className="block text-ui-base font-medium text-[var(--z-fg)]">{t('composer.mode.plan')}</span>
                                    <span className="block text-ui-sm text-[var(--z-fg-subtle)]">{descOf('plan')}</span>
                                </span>
                                {planChecked ? <CheckIcon className="mt-0.5 h-4 w-4 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                            </button>
                            <div className="mx-1 my-0.5 h-px bg-[var(--z-border)]" />
                        </>
                    ) : null}

                    {props.showPermissionSettings ? props.permissionModeOptions.map((option) => {
                        const active = props.permissionMode === option.mode
                        const RowIcon = modeIcon(option.mode)
                        const label = labelOf(option.mode, option.label)
                        return (
                            <button
                                key={option.mode}
                                type="button"
                                role="menuitemradio"
                                aria-checked={active}
                                data-testid={`composer-mode-option-${option.mode}`}
                                disabled={props.controlsDisabled}
                                onClick={() => {
                                    if (props.controlsDisabled) return
                                    props.onPermissionChange(option.mode)
                                    close()
                                }}
                                className="flex min-h-[3.25rem] w-full items-start gap-3 rounded-md px-2 py-2 text-left transition-colors hover:bg-[var(--z-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                <RowIcon className={`mt-0.5 h-4 w-4 shrink-0 ${modeToneClass(option.mode)}`} />
                                <span className="min-w-0 flex-1">
                                    <span className="block text-ui-base font-medium text-[var(--z-fg)]">{label}</span>
                                    <span className="block text-ui-sm text-[var(--z-fg-subtle)]">{descOf(option.mode)}</span>
                                </span>
                                {active ? <CheckIcon className="mt-0.5 h-4 w-4 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                            </button>
                        )
                    }) : null}

                    {props.showCopilotAgentModeSettings ? (
                        <>
                            {props.showPermissionSettings ? <div className="mx-1 my-0.5 h-px bg-[var(--z-border)]" /> : null}
                            {props.copilotAgentModeOptions.map((option) => {
                                const active = (props.copilotAgentMode ?? 'interactive') === option.mode
                                const RowIcon = modeIcon(option.mode)
                                return (
                                    <button
                                        key={option.mode}
                                        type="button"
                                        role="menuitemradio"
                                        aria-checked={active}
                                        data-testid={`composer-mode-option-${option.mode}`}
                                        disabled={props.controlsDisabled}
                                        onClick={() => {
                                            if (props.controlsDisabled) return
                                            props.onCopilotAgentModeChange(option.mode as CopilotAgentMode)
                                            close()
                                        }}
                                        className="flex min-h-[3.25rem] w-full items-start gap-3 rounded-md px-2 py-2 text-left transition-colors hover:bg-[var(--z-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                                    >
                                        <RowIcon className={`mt-0.5 h-4 w-4 shrink-0 ${modeToneClass(option.mode)}`} />
                                        <span className="min-w-0 flex-1">
                                            <span className="block text-ui-base font-medium text-[var(--z-fg)]">
                                                {labelOf(option.mode, option.label)}
                                            </span>
                                            <span className="block text-ui-sm text-[var(--z-fg-subtle)]">{descOf(option.mode)}</span>
                                        </span>
                                        {active ? <CheckIcon className="mt-0.5 h-4 w-4 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                                    </button>
                                )
                            })}
                        </>
                    ) : null}
                </div>
            </ComposerPopover>
        </>
    )
}