import * as Popover from '@radix-ui/react-popover'
import { useContext, useState, type ReactNode } from 'react'
import { useAuiState } from '@assistant-ui/react'
import { CheckIcon, CopyIcon, ForkIcon, InfoIcon, RewindIcon } from '@/components/icons'
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard'
import { useTranslation } from '@/lib/use-translation'
import { MessageMetadata, buildMessageMetadataLabels, type MessageMetadataProps } from './MessageMetadata'
import { MessageTimestamp } from './MessageTimestamp'
import { cn } from '@/lib/utils'
import { ShareTurnButton } from './ShareTurnButton'
import { SuppressReplyLightContext, replyCaption, ThinkingIndicator } from '@/components/AssistantChat/ThinkingIndicator'
import { MessageActionButton } from './MessageActionButton'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import type { SessionMetadataSummary } from '@/types/api'

/**
 * Hub rejects all conversation history mutations while a Claude rewind branch is
 * unconfirmed or when native/hub transcripts have diverged.
 */
export function isConversationHistoryBlocked(
    metadata: SessionMetadataSummary | null | undefined
): boolean {
    return Boolean(metadata?.conversationHistoryDiverged || metadata?.claudeRewind)
}

export type MessageHistoryAction = {
    kind: 'forkCurrent' | 'forkAtMessage' | 'rewind'
    messageLocalId?: string
}

type MessageActionsProps = {
    align: 'start' | 'end'
    copyText?: string
    beforeShare?: ReactNode
    sendActions?: ReactNode
    metadata?: Omit<MessageMetadataProps, 'className'>
    messageElementId?: string
    onBranch?: () => void
    showFork?: boolean
    allowForkWhileRunning?: boolean
    showRewind?: boolean
    historyActionPending?: boolean
    onFork?: () => Promise<void>
    onRewind?: () => Promise<void>
}

type MessageActionsAuiState = {
    message: { id: string }
    thread?: {
        isRunning?: boolean
    } | null
}

/**
 * Primitive selector for `useAuiState` / `useSyncExternalStore`.
 * Must return an Object.is-stable value rather than a fresh object.
 *
 * @internal Exported for unit testing.
 */
export function selectThreadIsRunning(state: MessageActionsAuiState): boolean {
    return state.thread?.isRunning ?? false
}

type MessageActionsThreadState = MessageActionsAuiState & { thread?: { messages?: readonly { id: string }[] } | null }

/** Id of the newest message, as a primitive so the selector stays Object.is-stable. */
export function selectLastMessageId(state: MessageActionsThreadState): string | null {
    const messages = state.thread?.messages
    return messages && messages.length > 0 ? messages[messages.length - 1]!.id : null
}

export function MessageActions({
    align,
    copyText,
    beforeShare,
    sendActions,
    metadata,
    messageElementId,
    onBranch,
    showFork = false,
    allowForkWhileRunning = false,
    showRewind = false,
    historyActionPending = false,
    onFork,
    onRewind
}: MessageActionsProps) {
    const { copied, copy } = useCopyToClipboard()
    const { t } = useTranslation()
    const threadIsRunning = useAuiState((state) => selectThreadIsRunning(state))
    const currentMessageId = useAuiState((state) => state.message.id)
    const lastMessageId = useAuiState((state) => selectLastMessageId(state as MessageActionsThreadState))
    // The agent's own light: it belongs to the reply it is writing, so only that row carries it.
    const showsThinking = !useContext(SuppressReplyLightContext) && threadIsRunning && lastMessageId !== null && lastMessageId === currentMessageId
    const canCopy = Boolean(copyText)
    const hasMetadata = metadata ? buildMessageMetadataLabels(metadata).length > 0 : false
    const actionsLocked = historyActionPending

    const shareButton = messageElementId ? (
        <ShareTurnButton
            messageElementId={messageElementId}
            fallbackText={copyText}
        />
    ) : null

    const historyButtons = !actionsLocked ? (
        <>
            {onBranch && !threadIsRunning ? (
                <MessageActionButton label={t('branch.title')} onClick={onBranch} className="w-auto gap-1 px-1">
                    <ForkIcon className="h-3.5 w-3.5" />
                    <span className="text-[10px]">{t('branch.options')}</span>
                </MessageActionButton>
            ) : null}
            {showRewind && onRewind && !threadIsRunning ? (
                <MessageActionButton
                    label={t('message.rewind')}
                    onClick={() => { void onRewind() }}
                >
                    <RewindIcon className="h-3.5 w-3.5" />
                </MessageActionButton>
            ) : null}
            {showFork && onFork && (!threadIsRunning || allowForkWhileRunning) ? (
                <MessageActionButton
                    label={t('message.fork')}
                    data-testid="message-fork"
onClick={() => { void onFork() }}
                >
                    <ForkIcon className="h-3.5 w-3.5" />
                </MessageActionButton>
            ) : null}
        </>
    ) : null

    const copyButton = canCopy ? (
        <MessageActionButton
            label={copied ? t('message.copied') : t('message.copy')}
            onClick={() => copy(copyText!)}
        >
            {copied ? <CheckIcon className="h-3.5 w-3.5 text-green-500" /> : <CopyIcon className="h-3.5 w-3.5" />}
        </MessageActionButton>
    ) : null

    return (
        <>
            <div
                data-thinking={align === 'start' && showsThinking ? 'true' : undefined}
                data-send-failed={sendActions ? 'true' : undefined}
                className={cn(
                    'happy-message-actions mt-1 flex h-5 items-center gap-1',
                    align === 'end' ? 'justify-end' : 'justify-start'
                )}
            >
                {align === 'end' ? <DesktopTimestamp /> : null}
                {align === 'end' && hasMetadata && metadata ? <MessageInfoPopover metadata={metadata} /> : null}
                {align === 'end' ? beforeShare : null}
                {align === 'end' ? shareButton : null}
                {align === 'end' ? sendActions : null}
                {align === 'end' ? historyButtons : null}
                {align === 'end' ? copyButton : null}
                {align === 'start' && showsThinking ? <ThinkingIndicator className="mr-1" /> : null}
                {align === 'start' ? <DesktopTimestamp reply /> : null}
                {align === 'start' ? historyButtons : null}
                {align === 'start' && hasMetadata && metadata ? <MessageInfoPopover metadata={metadata} /> : null}
                {align === 'start' ? copyButton : null}
                {align === 'start' ? shareButton : null}
            </div>
        </>
    )
}

function DesktopTimestamp({ reply = false }: { reply?: boolean }) {
    return (
        <span className={cn('inline-flex items-center', reply ? 'mr-auto shrink-0' : 'ml-1')}>
            <MessageTimestamp className={cn(reply ? replyCaption : 'text-[10px] leading-none', 'text-[var(--app-hint)]')} />
        </span>
    )
}

function MessageInfoPopover({ metadata }: { metadata: Omit<MessageMetadataProps, 'className'> }) {
    const { t } = useTranslation()
    return (
        <Popover.Root>
            <Popover.Trigger asChild>
                <button
                    type="button"
                    title={t('message.info')}
                    aria-label={t('message.info')}
                    className="flex h-5 w-5 items-center justify-center rounded text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                >
                    <InfoIcon className="h-3.5 w-3.5" />
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    side="bottom"
                    align="start"
                    sideOffset={6}
                    collisionPadding={8}
                    className="z-50 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 shadow-lg"
                >
                    <MessageMetadata {...metadata} />
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
