import type { CopilotAgentMode, PermissionMode } from '@berry/protocol'
import type { CodexCollaborationMode } from '@/types/api'
import { isYoloStylePermissionMode } from '@/lib/permissionModes'

/**
 * Pure builder for the composer's session-mode menu (样式1.0 §5D).
 *
 * The menu is a stack of independent axes, not one flat enumeration:
 *  - Codex: an independent "plan" collaboration checkbox, then the flavor's
 *    permission radio group.
 *  - Copilot: the permission radio group, then the agent-mode radio group
 *    (interactive / plan / autopilot).
 *  - Everyone else: just the flavor's permission radio group (when the flavor
 *    offers `plan` as a permission it appears once, as one of those rows).
 *
 * The model is presentation-only: every item carries the label/description/
 * icon/tone the popup renders, plus the `apply` closure that calls the same
 * existing setter the menu always called.
 */

export type SessionModeIcon = 'hand' | 'shield-check' | 'shield-alert' | 'notepad'
export type SessionModeTone = 'blue' | 'warning' | 'subtle'
export type SessionModeItemKind = 'checkbox' | 'radio'
export type SessionModeGroupId = 'plan' | 'permission' | 'copilot'

export type SessionModePermissionOption = {
    mode: PermissionMode
    label: string
    tone?: string
}

export type SessionModeChoiceOption = {
    mode: string
    label: string
}

export type SessionModeMenuItem = {
    id: string
    group: SessionModeGroupId
    kind: SessionModeItemKind
    mode: string
    label: string
    description: string
    icon: SessionModeIcon
    tone: SessionModeTone
    checked: boolean
    disabled: boolean
    /** Switching to this item needs the secondary confirmation first. */
    confirm: boolean
    apply: () => void
}

export type SessionModeMenuGroup = {
    id: SessionModeGroupId
    kind: SessionModeItemKind
    label: string
    items: SessionModeMenuItem[]
}

export type SessionModeMenuTrigger = {
    mode: string
    label: string
    icon: SessionModeIcon
    tone: SessionModeTone
}

export type SessionModeMenuModel = {
    groups: SessionModeMenuGroup[]
    items: SessionModeMenuItem[]
    trigger: SessionModeMenuTrigger
}

export type BuildSessionModeMenuInput = {
    agentFlavor?: string | null
    permissionMode?: PermissionMode
    permissionModeOptions: ReadonlyArray<SessionModePermissionOption>
    permissionModes?: ReadonlyArray<PermissionMode>
    showPermissionSettings: boolean
    onPermissionChange: (mode: PermissionMode) => void
    collaborationMode?: CodexCollaborationMode
    collaborationModeOptions: ReadonlyArray<SessionModeChoiceOption>
    showCollaborationSettings: boolean
    onCollaborationChange: (mode: CodexCollaborationMode) => void
    copilotAgentMode?: CopilotAgentMode
    copilotAgentModeOptions: ReadonlyArray<SessionModeChoiceOption>
    showCopilotAgentModeSettings: boolean
    onCopilotAgentModeChange: (mode: CopilotAgentMode) => void
    controlsDisabled: boolean
    translate: (key: string) => string
}

const MODE_LABEL_KEYS: Record<string, string> = {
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

const MODE_DESC_KEYS: Record<string, string> = {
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

/** Modes that guard the session (ask first / plan / review): blue shield. */
const GUARDED_MODES: ReadonlySet<string> = new Set([
    'default',
    'ask',
    'request-review',
    'read-only',
    'plan',
    'debug',
    'interactive',
])

export function getSessionModeIcon(mode: string | null | undefined): SessionModeIcon {
    switch (mode) {
        case 'plan':
            return 'notepad'
        case 'bypassPermissions':
        case 'yolo':
        case 'safe-yolo':
        case 'always-proceed':
            return 'shield-alert'
        case 'default':
        case 'ask':
        case 'request-review':
        case 'interactive':
        case undefined:
        case null:
            return 'hand'
        default:
            return 'shield-check'
    }
}

export function getSessionModeTone(mode: string | null | undefined): SessionModeTone {
    if (!mode) return 'subtle'
    if (isYoloStylePermissionMode(mode as PermissionMode)) return 'warning'
    if (GUARDED_MODES.has(mode)) return 'blue'
    return 'subtle'
}

function labelFor(mode: string, fallback: string, translate: (key: string) => string): string {
    const key = MODE_LABEL_KEYS[mode]
    return key ? translate(key) : fallback
}

function descriptionFor(mode: string, translate: (key: string) => string): string {
    const key = MODE_DESC_KEYS[mode]
    return key ? translate(key) : ''
}

function makeTrigger(
    mode: string,
    label: string,
): SessionModeMenuTrigger {
    return {
        mode,
        label,
        icon: getSessionModeIcon(mode),
        tone: getSessionModeTone(mode),
    }
}

function buildTrigger(input: BuildSessionModeMenuInput): SessionModeMenuTrigger {
    const t = input.translate
    const permissionOption = input.showPermissionSettings
        ? input.permissionModeOptions.find((option) => option.mode === input.permissionMode)
        : undefined

    // A YOLO-style permission is the one thing the trigger must never hide
    // behind a neutral collaboration/agent axis: it carries the warning tone.
    if (permissionOption && isYoloStylePermissionMode(permissionOption.mode)) {
        return makeTrigger(
            permissionOption.mode,
            labelFor(permissionOption.mode, permissionOption.label, t),
        )
    }

    if (input.showCollaborationSettings && input.collaborationMode === 'plan') {
        return makeTrigger('plan', t('composer.mode.plan'))
    }

    if (input.showCopilotAgentModeSettings) {
        const agentMode = input.copilotAgentMode ?? 'interactive'
        if (agentMode !== 'interactive') {
            const option = input.copilotAgentModeOptions.find((entry) => entry.mode === agentMode)
            return makeTrigger(agentMode, labelFor(agentMode, option?.label ?? agentMode, t))
        }
    }

    if (permissionOption) {
        return makeTrigger(
            permissionOption.mode,
            labelFor(permissionOption.mode, permissionOption.label, t),
        )
    }

    if (input.showCollaborationSettings) {
        return makeTrigger('default', t('composer.mode.default'))
    }

    if (input.showCopilotAgentModeSettings) {
        const interactive = input.copilotAgentModeOptions.find((entry) => entry.mode === 'interactive')
        return makeTrigger('interactive', labelFor('interactive', interactive?.label ?? 'Interactive', t))
    }

    if (input.showPermissionSettings) {
        return makeTrigger('default', t('composer.mode.default'))
    }

    return makeTrigger('default', t('composer.mode.default'))
}

export function buildSessionModeMenu(input: BuildSessionModeMenuInput): SessionModeMenuModel {
    const t = input.translate
    const groups: SessionModeMenuGroup[] = []

    // 1. Codex collaboration plan: an independent checkbox, not a radio row on
    //    the permission axis. Flavors whose permission list itself contains
    //    `plan` (Claude, Cursor, OpenCode, ...) never reach this branch — their
    //    plan row lives once in the permission group below.
    if (input.showCollaborationSettings && input.collaborationModeOptions.length > 0) {
        const planChecked = input.collaborationMode === 'plan'
        const planItem: SessionModeMenuItem = {
            id: 'plan',
            group: 'plan',
            kind: 'checkbox',
            mode: 'plan',
            label: t('composer.mode.plan'),
            description: descriptionFor('plan', t),
            icon: getSessionModeIcon('plan'),
            tone: getSessionModeTone('plan'),
            checked: planChecked,
            disabled: input.controlsDisabled,
            confirm: false,
            apply: () => input.onCollaborationChange(planChecked ? 'default' : 'plan'),
        }
        groups.push({
            id: 'plan',
            kind: 'checkbox',
            label: t('composer.mode.group.plan'),
            items: [planItem],
        })
    }

    // 2. Permission radio group (the flavor's own, unmodified option list).
    if (input.showPermissionSettings && input.permissionModeOptions.length > 0) {
        const items: SessionModeMenuItem[] = input.permissionModeOptions.map((option) => {
            const checked = input.permissionMode === option.mode
            const yoloStyle = isYoloStylePermissionMode(option.mode)
            return {
                id: option.mode,
                group: 'permission',
                kind: 'radio',
                mode: option.mode,
                label: labelFor(option.mode, option.label, t),
                description: descriptionFor(option.mode, t),
                icon: getSessionModeIcon(option.mode),
                tone: getSessionModeTone(option.mode),
                checked,
                disabled: input.controlsDisabled,
                confirm: yoloStyle && !checked,
                apply: () => input.onPermissionChange(option.mode),
            }
        })
        groups.push({
            id: 'permission',
            kind: 'radio',
            label: t('composer.mode.group.permission'),
            items,
        })
    }

    // 3. Copilot agent mode (interactive / plan / autopilot), independent of
    //    the permission axis above.
    if (input.showCopilotAgentModeSettings && input.copilotAgentModeOptions.length > 0) {
        const active = input.copilotAgentMode ?? 'interactive'
        const items: SessionModeMenuItem[] = input.copilotAgentModeOptions.map((option) => ({
            id: option.mode,
            group: 'copilot',
            kind: 'radio',
            mode: option.mode,
            label: labelFor(option.mode, option.label, t),
            description: descriptionFor(option.mode, t),
            icon: getSessionModeIcon(option.mode),
            tone: getSessionModeTone(option.mode),
            checked: active === option.mode,
            disabled: input.controlsDisabled,
            confirm: false,
            apply: () => input.onCopilotAgentModeChange(option.mode as CopilotAgentMode),
        }))
        groups.push({
            id: 'copilot',
            kind: 'radio',
            label: t('composer.mode.group.copilotAgentMode'),
            items,
        })
    }

    return {
        groups,
        items: groups.flatMap((group) => group.items),
        trigger: buildTrigger(input),
    }
}
