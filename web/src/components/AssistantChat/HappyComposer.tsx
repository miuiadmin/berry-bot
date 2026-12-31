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
import type { SlashCommand } from '@/types/api'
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

import { useHappyComposerView } from './HappyComposerView'
export * from './HappyComposerHelpers'
import { ModelEffortSettingsSection, composerParkSnapshotUnchanged, defaultSuggestionHandler, getComposerEscapeAction, getNextEffortOption, resolveVisibleModelEffortSelectedValue, useRichComposerBridge, type ComposerSendError, type TextInputState } from './HappyComposerHelpers'

export function HappyComposer(props: {
    sessionId?: string
    focusInputRef?: MutableRefObject<(() => void) | null>
    onUploadDraftSnapshot?: (text: string, attachments: AttachmentDraftInput[]) => void
    canRestoreAttachments?: boolean
    /** False when SessionChat has no attachment adapter for this session. */
    attachmentsEnabled?: boolean
    disabled?: boolean
    isAborting?: boolean
    permissionMode?: PermissionMode
    collaborationMode?: CodexCollaborationMode
    copilotAgentMode?: CopilotAgentMode
    model?: string | null
    modelReasoningEffort?: string | null
    defaultModelReasoningEffort?: string | null
    effort?: string | null
    active?: boolean
    /** The session is being restored: the status bar says so instead of "offline". */
    resuming?: boolean
    allowSendWhenInactive?: boolean
    thinking?: boolean
    /** The session already has conversation history (follow-up placeholder). */
    hasMessages?: boolean
    agentState?: AgentState | null
    onPendingRequestClick?: (requestId: string) => void
    /** Quick toggle for hub input translation; omitted when the hub has no provider. */
    inputTranslation?: StatusBarInputTranslation
    contextSize?: number
    contextCacheRead?: number
    contextInputTokens?: number
    contextCacheCreation?: number
    contextWindow?: number | null
    /** Model for the context-window heuristic; see StatusBar.contextModel. */
    contextModel?: string | null
    controlledByUser?: boolean
    agentFlavor?: string | null
    /** Session machine, for the plan-quota readout in the status bar. */
    machineId?: string | null
    availableModelOptions?: ModelOption[]
    /** Opens the hub's model catalog (the tick list) from the picker's "Show more models…" row. */
    onShowMoreModels?: () => void
    /** Full Pi model data with thinkingLevelMap for provider grouping + thinking level filtering */
    piModels?: PiModelSummary[]
    /** Pi: provider-qualified selected model from metadata (survives reload;
     *  disambiguates when two providers share a modelId). */
    piSelectedModel?: { provider: string; modelId: string } | null
    availableModelReasoningEffortOptions?: Array<{ value: string; name?: string }>
    availableEffortOptions?: Array<{ value: string; name?: string }>
    /** Cursor: selected base model key (not wire id). */
    selectedModelBase?: string | null
    /** Cursor: selected variant sku/wire for highlight when session stores an ACP wire id. */
    selectedModelVariant?: string | null
    /** Cursor: effort/variant wire ids for the selected base model. */
    modelEffortOptions?: Array<{ value: string; label: string }>
    /** Cursor: variant rows for a base key (used for in-place drill-down before parent re-renders). */
    resolveModelVariantsForBase?: (baseKey: string) => readonly { value: string; label: string }[]
    onCollaborationModeChange?: (mode: CodexCollaborationMode) => void
    onCopilotAgentModeChange?: (mode: CopilotAgentMode) => void
    onPermissionModeChange?: (mode: PermissionMode) => void
    onModelChange?: (model: { provider: string; modelId: string } | string | null) => void
    /** Cursor: effort/variant wire id (separate from base model change). */
    onModelEffortChange?: (wireId: string | null) => void
    onModelReasoningEffortChange?: (modelReasoningEffort: string | null) => void
    onEffortChange?: (effort: string | null) => void
    /** The reader already chose an effort (even Default) for this session. */
    effortExplicit?: boolean
    /** Codex Fast mode (service tier): current value ('fast' or null/standard). */
    serviceTier?: string | null
    /** When provided, a Fast-mode toggle renders (Codex GPT-5.5 / GPT-5.4 only). */
    onServiceTierChange?: (serviceTier: string | null) => void
    onSwitchToRemote?: () => void
    onTerminal?: () => void
    terminalUnsupported?: boolean
    autocompletePrefixes?: string[]
    autocompleteSuggestions?: SuggestionHandler
    availableSlashCommands?: readonly SlashCommand[]
    // Voice assistant props
    voiceStatus?: ConversationStatus
    voiceMicMuted?: boolean
    onVoiceToggle?: () => void
    onVoiceMicToggle?: () => void
    voiceTranscriptionApi?: ApiClient
    /**
     * Resolves the target session for a voice dictation direct-send (same
     * contract as `useSendMessage`'s `resolveSessionId`): an inactive
     * session must be resumed before the message POST, otherwise the hub
     * rejects it with 409 `session_inactive`. Captured at send time and
     * applied after transcription completes, so the send survives
     * navigation while the recording is being processed. When provided,
     * direct voice sends are allowed on inactive sessions (they resume
     * first instead of being downgraded to a plain stop).
     */
    resolveSessionIdForVoice?: (sessionId: string) => Promise<{ sessionId: string; resumed: boolean }>
    /**
     * Called when the voice direct-send resumed an inactive session and
     * the message was delivered to the resumed session id, so the caller
     * can navigate/seed the live session (mirrors `onSessionResolved`).
     */
    onVoiceSessionResolved?: (sessionId: string) => void
    // Schedule props (lifted from internal state when provided)
    pendingSchedule?: PendingSchedule | null
    onSchedule?: (pending: PendingSchedule) => void
    onClearSchedule?: () => void
    /**
     * Lets the clock panel create repeat / queue tasks. The composer's own
     * text is offered as a repeat task's message and is cleared when it
     * becomes one.
     */
    createSessionTask?: (request: CreateSessionTaskRequest) => Promise<void>
    /**
     * The hub, for the clock panel's History: the runs of the session's tasks.
     * Given with a session id, it is where the panel reads them, as the task bar does.
     */
    api?: ApiClient | null
    // Scratchlist drawer props - SessionChat owns the state. Threaded
    // straight through to ComposerButtons. When undefined, the toggle
    // button doesn't render (back-compat for any other consumer).
    scratchlistMode?: boolean
    scratchlistCount?: number
    onScratchlistToggle?: () => void
    /**
     * Prepare a scratchlist park (migrate only). Caller validates the
     * composer snapshot, then commit()/abort()/beforeClear().
     */
    onParkScratchlist?: (
        text: string,
        pending: readonly import('@assistant-ui/react').Attachment[],
    ) => Promise<ScratchlistParkResult>
    /** Parent disables DragDropZone / scratchlist promote while park is in flight. */
    onScratchlistParkingChange?: (parking: boolean) => void
    /** SessionChat binds Ctrl/Cmd+Shift+D; HappyComposer registers the effective voice toggle. */
    dictateHotkeyRef?: MutableRefObject<(() => void) | null>
    // Set when the most recent send failed (4xx/5xx/network).  The composer
    // restores the original text once per `sendError.id` and renders an
    // inline error affordance until the user dismisses or starts editing.
    sendError?: ComposerSendError | null
    onClearSendError?: () => void
    onSuppressSendErrorRestore?: (id: number) => void
    /**
     * The composer cannot put a failed send's text back — it holds a draft, or the user has
     * moved on — so the error is dropped instead of the draft. Whoever sent it is told here, and
     * keeps the message as a failed row rather than losing it with the error.
     */
    onSendErrorNotRestored?: (sendError: ComposerSendError) => void
    /**
     * The composer is seen to hold the text of a failed send that was put back into it — and its
     * draft with it, which is written in the same pass. Whoever sent it is told here, and stops
     * carrying the message as one that might have to be brought back.
     */
    onSendErrorRestored?: (sendError: ComposerSendError) => void
    /**
     * The page already carries as many unsent sends as it keeps (lib/sendOutbox): one more could
     * only be carried by letting the oldest go. It is refused here, before the editor lets it go —
     * the message stays in the composer — and whoever listens is told, to say why.
     */
    onSendRefused?: (reason: 'outbox-full') => void
    /**
     * Resume/handoff path for inactive drafts that only exist in IndexedDB
     * (no visible text/attachments for assistant-ui to append).
     */
    onResumeStoredDraft?: () => void | Promise<void>
    /**
     * One-shot intent bridge consumed by useHappyRuntime's onNew callback.
     * SessionChat owns this ref so the composer never retains an explicit
     * queue request after a scratchlist/scheduled/failed early path.
     */
    pendingSendIntentRef?: MutableRefObject<ComposerSendIntent>
    /** Shared order ref consumed by useHappyRuntime when the message is sent. */
    attachmentOrderRef?: MutableRefObject<string[]>
    /** Chip hover / aria-label resolver (SessionChat → useSessions). */
    resolveSessionMentionTooltip?: (id: string, title: string) => SessionMentionResolveResult
}) {
    const { t } = useTranslation()
    const {
        sessionId,
        disabled = false,
        permissionMode: rawPermissionMode,
        collaborationMode: rawCollaborationMode,
        copilotAgentMode: rawCopilotAgentMode,
        model: rawModel,
        modelReasoningEffort: rawModelReasoningEffort,
        defaultModelReasoningEffort,
        effort: rawEffort,
        effortExplicit = false,
        active = true,
        resuming = false,
        allowSendWhenInactive = false,
        thinking = false,
        hasMessages = false,
        agentState,
        onPendingRequestClick,
        inputTranslation,
        contextSize,
        contextCacheRead,
        contextInputTokens,
        contextCacheCreation,
        contextWindow,
        contextModel,
        controlledByUser = false,
        agentFlavor,
        machineId,
        availableModelOptions,
        piModels,
        piSelectedModel,
        availableModelReasoningEffortOptions,
        availableEffortOptions,
        selectedModelBase,
        selectedModelVariant,
        modelEffortOptions,
        resolveModelVariantsForBase,
        onCollaborationModeChange,
        onCopilotAgentModeChange,
        onPermissionModeChange,
        onModelChange,
        onModelEffortChange,
        onModelReasoningEffortChange,
        onEffortChange,
        serviceTier: rawServiceTier,
        onServiceTierChange,
        onSwitchToRemote,
        onTerminal,
        terminalUnsupported = false,
        autocompletePrefixes = ['@', '/', '$'],
        autocompleteSuggestions = defaultSuggestionHandler,
        availableSlashCommands = [],
        voiceStatus = 'disconnected',
        voiceMicMuted = false,
        onVoiceToggle,
        onVoiceMicToggle,
        pendingSchedule: pendingScheduleProp,
        onSchedule: onScheduleProp,
        onClearSchedule: onClearScheduleProp,
        sendError = null,
        onClearSendError,
        onSuppressSendErrorRestore,
        onSendErrorNotRestored,
        onSendErrorRestored,
        onSendRefused,
        pendingSendIntentRef,
        attachmentOrderRef: externalAttachmentOrderRef,
        resolveSessionMentionTooltip,
        onShowMoreModels,
    } = props

    // Use ?? so missing values fall back to default (destructuring defaults only handle undefined)
    const permissionMode = rawPermissionMode ?? 'default'
    const collaborationMode = rawCollaborationMode ?? 'default'
    const copilotAgentMode = rawCopilotAgentMode ?? 'interactive'
    const model = rawModel ?? null
    const modelReasoningEffort = rawModelReasoningEffort ?? null
    const effort = rawEffort ?? null
    const serviceTier = rawServiceTier ?? null
    const displayedServiceTier = getDisplayedCodexServiceTier(serviceTier)

    const api = useAui()
    const { composerEnterBehavior } = useComposerEnterBehavior()
    const shortcuts = useChatShortcuts()
    const composerText = useAuiState((s) => s.composer.text)
    const attachments = useAuiState((s) => s.composer.attachments)
    const localAttachmentOrderRef = useRef<string[]>([])
    const attachmentOrderRef = externalAttachmentOrderRef ?? localAttachmentOrderRef
    const retryingAttachmentIdsRef = useRef<Set<string>>(new Set())
    const attachmentIds = useMemo(
        () => attachments.map((attachment) => attachment.id),
        [attachments],
    )
    const orderedAttachmentIds = reconcileAttachmentOrder(attachmentOrderRef.current, attachmentIds)
    attachmentOrderRef.current = orderedAttachmentIds
    const [, setAttachmentOrderRevision] = useState(0)
    const handleAttachmentReorder = useCallback((activeId: string, targetId: string, position: AttachmentDropPosition) => {
        const currentOrder = reconcileAttachmentOrder(attachmentOrderRef.current, attachmentIds)
        const nextOrder = moveAttachmentId(currentOrder, activeId, targetId, position)
        if (nextOrder.every((id, index) => id === currentOrder[index])) return
        attachmentOrderRef.current = nextOrder
        setAttachmentOrderRevision((revision) => revision + 1)
    }, [attachmentIds, attachmentOrderRef])
    const handleAttachmentRetry = useCallback<AttachmentRetryHandler>((originalId, retryId, originalIndex) => {
        const currentIndex = attachmentOrderRef.current.indexOf(originalId)
        attachmentOrderRef.current = replaceAttachmentId(
            attachmentOrderRef.current,
            originalId,
            retryId,
            currentIndex >= 0 ? currentIndex : originalIndex,
        )
        setAttachmentOrderRevision((revision) => revision + 1)
    }, [attachmentOrderRef])
    const orderedAttachments = orderItemsById(attachments, orderedAttachmentIds)
    const threadIsRunning = useAuiState((s) => s.thread.isRunning)
    const threadIsDisabled = useAuiState((s) => s.thread.isDisabled)
    const composerTextRef = useRef(composerText)
    composerTextRef.current = composerText
    const getCurrentComposerText = useCallback(() => composerTextRef.current, [])
    const setComposerText = useCallback((text: string) => api.composer().setText(text), [api])
    const voiceInput = useVoiceInputPreferences(props.voiceTranscriptionApi ?? null)
    const dictationConfig = useMemo(() => ({
        api: props.voiceTranscriptionApi ?? null,
        provider: voiceInput.provider,
        mode: voiceInput.transcriptionMode,
        getCurrentText: getCurrentComposerText,
        onTextChange: setComposerText,
        sendMessage: async (sessionId: string, text: string, deliveryMode?: MessageDeliveryMode) => {
            if (props.voiceTranscriptionApi) {
                await sendVoiceMessage(props.voiceTranscriptionApi, sessionId, text, deliveryMode)
            }
        }
    }), [
        props.voiceTranscriptionApi,
        voiceInput.provider,
        voiceInput.transcriptionMode,
        getCurrentComposerText,
        setComposerText
    ])
    const dictation = useDictation(dictationConfig)
    const dictationActive = voiceInput.voiceMode === 'dictation'
    let voiceLabel: string | undefined
    if (dictationActive) {
        const label = t('composer.dictate')
        voiceLabel = shortcuts.dictation
            ? t('composer.labelWithShortcut', { label, shortcut: formatChatShortcut(shortcuts.dictation) })
            : label
    }
    const effectiveVoiceStatus = dictationActive ? dictation.status : voiceStatus
    const handleDictationToggle = useCallback(async () => {
        await dictation.toggle()
    }, [dictation])


    const effectiveVoiceToggle = dictationActive
        ? (dictation.supported ? handleDictationToggle : undefined)
        : onVoiceToggle
    const previousVoiceModeRef = useRef(voiceInput.voiceMode)
    useEffect(() => {
        if (previousVoiceModeRef.current === voiceInput.voiceMode) return
        previousVoiceModeRef.current = voiceInput.voiceMode
        if (dictationActive && (voiceStatus === 'connected' || voiceStatus === 'connecting')) {
            onVoiceToggle?.()
        } else if (!dictationActive && (dictation.status === 'connected' || dictation.status === 'connecting')) {
            void dictation.toggle()
        }
    }, [dictationActive, voiceInput.voiceMode, voiceStatus, onVoiceToggle, dictation.status, dictation.toggle])

    const [isParkingScratchlist, setIsParkingScratchlist] = useState(false)
    const parkInFlightRef = useRef(false)
    const onScratchlistParkingChange = props.onScratchlistParkingChange

    useEffect(() => {
        onScratchlistParkingChange?.(isParkingScratchlist)
    }, [isParkingScratchlist, onScratchlistParkingChange])

    const configurationControlsDisabled = (!active && !allowSendWhenInactive) || isParkingScratchlist
    const controlsDisabled = disabled || threadIsDisabled || configurationControlsDisabled
    const trimmed = composerText.trim()
    const hasText = trimmed.length > 0
    const hasAttachments = attachments.length > 0
    const attachmentsReady = !hasAttachments || attachments.every((attachment) => {
        if (attachment.status.type === 'complete') {
            return true
        }
        if (attachment.status.type !== 'requires-action') {
            return false
        }
        const path = (attachment as { path?: string }).path
        return typeof path === 'string' && path.length > 0
    })

    const [inputState, setInputState] = useState<TextInputState>({
        text: '',
        selection: { start: 0, end: 0 }
    })
    const [isExpanded, setIsExpanded] = useState(false)
    const [showSettings, setShowSettings] = useState(false)
    // Anchored settings sheet: the model/effort value buttons open only their
    // own section; the gear (null) opens the full sheet.
    const [settingsSection, setSettingsSection] = useState<'model' | 'effort' | null>(null)
    // What is typed into the model list's filter, and the gateways whose rows were opened or closed by hand.
    // All of it lasts as long as the sheet is open.
    const [modelFilter, setModelFilter] = useState('')
    const [gatewaysOpened, setGatewaysOpened] = useState<ReadonlySet<string>>(() => new Set())
    const [gatewaysClosed, setGatewaysClosed] = useState<ReadonlySet<string>>(() => new Set())
    const isAborting = props.isAborting ?? false
    const [isSwitching, setIsSwitching] = useState(false)
    const [showContinueHint, setShowContinueHint] = useState(false)
    // pendingSchedule is controlled externally when onSchedule prop is provided; otherwise local state
    const [pendingScheduleLocal, setPendingScheduleLocal] = useState<PendingSchedule | null>(null)
    const isControlled = onScheduleProp !== undefined
    const pendingSchedule = isControlled ? (pendingScheduleProp ?? null) : pendingScheduleLocal
    const setPendingSchedule = isControlled ? onScheduleProp : setPendingScheduleLocal

    const textareaRef = useRef<HTMLTextAreaElement>(null)
    const richInputRef = useRef<RichComposerInputHandle>(null)
    const richComposerFueAnchorRef = useRef<HTMLDivElement>(null)
    const settingsButtonRef = useRef<HTMLButtonElement>(null)
    const modelValueButtonRef = useRef<HTMLButtonElement>(null)
    const effortValueButtonRef = useRef<HTMLButtonElement>(null)
    const settingsOverlayRef = useRef<HTMLDivElement>(null)
    // `composer.text === ''` alone is not enough to identify the empty state
    // created by a send. A user can type and delete a fresh draft before the
    // failed mutation reports back. Keep monotonic interaction generations so
    // history still wins over a visually identical empty composer.
    const userEditGenerationRef = useRef(0)
    const userScheduleGenerationRef = useRef(0)
    const userAttachmentGenerationRef = useRef(0)
    const observedAttachmentIdsRef = useRef(new Set(attachments.map((attachment) => attachment.id)))
    const sendRestoreGuardRef = useRef<{
        userEditGeneration: number
        userScheduleGeneration: number
        userAttachmentGeneration: number
    } | null>(null)
    // Kill-switch only (?richMentions=0 / localStorage=0 / VITE=false). Mount-time
    // read — hard reload required, so no per-keystroke localStorage/URL parse.
    const [richMentionsEnabled] = useState(() => isRichComposerMentionsEnabled())
    const {
        status: richComposerFueStatus,
        engage: engageRichComposerFue,
        dismiss: dismissRichComposerFue,
    } = useFue('rich-composer-mentions')
    const prevControlledByUser = useRef(controlledByUser)

    // Composer itself is the affordance: open the FUE callout once the rich
    // path is live. Relying on DOM focus alone is flaky (programmatic
    // autofocus / Playwright headless often skip the focus event).
    useEffect(() => {
        if (!richMentionsEnabled) return
        engageRichComposerFue()
    }, [richMentionsEnabled, engageRichComposerFue])

    const recordUserEdit = useCallback(() => {
        userEditGenerationRef.current += 1
    }, [])

    const handleUserEdit = useCallback(() => {
        recordUserEdit()
        // Editing the restored text is the operator's "I'm handling it"
        // signal -- drop the inline error so the affordance doesn't shout
        // at them while they fix the message.
        if (sendError && onClearSendError) {
            onClearSendError()
        }
    }, [recordUserEdit, sendError, onClearSendError])

    const {
        onValueChange: handleRichValueChange,
        onMirrorChange: handleRichMirrorChange,
        onEdit: handleRichEdit,
    } = useRichComposerBridge(api, setInputState, sendError, onClearSendError, recordUserEdit)

    const attachmentDrafts = orderedAttachments.flatMap((attachment) => {
        if (!attachment.file) return []
        const upload = attachment as typeof attachment & { path?: string; previewUrl?: string; uploadSessionId?: string }
        return [{
            id: attachment.id,
            file: attachment.file,
            path: upload.path,
            previewUrl: upload.previewUrl,
            uploadSessionId: upload.uploadSessionId,
        }]
    })
    const attachmentRevision = attachmentDraftRevision(attachmentDrafts)
    const latestComposerTextRef = useRef(composerText)
    latestComposerTextRef.current = composerText
    const attachmentDraftsRef = useRef(attachmentDrafts)
    attachmentDraftsRef.current = attachmentDrafts
    const draftHydration = useComposerDraft(
        sessionId,
        composerText,
        attachmentDrafts,
        props.canRestoreAttachments ?? active,
        (text) => api.composer().setText(text),
        (file) => api.composer().addAttachment(file),
    )
    const canHydrateAttachments = props.canRestoreAttachments ?? active
    const hiddenAttachmentStatePending =
        !canHydrateAttachments
        && (draftHydration.sessionId !== sessionId || !draftHydration.complete)
    const hasHiddenAttachments =
        !canHydrateAttachments && draftHydration.hasStoredAttachments
    const hasAnyAttachments = hasAttachments || hasHiddenAttachments
    const blocksScheduling =
        hasAttachments || hasHiddenAttachments || hiddenAttachmentStatePending
    // Mirrors handleSend's dictation branch (see dictationDirectSendEligible):
    // the dictation Send button must only appear when clicking it will actually
    // run the session-bound stopAndSend path. With attachments (visible or
    // hidden persisted) / a pending schedule / scratchlist mode handleSend
    // falls back to dictation.toggle() (stop + transcribe), so a visible
    // "Send" control would be misleading.
    const dictationCanDirectSend = dictationActive
        && dictationDirectSendEligible({
            active,
            resolveSessionIdAvailable: props.resolveSessionIdForVoice !== undefined,
            blocksScheduling,
            pendingSchedule,
            scratchlistMode: props.scratchlistMode ?? false,
        })
    const canSend = (hasText || hasAnyAttachments) && attachmentsReady && !controlsDisabled
    // Whether this page can carry another send (lib/sendOutbox): read here, so that a send is refused before it leaves.
    const outboxFull = useSyncExternalStore(subscribeSendOutbox, outboxIsFull, () => false)

    useEffect(() => {
        if (!sessionId) return
        const canHydrateAttachments = props.canRestoreAttachments ?? active
        if (canHydrateAttachments) return
        // A remount starts with an empty visible list by design; do not treat
        // previously persisted failed-resume picks as operator removals.
        resetInactiveComposerAttachmentVisibility(sessionId)
    }, [active, props.canRestoreAttachments, sessionId])

    useEffect(() => {
        if (draftHydration.sessionId !== sessionId || !draftHydration.complete || !sessionId) return
        // Inactive sessions do not restore stored attachments into the adapter.
        // Keep IndexedDB intact when nothing new is visible; when the user did
        // pick files (even if resume failed), merge them into storage so reopen
        // does not drop them.
        const canHydrateAttachments = props.canRestoreAttachments ?? active
        if (canHydrateAttachments) {
            setComposerDraftSnapshot(sessionId, composerText, attachmentDraftsRef.current)
            props.onUploadDraftSnapshot?.(composerText, attachmentDraftsRef.current)
            return
        }
        // Text is cheap (sessionStorage); do not queue a blob merge per keystroke.
        updateComposerDraftTextSnapshot(sessionId, composerText)
    }, [active, attachmentRevision, composerText, draftHydration.complete, draftHydration.sessionId, props.canRestoreAttachments, props.onUploadDraftSnapshot, sessionId])

    useEffect(() => {
        if (draftHydration.sessionId !== sessionId || !draftHydration.complete || !sessionId) return
        const canHydrateAttachments = props.canRestoreAttachments ?? active
        if (canHydrateAttachments) return
        void persistInactiveComposerAttachments(
            sessionId,
            latestComposerTextRef.current,
            attachmentDraftsRef.current,
        ).catch((error) => {
            console.warn('[composer-draft] inactive persistence failed', error)
        })
    }, [active, attachmentRevision, draftHydration.complete, draftHydration.sessionId, props.canRestoreAttachments, sessionId])

    // assistant-ui clears `composer.text` synchronously the moment a send is
    // invoked AND `SessionChat.handleSend` clears `pendingSchedule` after the
    // mutation is accepted. A failure must put the text and absolute schedule
    // back as one atomic recovery unit, but only while the composer still
    // reflects that send's cleared state. A blank composer alone is not enough:
    // a user might type then delete a replacement draft before onError arrives.
    const restoredErrorIdRef = useRef<number | null>(null)
    const restoredErrorSnapshotRef = useRef<{ id: number; text: string; observed: boolean } | null>(null)
    useEffect(() => {
        if (!sendError || restoredErrorIdRef.current === sendError.id) {
            return
        }
        if (sendError.restoreSuppressed) {
            // Route retains the error UI for the retry attempt, but this id
            // must never repopulate a composer after a keyed remount.
            restoredErrorIdRef.current = sendError.id
            return
        }

        const guard = sendRestoreGuardRef.current
        // A resolved inactive session navigates to a keyed, fresh composer
        // before the target mutation can fail. That new instance has no local
        // send snapshot, but its zero mount-time generations still prove no
        // user interaction has happened there. Treat that as an implicit guard;
        // any edit, schedule interaction, or newly observed attachment makes
        // the error terminally unsafe just like the explicit snapshot path.
        if (!guard) {
            // The implicit guard is only for a keyed remount. Wait until the
            // session-keyed draft hydration has conclusively run: its RAF may
            // still restore a persisted replacement after this effect.
            if (draftHydration.sessionId !== sessionId || !draftHydration.complete) return
            if (draftHydration.restoredAny) {
                restoredErrorIdRef.current = sendError.id
                onSendErrorNotRestored?.(sendError)
                onClearSendError?.()
                return
            }
        }
        const interactionChanged = guard
            ? userEditGenerationRef.current !== guard.userEditGeneration
                || userScheduleGenerationRef.current !== guard.userScheduleGeneration
                || userAttachmentGenerationRef.current !== guard.userAttachmentGeneration
            : userEditGenerationRef.current !== 0
                || userScheduleGenerationRef.current !== 0
                || userAttachmentGenerationRef.current !== 0
        const textOrAttachmentChanged = composerText.length !== 0 || attachments.length !== 0

        if (interactionChanged || textOrAttachmentChanged) {
            // This error id is now conclusively unsafe. Do not retry if the
            // user later deletes their replacement text or attachment. Clear
            // route-level state as well: a remount otherwise loses this local
            // consumed marker and can replay the stale error over the draft.
            // The message is not lost with the error: the sender keeps it as a failed row.
            onSendErrorNotRestored?.(sendError)
            restoredErrorIdRef.current = sendError.id
            onClearSendError?.()
            return
        }

        if (sendError.mutationStarted && pendingSchedule !== null) {
            // SessionChat clears an accepted send's schedule asynchronously.
            // The mutation's onError can arrive before that parent render, so
            // wait for its null cleared state before restoring text + schedule
            // as one unit. User-selected schedules were rejected above by the
            // schedule generation check.
            return
        }

        restoredErrorIdRef.current = sendError.id
        restoredErrorSnapshotRef.current = { id: sendError.id, text: sendError.text, observed: false }
        api.composer().setText(sendError.text)
        // `scheduledAt` is already absolute (presets resolve at send time), so
        // restore it through the normal controlled schedule path in the same
        // effect as text. For a pre-mutation rejection this updates the still
        // present source schedule to its send-time absolute instant.
        if (sendError.scheduledAt !== null && onScheduleProp) {
            onScheduleProp({ type: 'absolute', ms: sendError.scheduledAt })
        }
    }, [sendError, api, attachments, composerText, draftHydration, onClearSendError, onScheduleProp, onSendErrorNotRestored, pendingSchedule, sessionId])

    // A successful automatic restore keeps its inline error visible so the
    // operator understands why the draft returned. If another path replaces
    // the restored text or inserts an attachment without firing a textarea or
    // rich-input event (scratchlist/queued/draft programmatic writes), consume
    // the route-level error before a keyed remount can replay it over that new
    // state. The exact restored text is intentionally exempt from this check.
    useEffect(() => {
        const restored = restoredErrorSnapshotRef.current
        if (!sendError || !restored || restored.id !== sendError.id) return
        if (!restored.observed) {
            if (composerText === restored.text && attachments.length === 0) {
                restored.observed = true
                // Held, and by now written as this session's draft (the effect above, of this same pass).
                onSendErrorRestored?.(sendError)
            }
            return
        }
        if (composerText === restored.text && attachments.length === 0) return
        onClearSendError?.()
    }, [sendError, attachments, composerText, onClearSendError, onSendErrorRestored])

    // A user-added attachment must make a recovery unsafe even if it is removed
    // again before the send error arrives. This runs even without a local send
    // guard so a post-resume composer gets the same protection. Attachment IDs
    // already present at mount are the baseline; assistant-ui's send clear only
    // removes IDs and therefore does not look like a user addition.
    useEffect(() => {
        for (const attachment of attachments) {
            if (observedAttachmentIdsRef.current.has(attachment.id)) continue
            observedAttachmentIdsRef.current.add(attachment.id)
            userAttachmentGenerationRef.current += 1
        }
    }, [attachments])

    useEffect(() => {
        if (richMentionsEnabled) {
            // Rich input owns mirror text + selection via onMirrorChange.
            return
        }
        setInputState((prev) => {
            if (prev.text === composerText) return prev
            // When syncing from composerText, update selection to end of text
            // This ensures activeWord detection works correctly
            const newPos = composerText.length
            return { text: composerText, selection: { start: newPos, end: newPos } }
        })
    }, [composerText, richMentionsEnabled])

    // Track one-time "continue" hint after switching from local to remote.
    useEffect(() => {
        if (prevControlledByUser.current === true && controlledByUser === false) {
            setShowContinueHint(true)
        }
        if (controlledByUser) {
            setShowContinueHint(false)
        }
        prevControlledByUser.current = controlledByUser
    }, [controlledByUser])

    const { haptic: platformHaptic, isTouch } = usePlatform()
    const { isStandalone, isIOS } = usePWAInstall()
    const isIOSPWA = isIOS && isStandalone
    const bottomPaddingClass = isIOSPWA ? 'pb-0' : 'pb-3'
    const activeWord = useActiveWord(inputState.text, inputState.selection, autocompletePrefixes)
    const [suggestions, selectedIndex, moveUp, moveDown, clearSuggestions] = useActiveSuggestions(
        activeWord,
        autocompleteSuggestions,
        { clampSelection: true, wrapAround: true }
    )

    const haptic = useCallback((type: 'light' | 'success' | 'error' = 'light') => {
        if (type === 'light') {
            platformHaptic.impact('light')
        } else if (type === 'success') {
            platformHaptic.notification('success')
        } else {
            platformHaptic.notification('error')
        }
    }, [platformHaptic])

    const handleExpandedToggle = useCallback(() => {
        const currentInput = textareaRef.current
        const selection = currentInput ? {
            start: currentInput.selectionStart,
            end: currentInput.selectionEnd,
            direction: currentInput.selectionDirection,
        } : null

        setIsExpanded((expanded) => !expanded)
        haptic('light')
        setTimeout(() => {
            if (richMentionsEnabled) {
                richInputRef.current?.focus()
                return
            }
            const input = textareaRef.current
            if (!input) return
            try {
                input.focus({ preventScroll: true })
            } catch {
                input.focus()
            }
            if (selection) {
                const maxOffset = input.value.length
                input.setSelectionRange(
                    Math.min(selection.start, maxOffset),
                    Math.min(selection.end, maxOffset),
                    selection.direction,
                )
            }
        }, 0)
    }, [haptic, richMentionsEnabled])

    // Keep focus within the user's click gesture so mobile keyboards can open.
    useImperativeHandle(props.focusInputRef, () => () => {
        if (richMentionsEnabled) richInputRef.current?.focus()
        else textareaRef.current?.focus()
    }, [richMentionsEnabled])

    const applySuggestionChoice = useCallback((suggestion: Suggestion) => {
        if (!suggestion) return
        if (suggestion.action) {
            suggestion.action.onSelect()
            haptic('light')
            return
        }
        if (suggestion.text.startsWith('$')) {
            markSkillUsed(suggestion.text.slice(1))
        }

        // Suggestions edit composer content programmatically, so neither the
        // textarea onChange nor RichComposerInput.onEdit sees this path.
        handleUserEdit()

        if (richMentionsEnabled && richInputRef.current) {
            // insert*/apply* emit mirror state via onMirrorChange (keep inputState in mirror space).
            if (suggestion.sessionMention) {
                richInputRef.current.insertSessionMention(
                    suggestion.sessionMention,
                    autocompletePrefixes
                )
            } else {
                richInputRef.current.applyPlainSuggestion(
                    suggestion.text,
                    autocompletePrefixes
                )
            }
            setTimeout(() => {
                richInputRef.current?.focus()
            }, 0)
            haptic('light')
            return
        }

        if (!textareaRef.current) return

        const result = applySuggestion(
            inputState.text,
            inputState.selection,
            suggestion.text,
            autocompletePrefixes,
            true
        )

        api.composer().setText(result.text)
        setInputState({
            text: result.text,
            selection: { start: result.cursorPosition, end: result.cursorPosition }
        })

        setTimeout(() => {
            const el = textareaRef.current
            if (!el) return
            el.setSelectionRange(result.cursorPosition, result.cursorPosition)
            try {
                el.focus({ preventScroll: true })
            } catch {
                el.focus()
            }
        }, 0)

        haptic('light')
    }, [api, inputState, autocompletePrefixes, haptic, richMentionsEnabled, handleUserEdit])

    const handleSuggestionSelect = useCallback((index: number) => {
        const suggestion = suggestions[index]
        if (!suggestion) return
        applySuggestionChoice(suggestion)
    }, [applySuggestionChoice, suggestions])

    const abortDisabled = controlsDisabled || isAborting || !threadIsRunning
    const switchDisabled = controlsDisabled || isSwitching || !controlledByUser
    const showSwitchButton = Boolean(controlledByUser && onSwitchToRemote)
    const showTerminalButton = Boolean(onTerminal || terminalUnsupported)
    const terminalDisabled = controlsDisabled || terminalUnsupported
    const terminalLabel = terminalUnsupported ? t('terminal.unsupportedWindows') : t('composer.terminal')

    useEffect(() => {
        if (!isSwitching) return
        if (controlledByUser) return
        setIsSwitching(false)
    }, [isSwitching, controlledByUser])

    const handleAbort = useCallback(() => {
        if (abortDisabled) return
        haptic('error')
        api.thread().cancelRun()
    }, [abortDisabled, api, haptic])

    const handleSwitch = useCallback(async () => {
        if (switchDisabled || !onSwitchToRemote) return
        haptic('light')
        setIsSwitching(true)
        try {
            await onSwitchToRemote()
        } catch {
            setIsSwitching(false)
        }
    }, [switchDisabled, onSwitchToRemote, haptic])

    const permissionModeOptions = useMemo(
        () => getPermissionModeOptionsForFlavor(agentFlavor),
        [agentFlavor]
    )
    const collaborationModeOptions = useMemo(
        () => agentFlavor === 'codex' ? getCodexCollaborationModeOptions() : [],
        [agentFlavor]
    )
    const copilotAgentModeOptions = useMemo(
        () => agentFlavor === 'copilot' ? getCopilotAgentModeOptions() : [],
        [agentFlavor]
    )
    const modelOptions = useMemo(
        () => getModelOptionsForFlavor(agentFlavor, model, availableModelOptions),
        [agentFlavor, model, availableModelOptions]
    )
    // Gateways this machine cannot use (every model of the group is greyed out) are shown folded to their
    // name, with why; the list stays about the models that can be used. A name opens its group.
    const unreachableGroups = useMemo(() => unreachableModelGroups(modelOptions), [modelOptions])
    const [unfoldedModelGroups, setUnfoldedModelGroups] = useState<ReadonlySet<string>>(() => new Set())
    // A long list (more than two gateways, or more than a dozen models) gets a filter, and its gateways can be
    // folded up from their headings. With more than a dozen models every gateway but the one the session is on
    // starts folded to its name: eight gateways with fifty models cannot be told apart otherwise, and the sheet
    // read as "only the first gateway".
    const filteringModels = modelFilter.trim().length > 0
    const shownModelOptions = useMemo(() => filterModelOptions(modelOptions, modelFilter), [modelOptions, modelFilter])
    const modelList = useMemo(() => {
        const rows = modelOptions.filter((option) => !option.isMoreRow)
        const sizes = new Map<string, number>()
        for (const row of rows) {
            if (row.group !== undefined) sizes.set(row.group, (sizes.get(row.group) ?? 0) + 1)
        }
        return { rows: rows.length, gateways: sizes.size, sizes }
    }, [modelOptions])
    const modelListIsLong = modelList.gateways > 2 || modelList.rows > 12
    const foldGatewaysByDefault = modelList.rows > 12
    // The gateway the session's model is on is the one that starts open when the others start folded. It is found
    // by the row whose value the session names: two gateways can offer a model of the same name, and the hub
    // marks every such row; the row the hub marks is the fallback when the session names none of the values.
    const namedModelOption = modelOptions.find((option) => !option.isMoreRow && option.value !== null && option.value === model)
    const currentModelGateway = (namedModelOption ?? modelOptions.find((option) => option.isCurrent && !option.isMoreRow))?.group
    // A heading opens its gateway's rows when they are folded, and folds them when they are open.
    const toggleGateway = (gateway: string, foldedNow: boolean): void => {
        if (foldedNow) {
            setGatewaysOpened((current) => new Set(current).add(gateway))
            setGatewaysClosed((current) => { const next = new Set(current); next.delete(gateway); return next })
        } else {
            setGatewaysClosed((current) => new Set(current).add(gateway))
            setGatewaysOpened((current) => { const next = new Set(current); next.delete(gateway); return next })
        }
    }

    // Cursor dual picker: after choosing a multi-variant base, drill into variant
    // rows in-place (picker stays open). Variant pick dismisses; back returns to
    // the full base list.
    const [cursorDrillDownBase, setCursorDrillDownBase] = useState<string | null>(null)
    const [cursorDrillDownDefaultVariant, setCursorDrillDownDefaultVariant] = useState<string | null>(null)
    useEffect(() => {
        if (!selectedModelBase || selectedModelBase === 'auto') {
            setCursorDrillDownBase(null)
            setCursorDrillDownDefaultVariant(null)
        }
    }, [selectedModelBase])

    const cursorDrillDownVariantOptions = useMemo(() => {
        if (!cursorDrillDownBase || !resolveModelVariantsForBase) {
            return null
        }
        const options = resolveModelVariantsForBase(cursorDrillDownBase)
        return options.length > 1 ? options : null
    }, [cursorDrillDownBase, resolveModelVariantsForBase])

    const cursorVariantDrillDownActive = agentFlavor === 'cursor' && cursorDrillDownVariantOptions !== null

    const visibleModelEffortOptions = cursorDrillDownVariantOptions ?? modelEffortOptions
    const codexReasoningEffortOptions = useMemo(
        () => usesModelReasoningEffort(agentFlavor)
            ? getCodexComposerReasoningEffortOptions(
                modelReasoningEffort,
                agentFlavor,
                availableModelReasoningEffortOptions
            )
            : [],
        [agentFlavor, modelReasoningEffort, availableModelReasoningEffortOptions]
    )
    // Pi: group models by provider for hierarchical display
    const piModelGroups = useMemo(
        () => piModels && piModels.length > 0 ? groupModelsByProvider(piModels) : null,
        [piModels]
    )
    // Pi: find the currently selected model's thinkingLevelMap for effort filtering.
    // Prefer provider-qualified match (metadata.piSelectedModel) when available —
    // two providers may share a modelId, and a modelId-only match would pick the
    // wrong one, sending the wrong provider on the next model/effort change.
    const selectedPiModel = useMemo(
        () => piSelectedModel
            ? piModels?.find((m) => m.provider === piSelectedModel.provider && m.modelId === piSelectedModel.modelId)
            : piModels?.find((m) => m.modelId === model),
        [piModels, piSelectedModel, model]
    )


    // Pi: reset effort to highest supported level when model changes and current level is unsupported
    useEffect(() => {
        if (!effort || !selectedPiModel || !onEffortChange) return
        // Non-reasoning model: clear stale effort so the hub does not forward
        // a set_thinking_level the user can no longer see or change.
        if (selectedPiModel.reasoning === false) {
            onEffortChange(null)
            return
        }
        if (!isThinkingLevelSupported(effort, selectedPiModel.thinkingLevelMap)) {
            onEffortChange(getHighestThinkingLevel(selectedPiModel.thinkingLevelMap))
        }
    }, [selectedPiModel, effort, onEffortChange])
    const claudeEffortOptions = useMemo(
        () => agentFlavor === 'pi'
            ? getPiThinkingLevelOptions(effort, selectedPiModel?.thinkingLevelMap)
            : (agentFlavor === 'grok' || agentFlavor === 'agy' || agentFlavor === 'kimi' || agentFlavor === 'copilot') && availableEffortOptions && availableEffortOptions.length > 0
                ? [
                    { value: null, label: 'Default' },
                    ...availableEffortOptions.map((option) => ({
                        value: option.value,
                        label: option.name ?? option.value
                    }))
                ]
            : getClaudeComposerEffortOptions(effort, availableEffortOptions?.map((option) => option.value)),
        [agentFlavor, effort, selectedPiModel, availableEffortOptions]
    )
    const permissionModes = useMemo(
        () => permissionModeOptions.map((option) => option.mode),
        [permissionModeOptions]
    )

    const handleUserSchedule = useCallback((nextPendingSchedule: PendingSchedule) => {
        userScheduleGenerationRef.current += 1
        if (sendError) onClearSendError?.()
        setPendingSchedule(nextPendingSchedule)
    }, [onClearSendError, sendError, setPendingSchedule])

    const handleUserClearSchedule = useCallback(() => {
        userScheduleGenerationRef.current += 1
        if (sendError) onClearSendError?.()
        if (isControlled) {
            onClearScheduleProp?.()
        } else {
            setPendingScheduleLocal(null)
        }
    }, [isControlled, onClearScheduleProp, onClearSendError, sendError])
    // Preserve the original controlled-mode contract: without a parent clear
    // handler the schedule button opens the picker instead of claiming it can
    // clear a value it does not own.
    const onUserClearSchedule = isControlled && !onClearScheduleProp
        ? undefined
        : handleUserClearSchedule

    const resetPendingSendIntent = useCallback(() => {
        if (pendingSendIntentRef) pendingSendIntentRef.current = 'default'
    }, [pendingSendIntentRef])

    const handleSend = useCallback(async (intent: ComposerSendIntent = 'default') => {
        if (dictationActive && (dictation.status === 'connected' || dictation.status === 'connecting')) {
            const canDirectSend = dictation.status === 'connected'
                && dictationDirectSendEligible({
                    active,
                    resolveSessionIdAvailable: props.resolveSessionIdForVoice !== undefined,
                    blocksScheduling,
                    pendingSchedule,
                    scratchlistMode: props.scratchlistMode ?? false,
                })
                && intent === 'default'
            if (canDirectSend) {
                richInputRef.current?.flushSerializedText()
                const targetSessionId = props.sessionId ?? ''
                const initialText = api.composer().getState().text
                const deliveryMode = resolveMessageDeliveryMode({
                    agentFlavor: props.agentFlavor,
                    isSessionThinking: props.thinking ?? false,
                    intent: 'default'
                })
                api.composer().setText('')
                if (targetSessionId && dictation.stopAndSend) {
                    await dictation.stopAndSend(targetSessionId, initialText, deliveryMode, {
                        // Inactive sessions cannot accept a message POST until they
                        // are resumed (hub returns 409 `session_inactive`), so the
                        // voice send runs the same resume step as the text pipeline.
                        resolveSessionId: props.resolveSessionIdForVoice,
                        onSessionResolved: props.onVoiceSessionResolved,
                    })
                } else {
                    await dictation.toggle()
                }
            } else {
                await dictation.toggle()
            }
            return
        }
        // SessionChat preloads the ref only when restoring a rejected send:
        // queue retries remain queue, while an ordinary fresh send always
        // starts from the explicit/default argument. Capture it before the
        // mandatory early-path reset below, then consume it at send time.
        const restoredIntent = intent === 'default'
            ? (pendingSendIntentRef?.current ?? 'default')
            : intent
        // The runtime consumes this ref from assistant-ui's onNew callback.
        // Clear any prior one-shot value before paths that do not call send(),
        // so a rejected park/schedule path can never leak a stale queue intent
        // into the next normal submission.
        resetPendingSendIntent()

        // Rich chips must be serialized into composer.text before any send or
        // scratchlist park snapshot (RichComposerInput contract).
        if (richMentionsEnabled && richInputRef.current) {
            richInputRef.current.flushSerializedText()
        }

        // Scratchlist parks must not go through assistant-ui's send(): it
        // empties text/chips before onNew, so a rejected add cannot restore
        // retryable composer state (#1226 Major).
        if (
            props.scratchlistMode
            && pendingSchedule == null
            && props.onParkScratchlist
        ) {
            if (!canSend || parkInFlightRef.current) return
            parkInFlightRef.current = true
            setIsParkingScratchlist(true)
            try {
                const snapshot = api.composer().getState()
                const prepared = await props.onParkScratchlist(
                    snapshot.text,
                    orderItemsById(snapshot.attachments, attachmentOrderRef.current),
                )
                if (!prepared) return
                // Validate before irreversible add — otherwise a mid-flight
                // composer edit leaves a parked duplicate while chips remain.
                if (!composerParkSnapshotUnchanged(snapshot, api.composer().getState())) {
                    await prepared.abort()
                    return
                }
                if (!await prepared.commit()) {
                    return
                }
                await prepared.beforeClear()
                api.composer().setText('')
                await api.composer().clearAttachments()
                setIsExpanded(false)
            } finally {
                parkInFlightRef.current = false
                setIsParkingScratchlist(false)
            }
            return
        }
        // A retry intentionally clears composer state synchronously. It is
        // neither a replacement draft nor a dismissal: route onSuccess/onError
        // owns the inline-error transition for this new attempt. Drop the old
        // restore watcher before the clear so it cannot consume that error.
        restoredErrorSnapshotRef.current = null
        if (sendError) onSuppressSendErrorRestore?.(sendError.id)
        sendRestoreGuardRef.current = {
            userEditGeneration: userEditGenerationRef.current,
            userScheduleGeneration: userScheduleGenerationRef.current,
            userAttachmentGeneration: userAttachmentGenerationRef.current,
        }
        if (outboxFull) {
            // Another send could only be carried by letting the oldest unsent one go, which may be a
            // message the user has no other copy of. Refused before the editor lets this one go.
            props.onSendRefused?.('outbox-full')
            return
        }
        // Scheduled sends retain their existing route. The same is true for a
        // scratchlist route above; only an immediate chat submit may carry the
        // explicit queue intent to SessionChat.
        const effectiveIntent = pendingSchedule == null ? restoredIntent : 'default'
        try {
            if (!hasText && !hasAttachments && draftHydration.hasStoredAttachments) {
                await props.onResumeStoredDraft?.()
                return
            }
            // Must be adjacent to send(): useHappyRuntime consumes and resets
            // this ref synchronously from assistant-ui's onNew callback.
            if (pendingSendIntentRef) pendingSendIntentRef.current = effectiveIntent
            // The editor is a transient full-screen editing surface. Collapse
            // when the submit action is dispatched, rather than waiting for a
            // queued or slow network request to settle.
            setIsExpanded(false)
            api.composer().send()
        } catch (error) {
            resetPendingSendIntent()
            throw error
        }
        // SessionChat owns clearing the schedule — it clears only after awaiting
        // the send hook's accepted result, which covers both pre-mutation guards
        // and async inactive-session resume failure. Clearing here unconditionally
        // would race ahead of that check and drop the user's schedule on every
        // rejected send path.
        //
        // The inline send-error affordance is intentionally NOT cleared here:
        // the route-level state (`onSuccess`/`onError` in router.tsx) replaces
        // or clears it based on the actual mutation result, so the user keeps
        // the error context while the new attempt is in flight.
    }, [
        api,
        attachments,
        canSend,
        blocksScheduling,
        draftHydration.hasStoredAttachments,
        hasAttachments,
        hasText,
        outboxFull,
        onSuppressSendErrorRestore,
        pendingSchedule,
        props.onParkScratchlist,
        props.onResumeStoredDraft,
        props.scratchlistMode,
        richMentionsEnabled,
        sendError,
        attachmentOrderRef,
        pendingSendIntentRef,
        resetPendingSendIntent,
        dictationActive,
        dictation.status,
        dictation.toggle,
        dictation.stopAndSend,
        props.sessionId,
        props.agentFlavor,
        props.thinking,
        active,
        props.resolveSessionIdForVoice,
        props.onVoiceSessionResolved,
    ])

    const flushAndSend = useCallback((intent: ComposerSendIntent = 'default') => {
        void handleSend(intent)
    }, [handleSend])

    const clearCursorDrillDown = useCallback(() => {
        setCursorDrillDownBase(null)
        setCursorDrillDownDefaultVariant(null)
    }, [])

    const dismissSettings = useCallback(() => {
        clearCursorDrillDown()
        setShowSettings(false)
        setSettingsSection(null)
    }, [clearCursorDrillDown])

    const dismissSettingsWithFocus = useCallback(() => {
        const trigger = settingsSection === 'model' ? modelValueButtonRef.current
            : settingsSection === 'effort' ? effortValueButtonRef.current
            : settingsButtonRef.current
        dismissSettings()
        trigger?.focus({ preventScroll: true })
    }, [dismissSettings, settingsSection])

    const handleKeyDown = useCallback((e: ReactKeyboardEvent<HTMLTextAreaElement | HTMLDivElement>) => {
        const key = e.key

        // Avoid intercepting IME composition keystrokes (Enter, arrows, etc.)
        if (e.nativeEvent.isComposing) {
            return
        }

        if (matchesChatShortcut(e, shortcuts.send) && isChatShortcutEvent(e.nativeEvent)) {
            e.preventDefault()
            if (canSend) {
                flushAndSend()
                setShowContinueHint(false)
            }
            return
        }

        // Shift+Enter inserts a newline (textarea default; rich path inserts <br>).
        if (key === 'Enter' && e.shiftKey) {
            return
        }

        // Enter with suggestions visible: select the suggestion
        if (key === 'Enter' && suggestions.length > 0) {
            e.preventDefault()
            const indexToSelect = selectedIndex >= 0 ? selectedIndex : 0
            handleSuggestionSelect(indexToSelect)
            return
        }

        // Only plain Enter (no modifiers) sends; other modifier combos are ignored
        if (key === 'Enter') {
            if (composerEnterBehavior === 'newline') {
                if ((e.ctrlKey || e.metaKey) && !e.altKey && canSend) {
                    e.preventDefault()
                    flushAndSend()
                    setShowContinueHint(false)
                }
                return
            }
            e.preventDefault()
            if (!e.ctrlKey && !e.altKey && !e.metaKey && canSend) {
                flushAndSend()
                setShowContinueHint(false)
            }
            return
        }

        if (suggestions.length > 0) {
            const plainArrow = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
            if (plainArrow && key === 'ArrowUp') {
                e.preventDefault()
                moveUp()
                return
            }
            if (plainArrow && key === 'ArrowDown') {
                e.preventDefault()
                moveDown()
                return
            }
            if ((key === 'Tab') && !e.shiftKey) {
                e.preventDefault()
                const indexToSelect = selectedIndex >= 0 ? selectedIndex : 0
                handleSuggestionSelect(indexToSelect)
                return
            }
        }

        if (key === 'Escape') {
            // FUE callout also listens on window; dismiss it first so Escape
            // does not also abort a running thread or collapse the editor.
            if (richComposerFueStatus === 'engaging') {
                e.preventDefault()
                e.stopPropagation()
                dismissRichComposerFue()
                return
            }
            const action = getComposerEscapeAction({
                showSettings,
                hasSuggestions: suggestions.length > 0,
                threadIsRunning,
                isExpanded,
            })
            if (action) {
                e.preventDefault()
                if (action === 'dismissSettings') {
                    e.stopPropagation()
                    dismissSettingsWithFocus()
                } else if (action === 'clearSuggestions') clearSuggestions()
                else if (action === 'abort') handleAbort()
                else handleExpandedToggle()
                return
            }
        }

        if (matchesChatShortcut(e, shortcuts.permission) && isChatShortcutEvent(e.nativeEvent)
            && onPermissionModeChange && permissionModes.length > 0) {
            e.preventDefault()
            const currentIndex = permissionModes.indexOf(permissionMode)
            const nextIndex = (currentIndex + 1) % permissionModes.length
            const nextMode = permissionModes[nextIndex] ?? 'default'
            onPermissionModeChange(nextMode)
            haptic('light')
        }
    }, [
        suggestions,
        selectedIndex,
        moveUp,
        moveDown,
        clearSuggestions,
        handleSuggestionSelect,
        threadIsRunning,
        handleAbort,
        onPermissionModeChange,
        permissionMode,
        permissionModes,
        canSend,
        handleSend,
        haptic,
        composerEnterBehavior,
        shortcuts,
        richMentionsEnabled,
        richComposerFueStatus,
        dismissRichComposerFue,
        showSettings,
        dismissSettingsWithFocus,
        flushAndSend,
        isExpanded,
        handleExpandedToggle,
    ])

    const handleChange = useCallback((e: ReactChangeEvent<HTMLTextAreaElement>) => {
        const selection = {
            start: e.target.selectionStart,
            end: e.target.selectionEnd
        }
        setInputState({ text: e.target.value, selection })
        handleUserEdit()
    }, [handleUserEdit])

    const handleSelect = useCallback((e: ReactSyntheticEvent<HTMLTextAreaElement>) => {
        const target = e.target as HTMLTextAreaElement
        setInputState(prev => ({
            ...prev,
            selection: { start: target.selectionStart, end: target.selectionEnd }
        }))
    }, [])

    const handlePaste = useCallback(async (e: ReactClipboardEvent<HTMLTextAreaElement | HTMLDivElement>) => {
        const files = Array.from(e.clipboardData?.files || [])

        if (files.length === 0) return

        // The backend rejects scheduledAt + attachments (per-CLI upload dir is
        // torn down before a mature emit could read the files). The button-based
        // attachment flow is disabled by ComposerButtons.hasAttachments, but the
        // paste path bypasses that — guard here so a pasted file while a
        // schedule is active cannot produce a submission the hub will reject.
        if (pendingSchedule != null) {
            e.preventDefault()
            return
        }

        e.preventDefault()

        try {
            for (const file of files) {
                await api.composer().addAttachment(file)
            }
        } catch (error) {
            console.error('Error adding pasted file:', error)
        }
    }, [api, pendingSchedule])

    // Opens (or closes) the settings sheet. `section` anchors the sheet to a
    // single section ('model' / 'effort'); the gear passes nothing = full sheet.
    // Re-clicking with a different anchor while open switches the anchor
    // instead of closing, so model->effort moves between sections directly.
    return useHappyComposerView({
        abortDisabled, active, agentFlavor, agentState, api, attachmentOrderRef, attachments, availableSlashCommands, activeWord, hasMessages, contextInputTokens, contextCacheCreation,
        autocompleteSuggestions, handleUserEdit, inputState, setInputState, handleApplySuggestion: applySuggestionChoice,
        attachmentsReady, availableEffortOptions, availableModelOptions,
        availableModelReasoningEffortOptions, blocksScheduling, bottomPaddingClass, canSend,
        claudeEffortOptions, clearCursorDrillDown, codexReasoningEffortOptions, collaborationMode,
        collaborationModeOptions, composerText, configurationControlsDisabled, contextCacheRead,
        contextModel, contextSize, contextWindow, controlsDisabled, copilotAgentMode,
        copilotAgentModeOptions, currentModelGateway, cursorDrillDownBase,
        cursorDrillDownDefaultVariant, cursorVariantDrillDownActive, defaultModelReasoningEffort,
        dictation, dictationActive, dictationCanDirectSend, disabled, dismissRichComposerFue,
        dismissSettings, dismissSettingsWithFocus, displayedServiceTier, effectiveVoiceStatus,
        effectiveVoiceToggle, effort, effortExplicit, effortValueButtonRef, engageRichComposerFue,
        filteringModels, foldGatewaysByDefault, gatewaysClosed, gatewaysOpened, handleAbort,
        handleAttachmentReorder, handleAttachmentRetry, handleChange, handleExpandedToggle,
        handleKeyDown, handlePaste, handleRichEdit, handleRichMirrorChange, handleRichValueChange,
        handleSelect, handleSend, handleSuggestionSelect, handleSwitch, handleUserSchedule, haptic,
        hasAttachments, inputTranslation, isAborting, isExpanded, isParkingScratchlist, isSwitching,
        isTouch, machineId, model, modelEffortOptions, modelFilter, modelList, modelListIsLong,
        modelOptions, modelReasoningEffort, modelValueButtonRef, onCollaborationModeChange,
        onCopilotAgentModeChange, onEffortChange, onModelChange, onModelEffortChange,
        onModelReasoningEffortChange, onPendingRequestClick, onPermissionModeChange,
        onServiceTierChange, onShowMoreModels, onTerminal, onUserClearSchedule, onVoiceMicToggle,
        onVoiceToggle, orderedAttachmentIds, pendingSchedule, permissionMode, permissionModeOptions,
        permissionModes, piModelGroups, piModels, piSelectedModel, props,
        resolveModelVariantsForBase, resolveSessionMentionTooltip, resuming,
        retryingAttachmentIdsRef, richComposerFueAnchorRef, richComposerFueStatus, richInputRef,
        richMentionsEnabled, selectedIndex, selectedModelBase, selectedModelVariant,
        selectedPiModel, sendError, serviceTier, sessionId, setComposerText, setCursorDrillDownBase,
        setCursorDrillDownDefaultVariant, setGatewaysClosed, setGatewaysOpened, setModelFilter,
        setSettingsSection, setShowContinueHint, setShowSettings, setUnfoldedModelGroups,
        settingsButtonRef, settingsOverlayRef, settingsSection, shortcuts, showContinueHint,
        showSettings, showSwitchButton, showTerminalButton, shownModelOptions, suggestions,
        switchDisabled, t, terminalDisabled, terminalLabel, textareaRef, thinking, toggleGateway,
        unfoldedModelGroups, unreachableGroups, visibleModelEffortOptions, voiceLabel,
        voiceMicMuted, voiceStatus
    })
}
