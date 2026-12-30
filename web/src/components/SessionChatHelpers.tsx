import { ToolSemanticsProvider } from '@/components/ToolCard/ToolSemanticsProvider'
import { useSessionFilesPanel } from '@/components/SessionFilesPanel'
import { BranchConversationDialog } from '@/components/BranchConversationDialog'
import { Suspense, lazy, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { Link, useNavigate } from '@tanstack/react-router'
import { useIsMutating, useQueryClient } from '@tanstack/react-query'
import { isCoreModeEnabled } from '@/core-bridge/config'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { AssistantRuntimeProvider, useAui, useAuiState } from '@assistant-ui/react'
import { DragDropZone } from '@/components/AssistantChat/DragDropZone'
import { ApiError, type ApiClient } from '@/api/client'
import { requestFailureMessage } from '@/lib/requestFailure'
import type {
    AgyModelSummary,
    AttachmentMetadata,
    ClaudeModelSummary,
    CodexCollaborationMode,
    CodexModelSummary,
    CopilotAgentMode,
    DecryptedMessage,
    PermissionMode,
    Session,
    SessionMetadataSummary,
    PiModelSummary,
    SlashCommand
} from '@/types/api'
import type { ChatBlock, NormalizedMessage } from '@/chat/types'
import type { SuggestionHandler, Suggestion } from '@/hooks/useActiveSuggestions'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocksWithTailAppend, type TailAppendReduceState } from '@/chat/reducerTailAppend'
import { reconcileChatBlocks } from '@/chat/reconcile'
import { buildConversationOutline } from '@/chat/outline'
import { buildVisibleChatBlocks, isToolGroupBlock, type ToolGroupBlock, type VisibleChatBlock, visibleBlockRole } from '@/chat/toolGroups'
import { filterConciseChatBlocks } from '@/chat/conciseView'
import { getAssistantResponseGroups, hasUnambiguousResponseOwner, responseBlockKey, responseBlockIdentity, responseGroupIdentity } from '@/chat/responseGroups'
import { useUnseenBlockCount } from '@/hooks/useUnseenBlockCount'
import { useRenderTiming } from '@/hooks/useRenderTiming'
import { useCodexExplorationCollapse } from '@/hooks/useCodexExplorationCollapse'
import { isQueuedForInvocation } from '@/lib/messages'
import { recordSlowOperation } from '@/lib/webDiagnostics'
import { sendVoiceMessage } from '@/lib/dictationSend'
import { inactiveSessionBannerKey, inactiveSessionCanResume, isResumeInFlight } from '@/lib/sessionResume'
import { noteStopped, useParked } from '@/lib/parked-messages'
import { useStopSession } from '@/hooks/useStopSession'
import { getDshReasoningEffortSourceOptions, getHermesReasoningEffortSourceOptions } from '@/components/AssistantChat/codexReasoningEffortOptions'
import {
    getCodexModelReasoningEfforts,
    resolveCodexModel,
    supportsCodexReasoningEffort
} from '@/lib/codexModelCapabilities'
import { createSerialAsyncQueue } from '@/lib/serialAsyncQueue'
import { HappyComposer, type ComposerSendError } from '@/components/AssistantChat/HappyComposer'
import {
    isDictateHotkeyBlockedTarget,
    isDictateToggleHotkey,
} from '@/lib/composerDictateShortcut'
import { codexModelAdvertisesFastTier, getEffectiveCodexServiceTier } from '@/components/AssistantChat/codexFastMode'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import { resolvePendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import { HappyThread } from '@/components/AssistantChat/HappyThread'
import { QueuedMessageActionsProvider, useOptionalQueuedMessageActions, type QueuedMessageActions } from '@/components/AssistantChat/queuedMessageActions'
import { PendingPanelHost } from '@/components/AssistantChat/PendingPanel'
import { AsyncQuestionsPanel } from '@/components/AssistantChat/AsyncQuestionsPanel'
import { isAsyncRequestUserInput } from '@/components/ToolCard/requestUserInput'
import { getPendingRequestNavigationTarget } from '@/lib/pendingRequests'
import { ScratchlistDrawer } from '@/components/AssistantChat/ScratchlistPanel'
import { BotLedgerSheet } from '@/components/Bots/BotLedgerSheet'
import { BotLedgerBar } from '@/components/Bots/BotLedgerBar'
import { useChatShortcuts } from '@/hooks/useChatShortcuts'
import { DEFAULT_CHAT_SHORTCUTS, isChatShortcutEvent, isGlobalChatShortcutInScope, matchesChatShortcut } from '@/lib/chatShortcuts'
import { useHubScratchlist } from '@/lib/use-hub-scratchlist'
import { useSessions } from '@/hooks/queries/useSessions'
import { useMachines } from '@/hooks/queries/useMachines'
import { deriveDshHistoryPoints, isDshHistoricalForkMachine } from '@/lib/dshFork'
import { useBots } from '@/hooks/queries/useBots'
import { getSessionTitle } from '@/lib/sessionTitle'
import { formatSessionMentionTooltip } from '@/lib/sessionReference'
import { classifySessionAttention, getSessionAttentionLabelKey } from '@/lib/sessionAttention'
import { getSessionLastSeenAt } from '@/lib/sessionLastSeen'
import { formatRelativeTime } from '@/lib/relativeTime'
import { ScratchlistMigrationBanner } from '@/components/AssistantChat/ScratchlistMigrationBanner'
import { assignThreadMessageIds, findLatestCompletedBoundaryId, useHappyRuntime } from '@/lib/assistant-runtime'
import { resolveAssistantForkPointsForCanonicalBlocks } from '@/lib/assistant-fork-points'
import {
    getRestoredComposerSendIntent,
    resolveMessageDeliveryMode,
    type ComposerSendIntent,
} from '@/lib/messageDelivery'
import type { MessageDeliveryMode } from '@berry/protocol'
import { hasActiveSteeringTurn, usesModelReasoningEffort } from '@berry/protocol'
import { AGY_MODEL_LABELS, AGY_MODEL_PRESETS, getAgyModelChoices, splitAgyModelSelection, getClaudeEffortLevelsForModel, resolveClaudeEffortForModel } from '@berry/protocol'
import { buildClaudeCatalogPickerOptions, buildDshCatalogPickerOptions } from '@/components/AssistantChat/modelOptions'
import { ModelCatalogDialog } from '@/components/AssistantChat/ModelCatalogDialog'
import { ModelFallbackNotice } from '@/components/ModelFallbackNotice'
import { formatModelUnavailableReason, modelSwitchRefusalMessage } from '@/lib/modelCatalogLabels'
import { AppContext } from '@/lib/app-context'
import { getNamespaceFromToken } from '@/components/settings/SettingsNav'
import { createAttachmentAdapter } from '@/lib/attachmentAdapter'
import { rewindMessageWindow, type MessageWindowLoadStatus, type OlderLoadOutcome, type PageLoadError } from '@/lib/message-window-store'
import { ShareSeedConsumer } from '@/components/ShareSeedConsumer'
import {
    createScratchlistAttachmentAdapter,
    type ScratchlistAttachmentAdapter,
} from '@/lib/scratchlistAttachmentAdapter'
import {
    attachmentsNeedScratchlistMigration,
    finalizeMigratedScratchlistParkCleanup,
    prepareScratchlistParkAttachments,
    rehydrateScratchlistAttachmentsToComposer,
    stageScratchlistAttachmentsForComposeSend,
    type PendingParkAttachment,
    type ScratchlistParkResult,
} from '@/lib/scratchlistAttachmentFlow'
import type { ScratchlistEntry } from '@/lib/scratchlist'
import { isHubScratchlistAttachmentPath } from '@berry/protocol'
import {
    type AttachmentDraftInput,
} from '@/lib/composer-attachment-drafts'
import { useTranslation } from '@/lib/use-translation'
import { useOptionalAddToast } from '@/lib/toast-context'
import { useSessionInputTranslation } from '@/hooks/useSessionInputTranslation'
import type { SendMessageAcceptance } from '@/hooks/mutations/useSendMessage'
import { useSessionTaskMutations, useSessionTasks } from '@/hooks/queries/useSessionTasks'
import type { CreateSessionTaskRequest } from '@berry/protocol'
import { handoffComposerDraft, transferComposerDraftThenNavigate } from '@/lib/composer-draft-transfer'
import { SessionHeader } from '@/components/SessionHeader'
import { CursorMigrationBanner } from '@/components/CursorMigrationBanner'
import { ModelErrorBanner, hasActiveModelError, isBridgeSettling, shouldKeepPendingBridge, visibleBridgeFailureReason } from '@/components/ModelErrorBanner'
import { TeamPanel } from '@/components/TeamPanel'
import { SessionStatusPanel } from '@/components/SessionStatusPanel'
import { usePlatform } from '@/hooks/usePlatform'
import { getToolCardDisplayPresentation, useToolCardDisplayMode } from '@/hooks/useToolCardDisplayMode'
import { useConciseChatMode } from '@/hooks/useConciseChatMode'
import { sessionReopenMutationKey, useSessionActions } from '@/hooks/mutations/useSessionActions'
import { useAgentProfile } from '@/hooks/queries/useAgentProfile'
import { useCodexModels } from '@/hooks/queries/useCodexModels'
import { useCursorModels } from '@/hooks/queries/useCursorModels'
import { useCursorModelsForMachine } from '@/hooks/queries/useCursorModelsForMachine'
import { useAgyModels } from '@/hooks/queries/useAgyModels'
import { useClaudeModels } from '@/hooks/queries/useClaudeModels'
import {
    mergeCursorCliModelSkus,
    resolveCursorBaseFromWire
} from '@/lib/cursorPickerState'
import {
    buildSessionCursorPickerState,
    isSessionCursorCatalogAwaitingSkus,
    isSessionCursorCatalogPendingWithTimeout,
    SESSION_CURSOR_CATALOG_SKU_TIMEOUT_MS,
    resolveSessionCursorBaseSelectValue,
    resolveSessionCursorModelChange,
    resolveSessionCursorVariantSelectValue
} from '@/lib/sessionChatCursorModel'
import { buildCursorEffortPickerOptionsWithDefaultFirst } from '@/lib/cursorModelOptions'
import { useOpencodeModels } from '@/hooks/queries/useOpencodeModels'
import { useGrokModels } from '@/hooks/queries/useGrokModels'
import { useCopilotModels } from '@/hooks/queries/useCopilotModels'
import { useCopilotReasoningEffortOptions } from '@/hooks/queries/useCopilotReasoningEffortOptions'
import { useKimiModelsForSession } from '@/hooks/queries/useKimiModelsForSession'
import { useKimiReasoningEffortOptions } from '@/hooks/queries/useKimiReasoningEffortOptions'
import { useDshModelsForSession } from '@/hooks/queries/useDshModels'
import { useHermesModelsForSession, useZcodeModelsForSession } from '@/hooks/queries/useAcpSessionModels'
import { buildKimiSessionModelOptions } from '@/components/NewSession/grokModels'
import { useGrokReasoningEffortOptions } from '@/hooks/queries/useGrokReasoningEffortOptions'
import { usePiModels } from '@/hooks/queries/usePiModels'
import { useOpencodeReasoningEffortOptions } from '@/hooks/queries/useOpencodeReasoningEffortOptions'
import { queryKeys } from '@/lib/query-keys'
import { useVoiceOptional } from '@/lib/voice-context'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ForkPreviewDialog } from '@/components/AssistantChat/ForkPreviewDialog'
import { useForkFlow } from '@/hooks/useForkFlow'
import { registerSessionStore } from '@/realtime/realtimeClientTools'
import { registerVoiceHooksStore, voiceHooks } from '@/realtime/hooks/voiceHooks'
import { isRemoteTerminalSupported } from '@/utils/terminalSupport'
import { useAutoVerifyDelivery } from '@/hooks/mutations/useAutoVerifyDelivery'

// Code splitting: the agent terminal (xterm vendor ~417KB raw) and the voice
// backend chain (ElevenLabs/Gemini/Qwen SDKs) only load when actually used.
// Both render nothing until activated, so a null Suspense fallback keeps the
// chat layout untouched while the chunk streams in.

export const AgentTerminalView = lazy(() =>
    import('@/components/AgentTerminal/AgentTerminalView').then((m) => ({ default: m.AgentTerminalView }))
)
export const VoiceBackendSession = lazy(() =>
    import('@/realtime/VoiceBackendSession').then((m) => ({ default: m.VoiceBackendSession }))
)

export type SessionModelSelection = { provider: string; modelId: string } | string | null

/**
 * Query key to invalidate after a successful model switch on an opencode
 * session, or null for other flavors. The effort-options query caches per
 * session (not per model), so without invalidation a stale option list from
 * the previous model survives the switch.
 */
export function opencodeEffortOptionsInvalidationKey(
    agentFlavor: string | null | undefined,
    sessionId: string
): readonly unknown[] | null {
    if (agentFlavor !== 'opencode') {
        return null
    }
    return queryKeys.sessionOpencodeReasoningEffortOptions(sessionId)
}

export function resolvePiContextWindow(
    models: PiModelSummary[] | undefined,
    selectedModel: { provider: string; modelId: string } | null | undefined,
    legacyModelId: string
): number | undefined {
    const model = selectedModel
        ? models?.find((candidate) => (
            candidate.provider === selectedModel.provider
            && candidate.modelId === selectedModel.modelId
        ))
        : models?.find((candidate) => candidate.modelId === legacyModelId)

    return model?.contextWindow
}

/**
 * Composer options for an agy session, from the same machine catalog New Session
 * reads. `undefined` until the machine answers, so the picker falls back to the
 * built-in list rather than rendering empty.
 */
export function buildAgyComposerModelOptions(
    availableModels: AgyModelSummary[]
): Array<{ value: string; label: string }> | undefined {
    if (availableModels.length === 0) {
        return undefined
    }

    return getAgyModelChoices(availableModels).map((model) => ({
        value: model.modelId,
        label: model.name
    }))
}

/**
 * The effort to send along with a model change, or undefined to leave it.
 * Only a Claude catalog carries per-model effort levels, so other flavors
 * (whose catalog here is empty) never get one.
 */
export function resolveEffortForModelChange(args: {
    currentEffort: string | null
    model: SessionModelSelection
    claudeModels: readonly ClaudeModelSummary[]
}): { effort: string | null } | undefined {
    if (typeof args.model === 'object' && args.model !== null) {
        return undefined
    }
    const effort = resolveClaudeEffortForModel(args.currentEffort, args.model, args.claudeModels)
    return effort === args.currentEffort ? undefined : { effort }
}

export async function applyModelChangeWithReasoningRollback(args: {
    model: SessionModelSelection
    previousModelReasoningEffort: string | null
    shouldClearReasoningEffort: boolean
    setModel: (model: SessionModelSelection) => Promise<void>
    setModelReasoningEffort: (effort: string | null) => Promise<void>
}): Promise<void> {
    let clearedReasoningEffort = false

    try {
        if (args.shouldClearReasoningEffort) {
            await args.setModelReasoningEffort(null)
            clearedReasoningEffort = true
        }
        await args.setModel(args.model)
    } catch (error) {
        if (clearedReasoningEffort && args.previousModelReasoningEffort) {
            await args.setModelReasoningEffort(args.previousModelReasoningEffort).catch((restoreError) => {
                console.error('Failed to restore model reasoning effort:', restoreError)
            })
        }
        throw error
    }
}

export function shouldClearReasoningEffortForModelChange(args: {
    agentFlavor: string | null | undefined
    previousModelReasoningEffort: string | null
    codexModels: readonly CodexModelSummary[]
    model: SessionModelSelection
}): boolean {
    if (!args.previousModelReasoningEffort) {
        return false
    }
    if (args.agentFlavor === 'opencode') {
        return false
    }
    return args.agentFlavor === 'codex'
        && supportsCodexReasoningEffort(
            args.codexModels,
            args.model,
            args.previousModelReasoningEffort
        ) === false
}

/**
 * Returns whether a PendingSchedule should trigger an auto-clear timer.
 *
 * Only 'absolute' schedules expire (the chosen instant passes).
 * 'preset' schedules are relative to send time and have no fixed expiry.
 *
 * Used both by the auto-clear useEffect and by unit tests, so a future
 * variant of PendingSchedule only needs to update this single helper.
 */
export function shouldAutoClearPendingSchedule(pending: PendingSchedule | null): boolean {
    return pending !== null && pending.type === 'absolute'
}

/**
 * Match the scratchlist-mode binding. The default is Ctrl/Cmd + Shift + S.
 */
export function isScratchlistToggleHotkey(e: {
    metaKey: boolean
    ctrlKey: boolean
    shiftKey: boolean
    altKey: boolean
    key: string
}, shortcut: string | null = DEFAULT_CHAT_SHORTCUTS.scratchlist): boolean {
    return matchesChatShortcut(e, shortcut)
}

/**
 * True when the global scratchlist hotkey should be SKIPPED for the
 * given event target. Window-level shortcuts that fire regardless of
 * focus can quietly toggle modes "behind" modal dialogs (rename,
 * schedule picker, FUE callout) and that's the kind of UX bug the bot
 * caught on PR #798.
 *
 * Block targets:
 *   - any descendant of an open dialog (Radix UI's DialogContent renders
 *     role="dialog", as do FueCallout / ScheduleTimePicker / ImagePreview)
 *   - HTMLInputElement (single-line inputs)
 *   - HTMLSelectElement
 *   - contentEditable hosts outside the chat composer
 *
 * NOT blocked:
 *   - HTMLTextAreaElement (the composer textarea is the normal focus
 *     target when the operator presses the hotkey - blocking it would
 *     defeat the shortcut)
 *   - the document body / unfocused targets
 *
 * Pure / exported for unit tests.
 */
export function isScratchlistHotkeyBlockedTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false
    if (target.closest('[role="dialog"]') !== null) return true
    if (target instanceof HTMLInputElement) return true
    if (target instanceof HTMLSelectElement) return true
    if (target.closest('[data-composer-shortcut-input]')) return false
    // isContentEditable is the authoritative check in real browsers but
    // jsdom doesn't implement it; the attribute fallback covers both.
    if (target.isContentEditable === true) return true
    return target.getAttribute('contenteditable') === 'true'
}

/**
 * True when a global select-all shortcut (Ctrl/Cmd+A) should be left to
 * the browser default: focus is inside the rich composer
 * (contentEditable), a textarea (the fallback composer), a single-line
 * input/select, or a modal dialog. In every other case the app takes
 * over the shortcut because Chromium's SelectAll collapses to an empty
 * caret when the page contains a contenteditable (the rich composer)
 * but focus is outside it — plain Ctrl+A would select nothing and
 * Ctrl+C would copy nothing (see applyGlobalSelectAll).
 *
 * Deliberately differs from isScratchlistHotkeyBlockedTarget: textareas
 * are blocked here (textarea select-all works natively) while the
 * scratchlist hotkey must keep firing from the composer textarea.
 *
 * Pure / exported for unit tests.
 */
export function isSelectAllTargetBlocked(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false
    if (target.closest('[role="dialog"]') !== null) return true
    if (target instanceof HTMLInputElement) return true
    if (target instanceof HTMLTextAreaElement) return true
    if (target instanceof HTMLSelectElement) return true
    // isContentEditable is the authoritative check in real browsers but
    // jsdom doesn't implement it; the attribute fallback also covers
    // `plaintext-only` composers, which is what the rich composer uses
    // on modern Chromium.
    if (target.isContentEditable === true) return true
    const contenteditable = target.getAttribute('contenteditable')
    return contenteditable !== null && contenteditable !== 'false'
}

export function findFilesPanelForSelectAll(target: EventTarget | null): HTMLElement | null {
    const panelOf = (node: Node | null | undefined): HTMLElement | null => {
        const element = node instanceof Element ? node : node?.parentElement
        return element?.closest<HTMLElement>('[data-session-files-panel]') ?? null
    }
    return panelOf(target instanceof Node ? target : null)
        ?? panelOf(window.getSelection()?.anchorNode)
}

/**
 * Chromium quirk: when a page contains a contenteditable element (the
 * rich composer), Ctrl/Cmd+A with focus OUTSIDE the editable collapses
 * to an empty caret instead of selecting the page — Ctrl+C then copies
 * nothing. Reproduced in headless and headed Chrome with both
 * `contenteditable="true"` and `"plaintext-only"`; the bare presence of
 * the editable root is what breaks SelectAll, while focus inside it
 * selects the composer text correctly.
 *
 * This takes over Ctrl/Cmd+A whenever focus is outside the composer
 * (see isSelectAllTargetBlocked) and selects the message thread
 * manually, so select-all + copy restores the expected
 * "select the conversation" behavior.
 *
 * Returns true when the keystroke was handled (preventDefault + range
 * selection). Pure / exported for unit tests and the Playwright fixture.
 */
export function applyGlobalSelectAll(e: KeyboardEvent): boolean {
    if (e.defaultPrevented || e.repeat) return false
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return false
    if (e.key !== 'a' && e.key !== 'A') return false
    if (isSelectAllTargetBlocked(e.target)) return false
    // With the files panel open beside the chat, select the pane the user is
    // working in: clicking file text can leave focus on <body>, so the
    // current selection's anchor counts as well as the key target.
    const filesPanel = findFilesPanelForSelectAll(e.target)
    // The thread container is rendered by HappyThread; its class is the
    // stable handle between the page-level shortcut and the message DOM.
    const scope = filesPanel
        ? filesPanel.querySelector<HTMLElement>('[data-berry-file-scroll]') ?? filesPanel
        : document.querySelector<HTMLElement>('.happy-thread-messages')
    if (!scope || !scope.textContent) return false
    e.preventDefault()
    const range = document.createRange()
    range.selectNodeContents(scope)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    return true
}

/**
 * Decide whether a submit should be routed to the per-session scratchlist
 * or to the regular chat send. Scratchlist entries support text and hub-
 * stored attachments; scheduled sends still fall through to chat.
 *
 * Chat-path chips attached before scratchlist mode are migrated in the
 * park-before-clear path (`prepareScratchlistParkAttachments`, #1226).
 * This predicate still rejects non-hub paths as a fail-closed backstop
 * for any leftover composer.send() route.
 *
 * Pure / exported so it can be unit tested without mounting SessionChat.
 */
export function shouldRouteToScratchlist(
    scratchlistMode: boolean,
    attachments: AttachmentMetadata[] | undefined,
    scheduledAt: number | null | undefined,
): boolean {
    if (!scratchlistMode) return false
    if (scheduledAt != null) return false
    // Only park when every attachment is already hub-resident. Composer
    // uploads made before scratchlist mode was enabled still have normal
    // CLI paths; the hub rejects those as scratchlist metadata.
    return (attachments ?? []).every((att) => isHubScratchlistAttachmentPath(att.path))
}

export function mergeStagedAttachmentsInOrder(
    attachments: readonly AttachmentMetadata[],
    staged: readonly AttachmentMetadata[],
): AttachmentMetadata[] {
    const stagedById = new Map(staged.map((attachment) => [attachment.id, attachment]))
    return attachments.map((attachment) => stagedById.get(attachment.id) ?? attachment)
}

export function isUninvokedScheduledMessage(message: DecryptedMessage): boolean {
    return message.invokedAt == null && message.scheduledAt != null
}

/**
 * Watches for incoming `abort-restore` events (emitted by the PTY launcher
 * when the user aborts a running turn) and surfaces the aborted prompt text —
 * carried on the event itself — via the existing sendError path
 * (onAbortRestore prop). Acts only when no user message has been sent after the
 * abort-restore event, so we never replay a prompt the user already resubmitted.
 */
export function AbortRestoreConsumer(props: {
    messages: NormalizedMessage[]
    onAbortRestore: (text: string) => void
}) {
    const lastHandledIdRef = useRef<string | null>(null)

    useEffect(() => {
        // Walk backwards: find an abort-restore event with no user message after it.
        // If a user message comes after the abort-restore, the restore was already
        // acted on — treat it as consumed regardless of page reload.
        let abortRestore: { id: string; text: string } | null = null
        for (let i = props.messages.length - 1; i >= 0; i--) {
            const msg = props.messages[i]
            if (!msg) continue
            if (msg.role === 'user') break  // user message after abort-restore → stale
            if (msg.role !== 'event') continue
            if (msg.content.type === 'abort-restore') {
                // The exact in-flight prompt rides on the event; no need to guess
                // it by scanning historical user turns.
                const text = typeof msg.content.text === 'string' ? msg.content.text : ''
                abortRestore = { id: msg.id, text }
                break
            }
        }
        if (!abortRestore) return
        if (lastHandledIdRef.current === abortRestore.id) return
        lastHandledIdRef.current = abortRestore.id

        // Surface it via the sendError path so HappyComposer restores it the
        // same way it handles a failed send.
        if (abortRestore.text.length > 0) {
            props.onAbortRestore(abortRestore.text)
        }
    }, [props.messages, props.onAbortRestore])

    return null
}

/**
 * Mounts the per-session scratchlist DRAWER (composer-controlled).
 *
 * The drawer renders only when the operator toggles into "scratchlist
 * mode" via the notepad icon in the composer toolbar. While in that mode:
 * - drawer (this component) is visible above the composer
 * - composer's send button repaints amber (handled in ComposerButtons)
 * - SessionChat's wrapped onSend routes adds into the scratchlist
 *
 * Entries state is owned by SessionChat's useScratchlist() so the
 * composer-toolbar counter and the drawer share one source of truth.
 */
export function ScratchlistDrawerHost(props: {
    sessionId: string
    api: ApiClient
    entries: ReturnType<typeof useHubScratchlist>['entries']
    onMove: ReturnType<typeof useHubScratchlist>['move']
    onDelete: ReturnType<typeof useHubScratchlist>['remove']
    onSend: (
        text: string,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        deliveryMode?: MessageDeliveryMode,
    ) => Promise<boolean | SendMessageAcceptance>
    onExitScratchlistMode: () => void
    disabled?: boolean
}) {
    const assistantApi = useAui()
    const handlePromoteToComposer = useCallback(async (entry: ScratchlistEntry) => {
        if (props.disabled) return
        assistantApi.composer().setText(entry.text)
        // Exit scratchlist mode before rehydrating attachments so addAttachment
        // uses the normal chat upload adapter (not the scratchlist hub adapter).
        flushSync(() => {
            props.onExitScratchlistMode()
        })
        if (entry.attachments && entry.attachments.length > 0) {
            await rehydrateScratchlistAttachmentsToComposer(
                props.api,
                props.sessionId,
                entry.attachments,
                assistantApi.composer()
            )
        }
    }, [assistantApi, props.api, props.disabled, props.onExitScratchlistMode, props.sessionId])
    const handlePromoteToQueue = useCallback(async (entry: ScratchlistEntry) => {
        if (props.disabled) return false
        let attachments: AttachmentMetadata[] | undefined
        if (entry.attachments && entry.attachments.length > 0) {
            attachments = await stageScratchlistAttachmentsForComposeSend(
                props.api,
                props.sessionId,
                entry.attachments
            )
        }
        // This action is explicitly labelled “Send to queue”. It must retain
        // that contract even when the Pi session is actively thinking.
        const accepted = await props.onSend(entry.text, attachments, undefined, 'queue')
        if (accepted) {
            props.onExitScratchlistMode()
        }
        return Boolean(accepted)
    }, [props.api, props.disabled, props.onSend, props.onExitScratchlistMode, props.sessionId])
    return (
        <ScratchlistDrawer
            entries={props.entries}
            sessionId={props.sessionId}
            api={props.api}
            onMove={props.onMove}
            onDelete={props.onDelete}
            onPromoteToComposer={handlePromoteToComposer}
            onPromoteToQueue={handlePromoteToQueue}
            disabled={props.disabled}
        />
    )
}

export function buildGoalStateMessages(
    messages: DecryptedMessage[]
): DecryptedMessage[] {
    return messages.filter((message) => !isUninvokedScheduledMessage(message))
}

/**
 * Keep the latest completed fork boundary available while reading history.
 * The history window can no longer contain the tail after older pages are
 * loaded, so recomputing a boundary from that window would either hide the
 * current Fork action or incorrectly mark an older message as current.
 * A live tail revision invalidates the remembered boundary until tail view
 * observes the authoritative current boundary again.
 */
export type CompletedBoundaryMemory = {
    id: string | null
    tailRevision: number
    sessionId?: string
    canonicalBlocks?: readonly ChatBlock[]
    visibleBlocks?: readonly VisibleChatBlock[]
}

export type BoundaryProjection = {
    sessionId: string
    canonicalBlocks: readonly ChatBlock[]
    visibleBlocks: readonly VisibleChatBlock[]
    isRunning: boolean
}

export function renderedResponseGroups(blocks: readonly VisibleChatBlock[]): { id: string; keys: string[] }[] {
    const groups: { id: string; keys: string[] }[] = []
    let group: { id: string; keys: string[] } | null = null
    for (const { block, threadMessageId } of assignThreadMessageIds(blocks)) {
        if (visibleBlockRole(block) !== 'assistant') { group = null; continue }
        if (!group) { group = { id: threadMessageId, keys: [] }; groups.push(group) }
        group.keys.push(...(block.kind === 'tool-group' ? block.tools.map(responseBlockKey) : [responseBlockKey(block)]))
    }
    return groups
}

export function resolveLatestCompletedBoundaryIdForView(
    viewMode: 'tail' | 'history',
    currentTailBoundaryId: string | null,
    rememberedTailBoundary: CompletedBoundaryMemory | null,
    currentTailRevision: number,
    projection?: BoundaryProjection
): string | null {
    if (viewMode === 'tail') return currentTailBoundaryId
    const memory = rememberedTailBoundary
    if (!memory || memory.tailRevision !== currentTailRevision) return null
    if (!projection) return memory.id
    if (projection.isRunning || memory.sessionId !== projection.sessionId
        || !memory.id || !memory.canonicalBlocks || !memory.visibleBlocks) return null

    // User boundaries retain their canonical identity through either projection.
    const rememberedUser = assignThreadMessageIds(memory.visibleBlocks).find(({ block, threadMessageId }) =>
        threadMessageId === memory.id && visibleBlockRole(block) === 'user')
    if (rememberedUser && rememberedUser.block.kind !== 'tool-group') {
        const identity = JSON.stringify(responseBlockIdentity(rememberedUser.block))
        const matches = assignThreadMessageIds(projection.visibleBlocks).filter(({ block }) =>
            block.kind !== 'tool-group' && visibleBlockRole(block) === 'user'
            && JSON.stringify(responseBlockIdentity(block)) === identity)
        return matches.length === 1 ? matches[0].threadMessageId : null
    }

    const rememberedCard = renderedResponseGroups(memory.visibleBlocks).find(group => group.id === memory.id)
    if (!rememberedCard) return null
    const originals = getAssistantResponseGroups(memory.canonicalBlocks).filter(group =>
        rememberedCard.keys.every(key => group.blocks.some(block => responseBlockKey(block) === key)))
    if (originals.length !== 1 || !hasUnambiguousResponseOwner(originals[0])) return null
    const signature = responseGroupIdentity(originals[0])
    const matches = getAssistantResponseGroups(projection.canonicalBlocks).filter(group =>
        hasUnambiguousResponseOwner(group) && responseGroupIdentity(group) === signature)
    if (matches.length !== 1) return null
    const keys = new Set(matches[0].blocks.map(responseBlockKey))
    if (keys.size !== matches[0].blocks.length || matches[0].blocks.some(block => !block.id.trim())) return null
    const cards = renderedResponseGroups(projection.visibleBlocks).filter(group => group.keys.every(key => keys.has(key)))
    // A hidden event can join distinct original groups into one card. Its extra
    // keys fail the subset check above; do not invent current ownership.
    return cards.length === 1 ? cards[0].id : null
}

export type PendingRequestNavigation = {
    requestId: string
    version: number
    fromRoute: boolean
}

export type PendingRequestTarget = {
    messageId: string
    version: number
    fromRoute: boolean
}

export type SessionChatProps = {
    checkingSession?: boolean
    readThroughRevision?: number
    api: ApiClient
    titleSuggestionAvailable?: boolean
    session: Session
    cursorChatOnDisk?: boolean
    reopenDisabledReason?: string
    reopenHint?: string
    messages: DecryptedMessage[]
    messagesWarning: string | null
    /** Structured paging failure (older/newer/context) for localized retry UI. */
    messagesPageLoadError?: PageLoadError | null
    /** What the load of the messages looks like to the reader: loading, failed, empty, current. */
    messagesLoadStatus?: MessageWindowLoadStatus
    /** Load the messages again after a failed load. */
    onRetryLoad?: () => void
    hasMoreMessages: boolean
    hasMoreNewerMessages?: boolean
    isSyncingTail: boolean
    /** Cached re-entry: the authoritative latest-page fetch is still in flight. */
    isCatchingUpFromCache: boolean
    /** Cached re-entry of a hydrated tail window: first frame can render at the bottom before the sync settles. */
    cachedTailFirstFrame: boolean
    isLoadingMoreMessages: boolean
    isSending: boolean
    viewMode: 'tail' | 'history'
    messagesVersion: number
    historyVersion: number
    tailRevision: number
    onBack: () => void
    onRefresh: () => void | Promise<void>
    onLoadMore: (
        onBeforeApply?: (historyVersion: number) => boolean,
        options?: { resolvePreserveMessageId?: () => string | null }
    ) => Promise<OlderLoadOutcome>
    onLoadNewer?: (resolvePreserveMessageId?: () => string | null) => Promise<boolean>
    onCancelLoadMore: () => void
    // Returns the accepted mutation's attempt id, or false when
    // pre-mutation guards (no-api / no-session / pending) rejected the call OR async
    // inactive-session resume failed. Composer state that should only be cleared on
    // actual send (pendingSchedule) must await this — see handleSend below.
    onSend: (
        text: string,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        deliveryMode?: MessageDeliveryMode,
    ) => Promise<SendMessageAcceptance | false>
    resolveSessionIdForUpload?: (sessionId: string) => Promise<string>
    onUploadSessionResolved?: (sessionId: string) => void
    /** Inactive-session resume for voice dictation direct-sends; see HappyComposer. */
    resolveSessionIdForVoice?: (sessionId: string) => Promise<{ sessionId: string; resumed: boolean }>
    /** Navigate/seed after a voice direct-send resumed an inactive session. */
    onVoiceSessionResolved?: (sessionId: string) => void
    onViewModeChange: (mode: 'tail' | 'history') => void
    onJumpToTail: () => void
    onRetryMessage?: (localId: string) => void
    /** Stops the send of a message whose POST is still in flight (useSendMessage). */
    onCancelSending?: (localId: string) => 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false
    /** Whether the composer has to wait before the next send; defaults to `isSending`. */
    composerLocked?: boolean
    autocompleteSuggestions?: SuggestionHandler
    availableSlashCommands?: readonly SlashCommand[]
    // The latest send the hub rejected (4xx/5xx/network).  When set, the
    // composer is asked to restore the typed text and surface an inline
    // error -- see HappyComposer.  Cleared by `onClearSendError` once the
    // user dismisses or starts editing.
    sendError?: ComposerSendError | null
    onClearSendError?: () => void
    onSuppressSendErrorRestore?: (id: number) => void
    /** The composer could not take a failed send's text back (it holds a draft): keep the message as a failed row. */
    onSendErrorNotRestored?: (sendError: ComposerSendError) => void
    /** The composer holds the text of a failed send that was handed back to it: the sender need not carry it any more. */
    onSendErrorRestored?: (sendError: ComposerSendError) => void
    /** The composer refused a send before it left, since the page carries as many unsent sends as it keeps: to say why. */
    onSendBlocked?: (reason: 'outbox-full') => void
    initialOutlineOpen?: boolean
    onInitialOutlineConsumed?: () => void
    initialTargetMessageId?: string
    initialTargetMessageQuery?: string
    searchRequestId?: number
    initialPendingRequestId?: string
    onInitialPendingRequestConsumed?: () => void
    onLoadMessageContext?: (messageId: string) => Promise<boolean>
    onInitialTargetConsumed?: () => void
    onSearchTargetDismissed?: () => void
    // Called when an `abort-restore` event arrives and the composer is not empty,
    // so the caller can surface the aborted text via the existing sendError path.
    onAbortRestore?: (text: string) => void
}

/**
 * Public entry point. Thin wrapper around `SessionChatInner` keyed by
 * the session id so that ALL inner state - including the scratchlist
 * (entries + mode) and the assistant-ui runtime - resets atomically
 * when the operator navigates between sessions on the same route
 * (e.g. /sessions/A -> /sessions/B).
 *
 * Without the key, React reuses the same component instance, and
 * effects run AFTER the first paint of the new session. That window
 * briefly renders the new session with the previous session's
 * scratchlist entries / drawer-open state, which is the bot finding
 * on PR #798 (PRRT_kwDOQuQOSc6HHOsa). The keyed wrapper is the
 * canonical React pattern for "fully reset state on prop change"; it
 * supersedes the effect-based mode-reset that previously lived in
 * SessionChatInner.
 */

export function QueuedActionsBridge(props: { capture: (actions: QueuedMessageActions | null) => void }) {
    const actions = useOptionalQueuedMessageActions()
    const { capture } = props
    useEffect(() => {
        capture(actions)
    }, [actions, capture])
    return null
}
