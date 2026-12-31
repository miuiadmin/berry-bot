import {
    Fragment,
    useEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent as ReactKeyboardEvent,
    type RefObject,
} from 'react'
import type { CopilotAgentMode, PermissionMode } from '@berry/protocol'
import type { CodexCollaborationMode } from '@/types/api'
import { CheckIcon, HandIcon } from '@/components/icons'
import { NotepadTextIcon, ShieldAlertIcon, ShieldCheckIcon } from '@/components/z/icons'
import { useTranslation } from '@/lib/use-translation'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import {
    buildSessionModeMenu,
    type SessionModeIcon,
    type SessionModeMenuItem,
    type SessionModeTone,
} from '@/lib/sessionModeMenu'
import { ComposerPopover } from './ComposerPopover'

type PermissionOption = { mode: PermissionMode; label: string; tone?: string }
type ModeOption = { mode: string; label: string }

const TONE_CLASS: Record<SessionModeTone, string> = {
    blue: 'text-[var(--z-icon-blue)]',
    warning: 'text-[var(--z-warning)]',
    subtle: 'text-[var(--z-fg-subtle)]',
}

function ModeIcon({ icon, className }: { icon: SessionModeIcon; className?: string }) {
    switch (icon) {
        case 'notepad':
            return <NotepadTextIcon className={className} />
        case 'shield-alert':
            return <ShieldAlertIcon className={className} />
        case 'shield-check':
            return <ShieldCheckIcon className={className} />
        case 'hand':
        default:
            return <HandIcon className={className} />
    }
}

/**
 * ZCode-style session mode control (mode-icon trigger + mode popup). Every
 * flavor feeds its own real options through `buildSessionModeMenu`; Codex's
 * collaboration plan is the independent checkbox row, Copilot's agent modes
 * stay their own radio group, and the permission modes remain the flavor's
 * own list. Selecting a YOLO-style permission asks first.
 */
export function ModeMenu(props: {
    open: boolean
    onOpenChange: (open: boolean) => void
    triggerRef: RefObject<HTMLButtonElement | null>
    controlsDisabled: boolean
    agentFlavor?: string | null
    showPermissionSettings: boolean
    permissionMode: PermissionMode | undefined
    permissionModeOptions: PermissionOption[]
    permissionModes?: PermissionMode[]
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
    const itemRefs = useRef(new Map<string, HTMLButtonElement>())
    const propsRef = useRef(props)
    propsRef.current = props
    const [activeId, setActiveId] = useState<string | null>(null)
    const [pendingConfirm, setPendingConfirm] = useState<SessionModeMenuItem | null>(null)

    const model = useMemo(() => buildSessionModeMenu({
        agentFlavor: props.agentFlavor,
        permissionMode: props.permissionMode,
        permissionModeOptions: props.permissionModeOptions,
        permissionModes: props.permissionModes,
        showPermissionSettings: props.showPermissionSettings,
        onPermissionChange: props.onPermissionChange,
        collaborationMode: props.collaborationMode,
        collaborationModeOptions: props.collaborationModeOptions,
        showCollaborationSettings: props.showCollaborationSettings,
        onCollaborationChange: props.onCollaborationChange,
        copilotAgentMode: props.copilotAgentMode,
        copilotAgentModeOptions: props.copilotAgentModeOptions,
        showCopilotAgentModeSettings: props.showCopilotAgentModeSettings,
        onCopilotAgentModeChange: props.onCopilotAgentModeChange,
        controlsDisabled: props.controlsDisabled,
        translate: (key) => t(key),
    }), [
        props.agentFlavor,
        props.permissionMode,
        props.permissionModeOptions,
        props.permissionModes,
        props.showPermissionSettings,
        props.onPermissionChange,
        props.collaborationMode,
        props.collaborationModeOptions,
        props.showCollaborationSettings,
        props.onCollaborationChange,
        props.copilotAgentMode,
        props.copilotAgentModeOptions,
        props.showCopilotAgentModeSettings,
        props.onCopilotAgentModeChange,
        props.controlsDisabled,
        t,
    ])

    // Escape closes the popup and puts focus back on the trigger. Registered
    // once on mount (before ComposerPopover's own window listener, which only
    // attaches when the popup opens) so it wins the capture race and can tell
    // an Escape apart from a click outside.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            const current = propsRef.current
            if (!current.open) return
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
            event.preventDefault()
            event.stopImmediatePropagation()
            current.onOpenChange(false)
            current.triggerRef.current?.focus()
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
    }, [])

    const visible = props.showPermissionSettings || props.showCollaborationSettings || props.showCopilotAgentModeSettings
    const items = model.items
    const enabledItems = items.filter((item) => !item.disabled)
    const fallbackFocusId = enabledItems[0]?.id ?? null

    // Focus the checked row (or the first enabled one) whenever the popup opens.
    useEffect(() => {
        if (!props.open) return
        const enabled = model.items.filter((item) => !item.disabled)
        const target = enabled.find((item) => item.checked) ?? enabled[0]
        if (!target) return
        setActiveId(target.id)
        itemRefs.current.get(target.id)?.focus()
        // Only on open: re-running on every render would yank focus back while
        // the user arrows around.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [props.open])

    if (!visible) return null

    const triggerIcon = model.trigger.icon
    const triggerTone = model.trigger.tone
    const currentLabel = model.trigger.label
    const hasAnyOption = items.length > 0

    const focusItem = (item: SessionModeMenuItem) => {
        setActiveId(item.id)
        itemRefs.current.get(item.id)?.focus()
    }

    const activateItem = (item: SessionModeMenuItem) => {
        if (item.disabled) return
        if (item.confirm) {
            props.onOpenChange(false)
            props.triggerRef.current?.focus()
            setPendingConfirm(item)
            return
        }
        item.apply()
        props.onOpenChange(false)
        props.triggerRef.current?.focus()
    }

    const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return
        if (enabledItems.length === 0) return
        const currentIndex = enabledItems.findIndex((item) => item.id === activeId)
        switch (event.key) {
            case 'ArrowDown': {
                event.preventDefault()
                const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % enabledItems.length
                focusItem(enabledItems[nextIndex]!)
                break
            }
            case 'ArrowUp': {
                event.preventDefault()
                const nextIndex = currentIndex < 0
                    ? enabledItems.length - 1
                    : (currentIndex - 1 + enabledItems.length) % enabledItems.length
                focusItem(enabledItems[nextIndex]!)
                break
            }
            case 'Home': {
                event.preventDefault()
                focusItem(enabledItems[0]!)
                break
            }
            case 'End': {
                event.preventDefault()
                focusItem(enabledItems[enabledItems.length - 1]!)
                break
            }
            case 'Enter':
            case ' ':
            case 'Spacebar': {
                event.preventDefault()
                const item = items.find((entry) => entry.id === activeId)
                if (item) activateItem(item)
                break
            }
            default:
                break
        }
    }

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
                onClick={() => {
                    if (props.controlsDisabled) return
                    props.onOpenChange(!props.open)
                }}
                className="inline-flex h-7 max-w-[9.5rem] shrink-0 items-center gap-1 rounded-lg px-2 text-ui-base text-[var(--z-fg-subtle)] transition-colors hover:bg-[var(--z-hover)] hover:text-[var(--z-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)] disabled:cursor-not-allowed disabled:opacity-50"
            >
                <ModeIcon icon={triggerIcon} className={`size-[18px] shrink-0 ${TONE_CLASS[triggerTone]}`} />
                <span className="hidden max-w-24 truncate text-ui-base font-medium text-[var(--z-fg)] sm:inline">{currentLabel}</span>
            </button>
            <ComposerPopover
                open={props.open}
                onClose={() => props.onOpenChange(false)}
                testId="composer-mode-popup"
                ariaLabel={t('composer.mode.menuLabel')}
                role="dialog"
                anchorRefs={[popoverAnchorRef]}
                className="right-0 w-64 max-w-[calc(100vw-1.5rem)] rounded-lg border border-[var(--z-border)] bg-[var(--z-menu)] p-1 text-ui-base text-[var(--z-fg)] shadow-md"
            >
                <div className="flex flex-col gap-0.5" onKeyDown={handleMenuKeyDown}>
                    {model.groups.map((group, groupIndex) => (
                        <Fragment key={group.id}>
                            {groupIndex > 0 ? (
                                <div role="separator" className="mx-1 my-0.5 h-px bg-[var(--z-border)]" />
                            ) : null}
                            <div
                                role={group.kind === 'radio' ? 'radiogroup' : 'group'}
                                aria-label={group.label}
                                className="flex flex-col gap-0.5"
                            >
                                {group.items.map((item) => {
                                    const tabbableId = enabledItems.some((entry) => entry.id === activeId)
                                        ? activeId
                                        : fallbackFocusId
                                    return (
                                        <button
                                            key={item.id}
                                            ref={(node) => {
                                                if (node) itemRefs.current.set(item.id, node)
                                                else itemRefs.current.delete(item.id)
                                            }}
                                            type="button"
                                            role={item.kind === 'checkbox' ? 'checkbox' : 'radio'}
                                            aria-checked={item.checked}
                                            data-testid={`composer-mode-option-${item.id}`}
                                            disabled={item.disabled}
                                            tabIndex={item.disabled ? -1 : (item.id === tabbableId ? 0 : -1)}
                                            onClick={() => activateItem(item)}
                                            onFocus={() => setActiveId(item.id)}
                                            className="flex min-h-13 w-full items-start gap-3 rounded-md px-2 py-2 text-left transition-colors hover:bg-[var(--z-hover)] focus-visible:bg-[var(--z-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)] disabled:cursor-not-allowed disabled:opacity-50"
                                        >
                                            <ModeIcon
                                                icon={item.icon}
                                                className={`mt-0.5 size-[18px] shrink-0 ${TONE_CLASS[item.tone]}`}
                                            />
                                            <span className="min-w-0 flex-1">
                                                <span className="block text-ui-base font-medium text-[var(--z-fg)]">{item.label}</span>
                                                <span className="block text-ui-sm text-[var(--z-fg-subtle)]">{item.description}</span>
                                            </span>
                                            {item.checked ? <CheckIcon className="mt-0.5 h-4 w-4 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                                        </button>
                                    )
                                })}
                            </div>
                        </Fragment>
                    ))}
                </div>
            </ComposerPopover>
            <ConfirmDialog
                isOpen={pendingConfirm !== null}
                onClose={() => setPendingConfirm(null)}
                title={t('composer.mode.yoloConfirm.title', { mode: pendingConfirm?.label ?? '' })}
                description={t('composer.mode.yoloConfirm.description')}
                confirmLabel={t('composer.mode.yoloConfirm.confirm', { mode: pendingConfirm?.label ?? '' })}
                confirmingLabel={t('composer.mode.yoloConfirm.confirming')}
                onConfirm={async () => {
                    pendingConfirm?.apply()
                }}
                isPending={false}
            />
        </>
    )
}
