import { useState } from 'react'
import { MessagePrimitive, useAuiState } from '@assistant-ui/react'
import type { AgentEvent } from '@/chat/types'
import type { HappyChatMessageMetadata } from '@/lib/assistant-runtime'
import { getConversationMessageAnchorId } from '@/chat/outline'
import { MessageTimestamp } from '@/components/AssistantChat/messages/MessageTimestamp'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { CodeBlock } from '@/components/CodeBlock'
import { parseGoalStatusMessage } from '@/components/ToolCard/goalTools'
import { GoalSummary } from '@/components/ToolCard/views/GoalView'
import { useTranslation } from '@/lib/use-translation'
import { NoticeCard } from '@/components/NoticeCard'
import { SystemEventNotice } from '@/components/SystemEventNotice'
import { MessageSquareIcon, PackageIcon } from '@/components/ToolCard/icons'

export function formatTokenDelta(event: AgentEvent | undefined): string | null {
    if (!event || event.type !== 'compact-summary') return null
    const token = (value: unknown): number | undefined =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
    const before = token(event.tokensBefore)
    const after = token(event.tokensAfter)
    const estimatedAfter = after === undefined ? token(event.estimatedTokensAfter) : undefined
    if (before !== undefined && after !== undefined) return `${before.toLocaleString()} → ${after.toLocaleString()} tokens`
    if (before !== undefined && estimatedAfter !== undefined) return `${before.toLocaleString()} → ~${estimatedAfter.toLocaleString()} tokens (estimated after)`
    if (before !== undefined) return `${before.toLocaleString()} tokens before`
    if (after !== undefined) return `${after.toLocaleString()} tokens after`
    if (estimatedAfter !== undefined) return `~${estimatedAfter.toLocaleString()} tokens after (estimated)`
    return null
}

/**
 * Compaction summaries are long; keep them collapsed by default and let the
 * chevron reveal the body on demand, in the same notice card as every other
 * system event.
 */
export function CompactSummaryCard({ delta, text }: { delta: string | null; text: string }) {
    const [expanded, setExpanded] = useState(false)
    const { t } = useTranslation()
    const hasSummary = text.trim().length > 0
    // The title is never truncated: it wraps if needed. Token facts live on
    // their own line beneath it, so narrow phones still show the full title,
    // numbers and timestamp instead of squeezing one row into an ellipsis.
    const header = (
        <span className="flex w-full min-w-0 items-start gap-2">
            <span className="min-w-0 flex-1">
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span data-testid="compact-summary-title" className="break-words font-medium text-[var(--app-fg)]">
                        {t('system.contextCompacted')}
                    </span>
                    <MessageTimestamp className="ml-auto shrink-0 text-ui-sm font-normal text-[var(--app-fg-subtle)]" />
                </span>
                {delta ? (
                    <span
                        data-testid="compact-summary-delta"
                        className="mt-0.5 block break-words text-ui-sm font-normal tabular-nums text-[var(--app-fg-subtle)]"
                    >
                        {delta}
                    </span>
                ) : null}
            </span>
            {hasSummary ? (
                <svg
                    aria-hidden="true"
                    viewBox="0 0 16 16"
                    fill="none"
                    className={`mt-1 h-3.5 w-3.5 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`}
                >
                    <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
            ) : null}
        </span>
    )
    return (
        <NoticeCard
            inline
            testId="compact-summary-card"
            tone="info"
            icon={<PackageIcon className="h-4 w-4" />}
            titleClassName="flex-1 font-medium"
            title={hasSummary ? (
                <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setExpanded((v) => !v)}
                    className="-my-0.5 flex w-full min-w-0 items-start gap-2 py-0.5 text-left font-medium text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                >
                    {header}
                </button>
            ) : header}
        >
            {hasSummary && expanded ? (
                <div className="max-h-96 overflow-y-auto pr-1">
                    <MarkdownRenderer standalone content={text} />
                </div>
            ) : null}
        </NoticeCard>
    )
}

export function HappySystemMessage() {
    const { t } = useTranslation()
    const role = useAuiState((s) => s.message.role)
    const messageId = useAuiState((s) => s.message.id)
    const sourceMessageIds = useAuiState((s) => {
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.sourceMessageIds
    })
    const text = useAuiState((s) => {
        if (s.message.role !== 'system') return ''
        return s.message.content[0]?.type === 'text' ? s.message.content[0].text : ''
    })
    const event = useAuiState((s) => {
        if (s.message.role !== 'system') return null
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.kind === 'event' ? custom.event : undefined
    })
    const compactSummary = useAuiState((s) => {
        if (s.message.role !== 'system') return undefined
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.kind === 'compact-summary' ? custom.event : undefined
    })

    if (role !== 'system') return null

    const goalMessage = event?.type === 'message' && typeof event.message === 'string' ? event.message : null
    const goal = goalMessage !== null ? parseGoalStatusMessage(goalMessage) : null
    if (goal && goalMessage !== null) {
        return (
            <MessagePrimitive.Root id={getConversationMessageAnchorId(messageId)} className="scroll-mt-4 py-1">
                <NoticeCard
                    inline
                    testId="goal-status-card"
                    tone="info"
                    icon={<MessageSquareIcon className="h-4 w-4" />}
                    title={t('session.status.goal')}
                    subtitle={<MessageTimestamp className="text-ui-sm font-normal" />}
                >
                    <GoalSummary result={goal} surface="inline" />
                    <details className="mt-3 min-w-0">
                        <summary className="cursor-pointer py-1">{t('tool.goal.raw')}</summary>
                        <CodeBlock code={goalMessage} language="json" />
                    </details>
                </NoticeCard>
            </MessagePrimitive.Root>
        )
    }

    // Available summary/token facts determine the presentation. A boundary
    // without either remains an ordinary status notice.
    if (compactSummary && compactSummary.type === 'compact-summary') {
        const delta = formatTokenDelta(compactSummary)
        return (
            <MessagePrimitive.Root id={getConversationMessageAnchorId(messageId)} className="scroll-mt-4 py-1">
                <CompactSummaryCard delta={delta} text={text} />
            </MessagePrimitive.Root>
        )
    }

    const noticeEvent: AgentEvent = event ?? { type: 'message', message: text }
    return (
        <MessagePrimitive.Root
            id={getConversationMessageAnchorId(messageId)}
            data-berry-source-message-ids={sourceMessageIds?.join(' ') || undefined}
            className="scroll-mt-4 py-1"
        >
            <SystemEventNotice
                event={noticeEvent}
                testId={`system-event-${messageId}`}
                subtitle={<MessageTimestamp className="text-ui-sm font-normal" />}
            />
        </MessagePrimitive.Root>
    )
}
