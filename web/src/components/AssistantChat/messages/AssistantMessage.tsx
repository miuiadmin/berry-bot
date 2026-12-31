import { SuppressReplyLightContext, ThinkingIndicator } from '../ThinkingIndicator'
import { memo, useContext, useRef } from 'react'
import { MessagePrimitive, useAuiState, type TextMessagePart } from '@assistant-ui/react'
import { Reasoning, ReasoningGroup } from '@/components/assistant-ui/reasoning'
import { HappyToolMessage } from '@/components/AssistantChat/messages/ToolMessage'
import { CliOutputBlock } from '@/components/CliOutputBlock'
import type { HappyChatMessageMetadata } from '@/lib/assistant-runtime'
import { getAssistantCopyText } from '@/components/AssistantChat/messages/assistantCopyText'
import { getConversationMessageAnchorId } from '@/chat/outline'
import { CodexReviewCard } from '@/components/AssistantChat/messages/CodexReviewCard'
import { MessageActions, isConversationHistoryBlocked } from '@/components/AssistantChat/messages/MessageActions'
import { useHappyChatContext } from '@/components/AssistantChat/context'
import { NotifySummaryText } from '@/components/AssistantChat/messages/NotifySummaryText'
import { useSessionSummaryInChat } from '@/hooks/useSessionSummaryInChat'
import { AssistantMessageContent } from '@/components/AssistantChat/messages/AssistantMessageContent'
import { MessageChangeSummaryPanel } from '@/components/AssistantChat/messages/MessageChangeSummaryPanel'

const TOOL_COMPONENTS = {
    Fallback: HappyToolMessage
} as const

const MESSAGE_PART_COMPONENTS = {
    Text: NotifySummaryText,
    Reasoning: Reasoning,
    ReasoningGroup: ReasoningGroup,
    tools: TOOL_COMPONENTS
} as const

// Subscribe only the temporary slot to this transient state, not every
// historical answer in the window.
function WaitingForReply() {
    const running = useAuiState(s => s.thread.isRunning && s.thread.messages.at(-1)?.id === s.message.id)
    const suppressed = useContext(SuppressReplyLightContext)
    return running && !suppressed ? <ThinkingIndicator className="h-5 self-start px-1" /> : null
}

// Message rows are rendered with no props (assistant-ui resolves data via
// context), so memo() makes each row bail out when the surrounding thread
// re-renders for unrelated reasons (scroll state, dialogs, polling). Data
// updates still flow through the useAuiState subscriptions below.
export const HappyAssistantMessage = memo(function HappyAssistantMessage() {
    const ctx = useHappyChatContext()
    const showSessionSummaryInChat = useSessionSummaryInChat()
    const rootRef = useRef<HTMLDivElement>(null)
    const messageId = useAuiState((s) => s.message.id)
    const isOptimisticPlaceholder = useAuiState(({ message }) => (
        message.role === 'assistant' && message.metadata.isOptimistic === true && message.content.length === 0
    ))
    const elementId = getConversationMessageAnchorId(messageId)
    const sourceMessageIds = useAuiState((s) => {
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.sourceMessageIds
    })
    const isCliOutput = useAuiState((s) => {
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.kind === 'cli-output'
    })
    const codexReview = useAuiState((s) => {
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.kind === 'codex-review' ? custom.review : undefined
    })
    const cliText = useAuiState((s) => {
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        if (custom?.kind !== 'cli-output') return ''
        return s.message.content.find((part): part is TextMessagePart => part.type === 'text')?.text ?? ''
    })
    const toolOnly = useAuiState((s) => {
        if (s.message.role !== 'assistant') return false
        const parts = s.message.content
        return parts.length > 0 && parts.every((part) => part.type === 'tool-call')
    })
    const copyText = useAuiState((s) => {
        if (s.message.role !== 'assistant') return ''
        return getAssistantCopyText(s.message.content, {
            stripNotifySummary: !showSessionSummaryInChat
        })
    })

    const durationMs = useAuiState(({ message }) => (message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined)?.durationMs)
    const usage = useAuiState(({ message }) => (message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined)?.usage)
    const messageModel = useAuiState(({ message }) => (message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined)?.model)
    const turnCount = useAuiState(({ message }) => (message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined)?.turnCount)
    const roundSummary = useAuiState(({ message }) => (message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined)?.roundSummary)
    const workHeader = useAuiState(({ message }) => (message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined)?.workHeader)
    const fileChanges = useAuiState(({ message }) => (message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined)?.fileChanges)

    // The first token has no timestamp or actions yet. Render just the live
    // status in the runtime's temporary slot, never a synthetic message.
    if (isOptimisticPlaceholder) return <WaitingForReply />

    const metadata = { durationMs, usage, model: messageModel ?? null, turnCount, roundSummary }

    const historyLocked = isConversationHistoryBlocked(ctx.metadata)
    const history = historyLocked ? undefined : ctx.metadata?.capabilities?.conversationHistory
    const historicalForkLocalId = ctx.assistantForkPoints?.get(messageId)
    const showForkCurrent = Boolean(
        !historyLocked
        && (history?.forkCurrent || ctx.allowInactiveFork)
        && ctx.isLatestCompletedBoundary?.(messageId)
        && (!ctx.disabled || ctx.allowInactiveFork === true)
        && ctx.onForkConversation
    )
    const showHistoricalFork = Boolean(
        !showForkCurrent
        && history?.forkAtMessage
        && historicalForkLocalId
        && (!ctx.disabled || ctx.allowInactiveFork === true || ctx.dshHistoricalFork === true)
        && ctx.onForkConversation
    )

    const targetId = ctx.activeTargetMessageId?.trim()
    const expandPartsForTarget = Boolean(
        targetId
        && (sourceMessageIds?.includes(targetId)
            || (sourceMessageIds === undefined && messageId === targetId))
    )
    const rootClass = toolOnly
        ? 'py-1 min-w-0 max-w-full overflow-x-hidden'
        : 'px-1 min-w-0 max-w-full overflow-x-hidden'

    return (
        <MessagePrimitive.Root
            ref={rootRef}
            id={elementId}
            data-berry-message-role="assistant"
            data-berry-source-message-ids={sourceMessageIds?.join(' ') || undefined}
            className={`happy-message ${rootClass} scroll-mt-4`}
        >
            {isCliOutput
                ? <CliOutputBlock text={cliText} />
                : codexReview
                    ? <CodexReviewCard review={codexReview} />
                    : (
                        <>
                            <AssistantMessageContent
                                components={MESSAGE_PART_COMPONENTS}
                                rootRef={rootRef}
                                expandForTarget={expandPartsForTarget}
                                workHeader={workHeader}
                            />
                            {fileChanges && fileChanges.files > 0 && workHeader?.running !== true ? (
                                <MessageChangeSummaryPanel
                                    summary={fileChanges}
                                    sessionId={ctx.sessionId}
                                    onOpenFile={ctx.openSessionFile}
                                />
                            ) : null}
                        </>
                    )}
            <MessageActions
                align="start"
                copyText={copyText || undefined}
                metadata={metadata}
                messageElementId={elementId}
                onBranch={!historyLocked && ctx.onBranchConversation && ctx.isLatestCompletedBoundary?.(messageId) === true
                    ? () => ctx.onBranchConversation?.() : undefined}
                showFork={showForkCurrent || showHistoricalFork}
                historyActionPending={ctx.historyActionPending}
                onFork={showForkCurrent
                    ? () => ctx.onForkConversation!()
                    : showHistoricalFork
                        ? () => ctx.onForkConversation!(historicalForkLocalId!)
                        : undefined}
            />
        </MessagePrimitive.Root>
    )
})
