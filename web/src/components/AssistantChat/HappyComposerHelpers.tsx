import {
    getCodexCollaborationModeOptions,
    getCopilotAgentModeOptions,
    getPermissionModeOptionsForFlavor,
    type CopilotAgentMode
} from '@berry/protocol'
import { ComposerPrimitive, useAui, useAuiState } from '@assistant-ui/react'
import { flushTapSync } from '@assistant-ui/tap'
import {
    type ChangeEvent as ReactChangeEvent,
    type ClipboardEvent as ReactClipboardEvent,
    type FormEvent as ReactFormEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type MutableRefObject,
    type SyntheticEvent as ReactSyntheticEvent,
    Fragment,
    useCallback,
    useEffect,
    useImperativeHandle,
    useMemo,
    useRef,
    useState, useSyncExternalStore } from 'react'
import { useNarrowViewport } from '@/hooks/useNarrowViewport'
import { isDictateHotkeyBlockedTarget, shouldInvokeComposerDictateShortcut } from '@/lib/composerDictateShortcut'
import { useChatShortcuts } from '@/hooks/useChatShortcuts'
import { formatChatShortcut, isChatShortcutEvent, isGlobalChatShortcutInScope, matchesChatShortcut } from '@/lib/chatShortcuts'
import { isRichComposerMentionsEnabled, resolveComposerPlaceholderKey } from '@/lib/composerSegments'
import { dictationDirectSendEligible, sendVoiceMessage } from '@/lib/dictationSend'
import { outboxIsFull, subscribeSendOutbox } from '@/lib/sendOutbox'
import type { SessionMentionResolveResult } from '@/components/AssistantChat/RichComposerInput'
import {
    RichComposerInput,
    type RichComposerInputHandle,
} from '@/components/AssistantChat/RichComposerInput'
import { useFue } from '@/lib/use-fue'
import { FueCallout, FueDot } from '@/components/Fue'
import type { AgentState, CodexCollaborationMode, PermissionMode, PiModelSummary } from '@/types/api'
import type { SuggestionHandler, Suggestion } from '@/hooks/useActiveSuggestions'
import type { ConversationStatus } from '@/realtime/types'
import { useActiveWord } from '@/hooks/useActiveWord'
import { useActiveSuggestions } from '@/hooks/useActiveSuggestions'
import { applySuggestion } from '@/utils/applySuggestion'
import { usePlatform } from '@/hooks/usePlatform'
import { usePWAInstall } from '@/hooks/usePWAInstall'
import { supportsEffort, supportsModelChange, usesModelReasoningEffort, PI_THINKING_LEVEL_LABELS } from '@berry/protocol'
import type { PiThinkingLevel } from '@berry/protocol'
import { markSkillUsed } from '@/lib/recent-skills'
import { useComposerDraft } from '@/hooks/useComposerDraft'
import type { AttachmentDraftInput } from '@/lib/composer-attachment-drafts'
import { persistInactiveComposerAttachments, setComposerDraftSnapshot, updateComposerDraftTextSnapshot, attachmentDraftRevision, resetInactiveComposerAttachmentVisibility } from '@/lib/composer-draft-transfer'
import { useComposerEnterBehavior } from '@/hooks/useComposerEnterBehavior'
import { FloatingOverlay } from '@/components/ChatInput/FloatingOverlay'
import { Autocomplete } from '@/components/ChatInput/Autocomplete'
import { StatusBar, type StatusBarInputTranslation } from '@/components/AssistantChat/StatusBar'
import {
    ComposerButtons,
    UnifiedButton,
    isComposerPrimaryFillHeight,
} from '@/components/AssistantChat/ComposerButtons'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import { SortableComposerAttachments } from '@/components/AssistantChat/SortableComposerAttachments'
import { ComposerParkingContext } from '@/components/AssistantChat/composerParkingContext'
import type { ScratchlistParkResult } from '@/lib/scratchlistAttachmentFlow'
import { getCursorReasoningOptions } from '@/lib/cursorModelOptions'
import { useTranslation } from '@/lib/use-translation'
import { filterModelOptions, getModelOptionsForFlavor, getNextModelForFlavor, unreachableModelGroups } from './modelOptions'
import type { ModelOption } from './modelOptions'
import { getClaudeComposerEffortOptions } from './claudeEffortOptions'
import { getCodexComposerReasoningEffortOptions } from './codexReasoningEffortOptions'
import { getDisplayedCodexServiceTier } from './codexFastMode'
import { getPiThinkingLevelOptions, getHighestThinkingLevel, isThinkingLevelSupported } from './piThinkingLevelOptions'
import { groupModelsByProvider } from './piModelGroups'
import type { ApiClient } from '@/api/client'
import { useVoiceInputPreferences } from '@/hooks/useVoiceInputPreferences'
import { useDictation } from '@/hooks/useDictation'
import { resolveMessageDeliveryMode, type ComposerSendIntent } from '@/lib/messageDelivery'
import type { CreateSessionTaskRequest, MessageDeliveryMode } from '@berry/protocol'
import { moveAttachmentId, orderItemsById, reconcileAttachmentOrder, replaceAttachmentId, type AttachmentDropPosition } from '@/lib/attachmentOrder'
import type { AttachmentRetryHandler } from './AttachmentItem'
import { highestEffortLevel } from '@berry/protocol'


export interface TextInputState {
    text: string
    selection: { start: number; end: number }
}

export function getComposerEscapeAction(input: {
    hasSuggestions: boolean
    showSettings?: boolean
    threadIsRunning: boolean
    isExpanded: boolean
}): 'dismissSettings' | 'clearSuggestions' | 'abort' | 'collapse' | null {
    if (input.showSettings) return 'dismissSettings'
    if (input.hasSuggestions) return 'clearSuggestions'
    if (input.threadIsRunning) return 'abort'
    if (input.isExpanded) return 'collapse'
    return null
}

/**
 * One rejected send.  `id` is bumped per failure so two failures with the
 * same `text` still trigger a fresh restore (the dedupe key is the id, not
 * the text).
 *
 * - `text` is the original input that should be put back into the composer.
 * - `message` is the user-facing error string we render inline.
 * - `scheduledAt` is the absolute epoch-ms the rejected send was bound for,
 *   or null for an immediate send.  When non-null, the composer also
 *   restores the schedule via `onSchedule` so the operator can edit and
 *   retry without silently downgrading a scheduled send to immediate.
 * - `action` is an optional recovery affordance rendered as a button next
 *   to the message.  Used by the inactive-session branch (#918) to expose
 *   a one-click Reopen.  Other failure modes (5xx, network, generic 4xx)
 *   leave this null and only render the message.
 *
 * Owned by the route component (`router.tsx`); the composer is a pure
 * consumer that:
 *  1. restores the text once per `id` via `api.composer().setText`,
 *  2. restores the schedule (if any) via `onSchedule`, and
 *  3. shows a red ring + inline message until the user types or sends.
 */
export type ComposerSendError = {
    id: number
    text: string
    message: string
    scheduledAt: number | null
    /** False for guards that reject before the underlying message mutation starts. */
    mutationStarted: boolean
    /** Wire mode retained for retry/error provenance; composer rendering is mode-agnostic. */
    deliveryMode?: MessageDeliveryMode
    /** True once the user has retried; retain UI but never restore this id again. */
    restoreSuppressed: boolean
    /** The local id of the row that went up for this send, when one did (see `onSendErrorNotRestored`). */
    localId?: string | null
    action?: {
        label: string
        onClick: () => void
        pending?: boolean
    } | null
}

type RichComposerBridgeApi = {
    composer: () => {
        setText: (text: string) => void
    }
}

/**
 * The custom rich contenteditable must follow ComposerPrimitive.Input's
 * synchronous composer-write contract. Kept separate so its callback identity
 * is stable across unrelated HappyComposer renders and directly testable.
 */
export function useRichComposerBridge(
    api: RichComposerBridgeApi,
    setInputState: (state: TextInputState) => void,
    sendError: ComposerSendError | null,
    onClearSendError?: () => void,
    onUserEdit?: () => void,
) {
    const onValueChange = useCallback((text: string) => {
        flushTapSync(() => {
            api.composer().setText(text)
        })
    }, [api])

    const onMirrorChange = useCallback((state: TextInputState) => {
        setInputState(state)
    }, [setInputState])

    const onEdit = useCallback(() => {
        onUserEdit?.()
        if (sendError && onClearSendError) onClearSendError()
    }, [sendError, onClearSendError, onUserEdit])

    return { onValueChange, onMirrorChange, onEdit }
}

export const defaultSuggestionHandler = async (): Promise<Suggestion[]> => []

/** True when composer text/attachment ids match a pre-park snapshot. */
export function composerParkSnapshotUnchanged(
    snapshot: { text: string; attachments: readonly { id: string }[] },
    current: { text: string; attachments: readonly { id: string }[] },
): boolean {
    return current.text === snapshot.text
        && current.attachments.length === snapshot.attachments.length
        && current.attachments.every(
            (attachment, index) => attachment.id === snapshot.attachments[index]?.id,
        )
}

/**
 * Prefer session `selectedModelVariant` only when it is still among the rows
 * currently shown. After a multi-variant base switch, session state can lag
 * while `cursorDrillDownDefaultVariant` already points at the new base's
 * default — stale variants must not win highlight.
 */
export function resolveVisibleModelEffortSelectedValue(args: {
    options: ReadonlyArray<{ value: string }> | null | undefined
    selectedModelVariant?: string | null
    cursorDrillDownDefaultVariant?: string | null
    model?: string | null
}): string | null | undefined {
    const {
        options,
        selectedModelVariant,
        cursorDrillDownDefaultVariant,
        model
    } = args
    const selectedVisibleVariant = options?.some((option) => option.value === selectedModelVariant)
        ? selectedModelVariant
        : null
    return selectedVisibleVariant ?? cursorDrillDownDefaultVariant ?? model
}

export function getNextEffortOption<T extends { value: string | null }>(
    options: readonly T[], current: string | null | undefined, action: 'cycle' | 'decrease' | 'increase',
): T | undefined {
    const levels = action === 'cycle' ? options : options.filter((option) => option.value !== null)
    if (levels.length < 2) return undefined
    const currentIndex = levels.findIndex((option) => option.value === (current ?? null))
    if (action === 'cycle') return levels[(currentIndex + 1) % levels.length]
    // When a provider does not report its default level, choose the explicit limit in the requested direction.
    if (currentIndex < 0) return action === 'decrease' ? levels[0] : levels.at(-1)

    const nextIndex = action === 'decrease' ? currentIndex - 1 : currentIndex + 1
    return levels[nextIndex] ?? levels[currentIndex]
}

export function ModelEffortSettingsSection(props: {
    agentFlavor?: string | null
    options: Array<{ value: string; label: string }>
    selectedValue: string | null | undefined
    controlsDisabled: boolean
    onChange: (value: string) => void
    /** Override the section title (e.g. Cursor base id during nested drill-down). */
    title?: string | null
    /** When set, show a back control above the title (Cursor nested variant drill-down). */
    onBack?: () => void
    backLabel?: string
}) {
    const { t } = useTranslation()
    const {
        agentFlavor,
        options,
        selectedValue,
        controlsDisabled,
        onChange,
        title,
        onBack,
        backLabel
    } = props

    const heading = title
        ?? (agentFlavor === 'cursor' ? t('misc.variant') : t('misc.effort'))

    return (
        <div className="py-2">
            {onBack ? (
                <button
                    type="button"
                    disabled={controlsDisabled}
                    className={`flex w-full items-center px-3 pb-1 text-left text-xs text-[var(--app-hint)] transition-colors ${
                        controlsDisabled
                            ? 'cursor-not-allowed opacity-50'
                            : 'cursor-pointer hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-link)]'
                    }`}
                    onClick={onBack}
                    onMouseDown={(e) => e.preventDefault()}
                    aria-label={backLabel ?? t('misc.backToModelList')}
                >
                    {backLabel ?? t('misc.backToModelList')}
                </button>
            ) : null}
            <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                {heading}
            </div>
            {options.map((option) => {
                const isSelected = selectedValue === option.value
                return (
                    <button
                        key={option.value}
                        type="button"
                        disabled={controlsDisabled}
                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                            controlsDisabled
                                ? 'cursor-not-allowed opacity-50'
                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                        }`}
                        onClick={() => onChange(option.value)}
                        onMouseDown={(e) => e.preventDefault()}
                    >
                        <div
                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                isSelected
                                    ? 'border-[var(--app-link)]'
                                    : 'border-[var(--app-hint)]'
                            }`}
                        >
                            {isSelected && (
                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                            )}
                        </div>
                        <span className={isSelected ? 'text-[var(--app-link)]' : ''}>
                            {option.label}
                        </span>
                    </button>
                )
            })}
        </div>
    )
}

