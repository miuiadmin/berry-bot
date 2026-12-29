import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AssistantRuntimeProvider, ThreadPrimitive } from '@assistant-ui/react'
import type { Session } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { useHappyRuntime } from '@/lib/assistant-runtime'
import { HappyAssistantMessage } from './AssistantMessage'
import { HappyUserMessage } from './UserMessage'
import { HappySystemMessage } from './SystemMessage'
import { HappyChatProvider } from '@/components/AssistantChat/context'
import { ASSISTANT_MESSAGE_VISIBLE_PARTS } from './AssistantMessageContent'

afterEach(() => cleanup())

function Harness(props: { blocks: unknown[]; activeTargetMessageId?: string | null }) {
    const session = { id: 'parts-window', active: true, thinking: false } as Session
    const runtime = useHappyRuntime({
        session,
        blocks: props.blocks as never,
        messagesVersion: 1,
        historyVersion: 0,
        isSending: false,
        isRunning: false,
        onSendMessage: vi.fn(),
        onAbort: vi.fn(async () => {}),
    })
    return (
        <I18nProvider>
            <AssistantRuntimeProvider runtime={runtime}>
                <HappyChatProvider value={{
                    api: {} as never,
                    sessionId: 'parts-window',
                    metadata: null,
                    terminalToolDisplayMode: 'compact',
                    showSessionSummaryInChat: false,
                    disabled: false,
                    activeTargetMessageId: props.activeTargetMessageId ?? null,
                    onRefresh: () => {},
                    hasMoreMessages: false,
                    isSyncingTail: false,
                    isLoadingMoreMessages: false,
                    loadOlderMessagesPreservingScroll: async () => 'terminal-stop',
                }}>
                    <ThreadPrimitive.Root>
                        <ThreadPrimitive.Messages components={{
                            AssistantMessage: HappyAssistantMessage,
                            UserMessage: HappyUserMessage,
                            SystemMessage: HappySystemMessage,
                        }} />
                    </ThreadPrimitive.Root>
                </HappyChatProvider>
            </AssistantRuntimeProvider>
        </I18nProvider>
    )
}

function textBlocks(count: number) {
    return [
        { kind: 'user-text', id: 'u1', localId: null, createdAt: 1, invokedAt: 1, text: 'go' },
        ...Array.from({ length: count }, (_, index) => ({
            kind: 'agent-text',
            id: `a${index}`,
            localId: null,
            createdAt: 2 + index,
            invokedAt: 2,
            text: `part-${index}`,
        })),
    ]
}

describe('AssistantMessageContent part window', () => {
    it('mounts only the tail parts of a long joined assistant card and expands on click', () => {
        const total = ASSISTANT_MESSAGE_VISIBLE_PARTS + 12
        render(<Harness blocks={textBlocks(total)} />)

        expect(screen.getByText(`part-${total - 1}`)).toBeTruthy()
        expect(screen.queryByText('part-0')).toBeNull()
        const earlier = screen.getByRole('button', { name: /12 earlier items/ })
        fireEvent.click(earlier)
        expect(screen.getByText('part-0')).toBeTruthy()
        expect(screen.queryByRole('button', { name: /earlier items/ })).toBeNull()
    })

    it('mounts every part when the message holds the active search target', () => {
        const total = ASSISTANT_MESSAGE_VISIBLE_PARTS + 12
        render(<Harness blocks={textBlocks(total)} activeTargetMessageId="a0" />)
        expect(screen.getByText('part-0')).toBeTruthy()
    })

    it('expands every part for a share snapshot event', () => {
        const total = ASSISTANT_MESSAGE_VISIBLE_PARTS + 12
        const { container } = render(<Harness blocks={textBlocks(total)} />)
        expect(screen.queryByText('part-0')).toBeNull()
        const root = container.querySelector('[data-berry-message-role="assistant"]')
        expect(root).toBeTruthy()
        root!.dispatchEvent(new CustomEvent('berry-expand-all-parts', { bubbles: true }))
        expect(screen.getByText('part-0')).toBeTruthy()
    })

    it('keeps the stock content path for a short message', () => {
        render(<Harness blocks={textBlocks(3)} />)
        expect(screen.getByText('part-0')).toBeTruthy()
        expect(screen.getByText('part-2')).toBeTruthy()
        expect(screen.queryByRole('button', { name: /earlier items/ })).toBeNull()
    })
})
