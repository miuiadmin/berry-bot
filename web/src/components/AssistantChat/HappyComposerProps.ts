import type { CopilotAgentMode } from '@berry/protocol'
import type { ModelOption } from './modelOptions'
import type { ConversationStatus } from '@/realtime/types'
import type { MutableRefObject } from 'react'
import type { SessionMentionResolveResult } from '@/components/AssistantChat/RichComposerInput'
import type { Suggestion } from '@/hooks/useActiveSuggestions'
import type { ComposerSendIntent } from '@/lib/messageDelivery'
import type { AgentState, CodexCollaborationMode, PermissionMode, PiModelSummary, SlashCommand } from '@/types/api'
import type { SuggestionHandler } from '@/hooks/useActiveSuggestions'
import type { ComposerSendError, TextInputState } from '@/components/AssistantChat/HappyComposerHelpers'
import type { ApiClient } from '@/api/client'
import type { CreateSessionTaskRequest, MessageDeliveryMode } from '@berry/protocol'
import type { AttachmentDraftInput } from '@/lib/composer-attachment-drafts'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import type { ScratchlistParkResult } from '@/lib/scratchlistAttachmentFlow'
import type { AttachmentRetryHandler } from './AttachmentItem'
import type { AttachmentDropPosition } from '@/lib/attachmentOrder'

export type StatusBarInputTranslation = {
    enabled: boolean
    /** State comes from the hub-wide default, not a per-session choice. */
    fromDefault: boolean
    pending: boolean
    onToggle: () => void
}

export type HappyComposerProps = {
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
    /** A model switch request for this session is in flight (header + picker share the mutation key). */
    modelChangePending?: boolean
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
}
