import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState, type ComponentProps } from 'react'
import { I18nProvider } from '@/lib/i18n-context'
import {
    ConversationOutlinePanel,
    anchorMessageIdFromAnchor,
    cancelResidualScrollMomentum,
    captureScrollAnchor,
    getHistoryCoverageRetryDelay,
    getPullToLoadState,
    getScrollIntent,
    getScrollToBottomButtonVisibility,
    hasUserScrollPriority,
    isNestedScrollEvent,
    locateOutlineTargetMessage,
    prependMissingUserSnapshot,
    restoreScrollAnchor,
    shouldLoadOlderForViewport,
    shouldCancelInitialScrollSettling,
    shouldRenderScrollToBottomButton,
    shouldShowScrollToBottomButton,
    ThreadMessagesById,
    THREAD_RENDER_PRELOAD_PX,
    THREAD_RENDER_WINDOW_ROWS,
    initialThreadRenderStart,
    threadIdMatchesSourceMessage,
    threadWindowGuardInReach,
    type ThreadRenderWindowHandle,
} from '@/components/AssistantChat/HappyThread'
import { AssistantRuntimeProvider, useAuiState, useExternalStoreRuntime } from '@assistant-ui/react'
import type { ThreadMessageLike } from '@assistant-ui/react'
import type { ConversationOutlineItem } from '@/chat/outline'
import { HappyChatProvider, type HappyChatContextValue } from '@/components/AssistantChat/context'
import { HappyAssistantMessage } from '@/components/AssistantChat/messages/AssistantMessage'

const outlineItems: ConversationOutlineItem[] = [
    {
        id: 'outline:user-text:m1',
        targetMessageId: 'user-text:m1',
        kind: 'user',
        label: 'Implement the panel',
        createdAt: 1000
    },
    {
        id: 'outline:user-text:m2',
        targetMessageId: 'user-text:m2',
        kind: 'user',
        label: 'Second user prompt',
        createdAt: 2000
    }
]

describe('nested scroll event ownership', () => {
    it('recognizes events from a nested scroll viewport and its descendants', () => {
        const nested = document.createElement('div')
        nested.dataset.berryNestedScroll = 'true'
        const child = document.createElement('span')
        child.textContent = 'reasoning'
        nested.append(child)
        document.body.append(nested)

        const nestedEvent = new Event('wheel')
        Object.defineProperty(nestedEvent, 'target', { value: nested })
        const childEvent = new Event('keydown')
        Object.defineProperty(childEvent, 'target', { value: child })

        expect(isNestedScrollEvent(new WheelEvent('wheel'))).toBe(false)
        expect(isNestedScrollEvent(nestedEvent)).toBe(true)
        expect(isNestedScrollEvent(childEvent)).toBe(true)

        nested.remove()
    })
})

describe('ThreadMessagesById', () => {
    it('does not crash when rewind shortens the transcript and then clears it', async () => {
        type TestMessage = { id: string; role: 'user' | 'assistant'; text: string }
        let setMessages!: (messages: TestMessage[]) => void
        function Harness() {
            const [messages, updateMessages] = useState<TestMessage[]>([
                { id: 'user-1', role: 'user', text: 'first' },
                { id: 'assistant-1', role: 'assistant', text: 'answer' },
                { id: 'user-2', role: 'user', text: 'second' },
                { id: 'assistant-2', role: 'assistant', text: 'second answer' }
            ])
            setMessages = updateMessages
            const runtime = useExternalStoreRuntime({
                messages,
                convertMessage: (message): ThreadMessageLike => ({
                    id: message.id,
                    role: message.role,
                    content: [{ type: 'text', text: message.text }]
                }),
                onNew: async () => {}
            })
            return (
                <AssistantRuntimeProvider runtime={runtime}>
                    <ThreadMessagesById components={{
                        UserMessage: () => <div data-testid="user-message" />,
                        AssistantMessage: () => <div data-testid="assistant-message" />,
                        SystemMessage: () => <div data-testid="system-message" />
                    }} />
                </AssistantRuntimeProvider>
            )
        }

        render(<Harness />)
        expect(screen.getAllByTestId('user-message')).toHaveLength(2)
        expect(screen.getAllByTestId('assistant-message')).toHaveLength(2)

        await act(async () => {
            setMessages([
                { id: 'user-1', role: 'user', text: 'first' },
                { id: 'assistant-1', role: 'assistant', text: 'answer' }
            ])
        })

        await waitFor(() => {
            expect(screen.getAllByTestId('user-message')).toHaveLength(1)
            expect(screen.getAllByTestId('assistant-message')).toHaveLength(1)
        })

        await act(async () => {
            setMessages([])
        })

        await waitFor(() => {
            expect(screen.queryByTestId('user-message')).not.toBeInTheDocument()
            expect(screen.queryByTestId('assistant-message')).not.toBeInTheDocument()
        })
    })

    it('mounts only the tail window and expands the loaded rows on demand', async () => {
        type TestMessage = { id: string; role: 'user' | 'assistant'; text: string }
        const buildMessages = (count: number): TestMessage[] =>
            Array.from({ length: count }, (_, index) => ({
                id: `m-${index}`,
                role: index % 2 === 0 ? 'user' : 'assistant',
                text: `row ${index}`,
            }))
        const handleRef: { current: ThreadRenderWindowHandle | null } = { current: null }

        function Harness({ messages }: { messages: TestMessage[] }) {
            const runtime = useExternalStoreRuntime({
                messages,
                convertMessage: (message): ThreadMessageLike => ({
                    id: message.id,
                    role: message.role,
                    content: [{ type: 'text', text: message.text }],
                }),
                onNew: async () => {},
            })
            return (
                <AssistantRuntimeProvider runtime={runtime}>
                    <ThreadMessagesById
                        handleRef={handleRef}
                        components={{
                            UserMessage: () => <div data-testid="user-message" />,
                            AssistantMessage: () => <div data-testid="assistant-message" />,
                            SystemMessage: () => <div data-testid="system-message" />,
                        }}
                    />
                </AssistantRuntimeProvider>
            )
        }

        const view = render(<Harness messages={buildMessages(100)} />)
        const renderedCount = () =>
            view.container.querySelectorAll('[data-testid="user-message"], [data-testid="assistant-message"]').length
        expect(renderedCount()).toBe(THREAD_RENDER_WINDOW_ROWS)
        expect(handleRef.current?.isPartial()).toBe(true)

        await act(async () => {
            handleRef.current?.expandAll()
        })
        await waitFor(() => expect(renderedCount()).toBe(100))
        expect(handleRef.current?.isPartial()).toBe(false)

        // A newer message keeps streaming into the tail of a full window.
        view.rerender(<Harness messages={buildMessages(101)} />)
        await waitFor(() => expect(renderedCount()).toBe(101))
    })

    it('mounts the row a search target names even above the tail window', async () => {
        type TestMessage = { id: string; role: 'user' | 'assistant'; text: string }
        const messages: TestMessage[] = Array.from({ length: 100 }, (_, index) => ({
            id: `agent-text:source-${index}:0`,
            role: index % 2 === 0 ? 'user' : 'assistant',
            text: `row ${index}`,
        }))

        function Harness() {
            const runtime = useExternalStoreRuntime({
                messages,
                convertMessage: (message): ThreadMessageLike => ({
                    id: message.id,
                    role: message.role,
                    content: [{ type: 'text', text: message.text }],
                }),
                onNew: async () => {},
            })
            return (
                <AssistantRuntimeProvider runtime={runtime}>
                    <ThreadMessagesById
                        anchorMessageIds={['source-10']}
                        components={{
                            UserMessage: () => <div data-testid="user-message" />,
                            AssistantMessage: () => <div data-testid="assistant-message" />,
                            SystemMessage: () => <div data-testid="system-message" />,
                        }}
                    />
                </AssistantRuntimeProvider>
            )
        }

        const view = render(<Harness />)
        await waitFor(() => {
            // The tail window alone mounts 60 rows (index 40..99); the anchor
            // at index 10 widens the window to start at index 2 → 98 rows.
            const rendered = view.container.querySelectorAll(
                '[data-testid="user-message"], [data-testid="assistant-message"]',
            ).length
            expect(rendered).toBe(100 - (10 - 8))
        })
    })

    it('keeps every row and mounts a prepended older page', async () => {
        type TestMessage = { id: string; role: 'user' | 'assistant'; text: string }
        const buildMessages = (count: number, offset = 0): TestMessage[] =>
            Array.from({ length: count }, (_, index) => ({
                id: `m-${index + offset}`,
                role: (index + offset) % 2 === 0 ? 'user' : 'assistant',
                text: `row ${index + offset}`,
            }))

        function Harness({
            messages,
            historyVersion = 0,
            handleRef,
        }: {
            messages: TestMessage[]
            historyVersion?: number
            handleRef?: { current: ThreadRenderWindowHandle | null }
        }) {
            const runtime = useExternalStoreRuntime({
                messages,
                convertMessage: (message): ThreadMessageLike => ({
                    id: message.id,
                    role: message.role,
                    content: [{ type: 'text', text: message.text }],
                }),
                onNew: async () => {},
            })
            return (
                <AssistantRuntimeProvider runtime={runtime}>
                    <ThreadMessagesById
                        historyVersion={historyVersion}
                        handleRef={handleRef}
                        components={{
                            UserMessage: () => <div data-testid="user-message" />,
                            AssistantMessage: () => <div data-testid="assistant-message" />,
                            SystemMessage: () => <div data-testid="system-message" />,
                        }}
                    />
                </AssistantRuntimeProvider>
            )
        }

        const handleRef: { current: ThreadRenderWindowHandle | null } = { current: null }
        const view = render(<Harness messages={buildMessages(30, 40)} handleRef={handleRef} />)
        const renderedCount = () =>
            view.container.querySelectorAll('[data-testid="user-message"], [data-testid="assistant-message"]').length
        expect(renderedCount()).toBe(THREAD_RENDER_WINDOW_ROWS)

        // The reader scrolled to the top: every loaded row is mounted.
        await act(async () => {
            handleRef.current?.expandAll()
        })
        await waitFor(() => expect(renderedCount()).toBe(30))

        // The reader's older page (m-0..m-39) lands above the rows they have
        // (m-40..m-69): history generation bumps, everything loaded stays mounted.
        view.rerender(<Harness messages={buildMessages(70, 0)} historyVersion={1} handleRef={handleRef} />)
        await waitFor(() => expect(renderedCount()).toBe(70))
    })

    it('keeps the bounded tail window when the initial sync fills in rows behind the preview', async () => {
        type TestMessage = { id: string; role: 'user' | 'assistant'; text: string }
        const buildMessages = (count: number, offset = 0): TestMessage[] =>
            Array.from({ length: count }, (_, index) => ({
                id: `m-${index + offset}`,
                role: (index + offset) % 2 === 0 ? 'user' : 'assistant',
                text: `row ${index + offset}`,
            }))

        function Harness({ messages }: { messages: TestMessage[] }) {
            const runtime = useExternalStoreRuntime({
                messages,
                convertMessage: (message): ThreadMessageLike => ({
                    id: message.id,
                    role: message.role,
                    content: [{ type: 'text', text: message.text }],
                }),
                onNew: async () => {},
            })
            return (
                <AssistantRuntimeProvider runtime={runtime}>
                    <ThreadMessagesById
                        components={{
                            UserMessage: () => <div data-testid="user-message" />,
                            AssistantMessage: () => <div data-testid="assistant-message" />,
                            SystemMessage: () => <div data-testid="system-message" />,
                        }}
                    />
                </AssistantRuntimeProvider>
            )
        }

        // A 20-row preview opens; its reconcile then adds 680 older rows above
        // it without a history generation bump (tail sync, not the reader).
        const view = render(<Harness messages={buildMessages(20, 680)} />)
        const renderedCount = () =>
            view.container.querySelectorAll('[data-testid="user-message"], [data-testid="assistant-message"]').length
        expect(renderedCount()).toBe(Math.min(20, THREAD_RENDER_WINDOW_ROWS))
        view.rerender(<Harness messages={buildMessages(700, 0)} />)
        await waitFor(() => expect(renderedCount()).toBe(THREAD_RENDER_WINDOW_ROWS))
    })

    it('does not add a timestamp-only assistant row below a taken prompt while the agent starts its reply', async () => {
        const context: HappyChatContextValue = {
            api: {} as HappyChatContextValue['api'], sessionId: 'optimistic-tail', metadata: null,
            terminalToolDisplayMode: 'detailed', showSessionSummaryInChat: false, disabled: false,
            onRefresh: () => {}, loadOlderMessagesPreservingScroll: async () => 'terminal-stop',
        }
        const previous: ThreadMessageLike = { id: 'previous', role: 'assistant', content: 'Previous answer' }
        const taken: ThreadMessageLike = { id: 'prompt', role: 'user', content: 'Taken prompt' }
        const reply: ThreadMessageLike = { id: 'reply', role: 'assistant', content: 'Real reply' }

        function RunningState() {
            const running = useAuiState(s => s.thread.isRunning)
            const optimistic = useAuiState(s => {
                const last = s.thread.messages.at(-1)
                return last?.role === 'assistant' && last.metadata.isOptimistic === true
            })
            return <span data-testid="runtime-state" data-running={running} data-optimistic={optimistic} />
        }

        function Harness({ messages, running = true }: { messages: ThreadMessageLike[]; running?: boolean }) {
            // Use the real external-store runtime: it appends its own optimistic placeholder
            // when the running agent has accepted this user message but has not produced output.
            const runtime = useExternalStoreRuntime({
                messages,
                convertMessage: message => message,
                isRunning: running,
                onNew: async () => {},
            })
            return (
                <I18nProvider>
                    <AssistantRuntimeProvider runtime={runtime}>
                        <HappyChatProvider value={context}>
                            <RunningState />
                            <div data-testid="loaded-tail" className="happy-thread-messages flex flex-col gap-3">
                                <ThreadMessagesById components={{
                                    UserMessage: () => <div>Taken prompt</div>,
                                    AssistantMessage: HappyAssistantMessage,
                                }} />
                            </div>
                        </HappyChatProvider>
                    </AssistantRuntimeProvider>
                </I18nProvider>
            )
        }

        const view = render(<Harness messages={[previous]} />)
        const list = screen.getByTestId('loaded-tail')
        expect(list.children).toHaveLength(1)
        view.rerender(<Harness messages={[previous, taken]} />)
        await waitFor(() => expect(screen.getByTestId('runtime-state')).toHaveAttribute('data-optimistic', 'true'))
        expect(screen.getByTestId('runtime-state')).toHaveAttribute('data-running', 'true')
        expect(screen.getAllByTestId('thinking-indicator')).toHaveLength(1)
        expect(list.lastElementChild).toHaveAttribute('data-testid', 'thinking-indicator')
        expect(list.lastElementChild?.querySelector('time,button')).toBeNull()

        view.rerender(<Harness messages={[previous, taken, reply]} />)
        await waitFor(() => expect(list.lastElementChild).toHaveTextContent('Real reply'))
        expect(screen.getByTestId('runtime-state')).toHaveAttribute('data-optimistic', 'false')
        // The agent's blue breathing light rides the reply it is writing, in that message's own actions row — and only
        // there: the session's connection light lives above the title, not in the conversation.
        await waitFor(() => expect(screen.getByTestId('thinking-indicator')).toBeInTheDocument())
        expect(screen.getAllByTestId('thinking-indicator')).toHaveLength(1)
        expect(screen.getByTestId('thinking-indicator').closest('[data-testid="loaded-tail"]')).not.toBeNull()
        expect(list.children).toHaveLength(3)
        expect(list.lastElementChild).toHaveAttribute('data-berry-message-role', 'assistant')
        const bar = screen.getByTestId('thinking-indicator').closest('.happy-message-actions')!
        expect(bar).toHaveAttribute('data-thinking', 'true')
        const time = bar.querySelector('time')
        expect(time).toHaveClass('text-xs', 'font-sans')
        expect(time?.closest('span')).not.toHaveClass('mr-auto')
        view.rerender(<Harness messages={[previous, taken, reply]} running={false} />)
        await waitFor(() => expect(screen.queryByTestId('thinking-indicator')).toBeNull())
    })
})

describe('thread render window helpers', () => {
    it('starts at the tail window unless the thread is short', () => {
        expect(initialThreadRenderStart(0)).toBe(0)
        expect(initialThreadRenderStart(10, 20)).toBe(0)
        expect(initialThreadRenderStart(THREAD_RENDER_WINDOW_ROWS)).toBe(0)
        expect(initialThreadRenderStart(100, 60)).toBe(40)
    })

    it('maps thread message ids back to their source message ids', () => {
        expect(threadIdMatchesSourceMessage('user-text:session:1', 'session:1')).toBe(true)
        expect(threadIdMatchesSourceMessage('agent-text:session:1:0', 'session:1')).toBe(true)
        expect(threadIdMatchesSourceMessage('tool-call:call-1', 'call-1')).toBe(true)
        expect(threadIdMatchesSourceMessage('agent-text:session:2:0', 'session:1')).toBe(false)
    })

    it('expands the window only as the guard approaches the viewport from above', () => {
        const viewportTop = 100
        // Deep in the loaded tail: the guard is far above the viewport.
        expect(threadWindowGuardInReach(viewportTop - THREAD_RENDER_PRELOAD_PX - 1_000, viewportTop)).toBe(false)
        expect(threadWindowGuardInReach(viewportTop - THREAD_RENDER_PRELOAD_PX - 1, viewportTop)).toBe(false)
        // Within the preload margin, at the top, or (short content) below it.
        expect(threadWindowGuardInReach(viewportTop - THREAD_RENDER_PRELOAD_PX, viewportTop)).toBe(true)
        expect(threadWindowGuardInReach(viewportTop - 20, viewportTop)).toBe(true)
        expect(threadWindowGuardInReach(viewportTop + 200, viewportTop)).toBe(true)
    })
})

function rect(values: Pick<DOMRect, 'top' | 'bottom'> & Partial<DOMRect>): DOMRect {
    return {
        left: 0,
        right: 300,
        width: 300,
        height: values.bottom - values.top,
        x: 0,
        y: values.top,
        toJSON: () => ({}),
        ...values
    } as DOMRect
}

function renderPanel(props: Partial<ComponentProps<typeof ConversationOutlinePanel>> = {}) {
    return render(
        <I18nProvider>
            <ConversationOutlinePanel
                items={outlineItems}
                hasMoreMessages={false}
                isLoadingMoreMessages={false}
                onLoadMore={vi.fn()}
                onSelect={vi.fn()}
                onClose={vi.fn()}
                {...props}
            />
        </I18nProvider>
    )
}

describe('ConversationOutlinePanel', () => {
    it('renders outline items and selects an item', () => {
        const onSelect = vi.fn()
        renderPanel({ onSelect })

        fireEvent.click(screen.getByText('Implement the panel'))

        expect(onSelect).toHaveBeenCalledWith(outlineItems[0])
    })

    it('shows each message time instead of a redundant user label', () => {
        const { container } = renderPanel()

        const timestamps = container.querySelectorAll('time')
        expect(timestamps).toHaveLength(outlineItems.length)
        expect(timestamps[0]).toHaveAttribute('dateTime', new Date(outlineItems[0].createdAt).toISOString())
        expect(timestamps[0]).toHaveAttribute('title')
        expect(screen.queryByText('User')).not.toBeInTheDocument()
    })

    it('shows load earlier when older messages exist', () => {
        const onLoadMore = vi.fn()
        renderPanel({ hasMoreMessages: true, onLoadMore })

        fireEvent.click(screen.getByRole('button', { name: /Load earlier/ }))

        expect(onLoadMore).toHaveBeenCalledTimes(1)
    })

    it('uses a concise placeholder for outline search', () => {
        renderPanel()

        expect(screen.getByPlaceholderText('Search outline')).toBeInTheDocument()
    })

    it('filters loaded outline items without hiding load earlier', () => {
        const onLoadMore = vi.fn()
        renderPanel({ hasMoreMessages: true, onLoadMore })

        fireEvent.change(screen.getByRole('searchbox', { name: 'Search outline items' }), {
            target: { value: 'SECOND' }
        })

        expect(screen.queryByText('Implement the panel')).not.toBeInTheDocument()
        expect(screen.getByText('Second user prompt')).toBeInTheDocument()
        expect(screen.getByText('1 of 2 items')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: /Load earlier/ }))
        expect(onLoadMore).toHaveBeenCalledTimes(1)
    })

    it('supports wildcard patterns in outline search', () => {
        renderPanel()

        const searchbox = screen.getByRole('searchbox', { name: 'Search outline items' })
        fireEvent.change(searchbox, { target: { value: 'Implement*' } })

        expect(screen.getByText('Implement the panel')).toBeInTheDocument()
        expect(screen.queryByText('Second user prompt')).not.toBeInTheDocument()

        fireEvent.change(searchbox, { target: { value: 'Second user p?????' } })

        expect(screen.queryByText('Implement the panel')).not.toBeInTheDocument()
        expect(screen.getByText('Second user prompt')).toBeInTheDocument()
    })

    it('lets the shared matcher normalize outline queries consistently', () => {
        const toLocaleLowerCase = vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (this: string) {
            return this.toString() === 'I' ? 'ı' : this.toLowerCase()
        })
        try {
            renderPanel({
                items: [
                    ...outlineItems,
                    {
                        id: 'outline:user-text:m3',
                        targetMessageId: 'user-text:m3',
                        kind: 'user',
                        label: 'Istanbul deployment',
                        createdAt: 3000
                    }
                ]
            })
            fireEvent.change(screen.getByRole('searchbox', { name: 'Search outline items' }), {
                target: { value: 'I' }
            })

            expect(screen.getByText('Istanbul deployment')).toBeInTheDocument()
        } finally {
            toLocaleLowerCase.mockRestore()
        }
    })

    it('shows a search-specific empty state', () => {
        renderPanel()

        fireEvent.change(screen.getByRole('searchbox', { name: 'Search outline items' }), {
            target: { value: 'missing' }
        })

        expect(screen.getByText('No matching outline items')).toBeInTheDocument()
        expect(screen.queryByText('No outline items in loaded messages')).not.toBeInTheDocument()
    })

    it('keeps an in-panel close action available', () => {
        const onClose = vi.fn()
        renderPanel({ onClose })

        const closeButton = screen.getByRole('button', { name: 'Close' })
        expect(closeButton).toHaveClass('border', 'rounded-md', 'h-9', 'w-9')
        fireEvent.click(closeButton)

        expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('renders an empty state', () => {
        renderPanel({ items: [] })

        expect(screen.getByText('No outline items in loaded messages')).toBeInTheDocument()
    })
})

describe('scroll anchor helpers', () => {
    it('captures the first visible message relative to the viewport', () => {
        const viewport = document.createElement('div')
        const first = document.createElement('div')
        const second = document.createElement('div')
        first.id = 'first-message'
        second.id = 'second-message'
        viewport.className = 'viewport'
        const messages = document.createElement('div')
        messages.className = 'happy-thread-messages'
        messages.append(first, second)
        viewport.append(messages)
        document.body.append(viewport)

        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(rect({ top: 100, bottom: 500 }))
        vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(rect({ top: 60, bottom: 90 }))
        vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(rect({ top: 120, bottom: 180 }))

        expect(captureScrollAnchor(viewport)).toEqual({
            id: 'second-message',
            topOffset: 20
        })

        viewport.remove()
    })

    it('treats upward motion near the bottom as manual scroll intent', () => {
        expect(getScrollIntent({
            scrollTop: 690,
            previousScrollTop: 702,
            scrollHeight: 1232,
            clientHeight: 530
        })).toMatchObject({
            distanceFromBottom: 12,
            isNearBottom: false,
            isScrollingUp: true
        })
    })

    it('does not resume tail-following merely because downward reading is close to the bottom', () => {
        expect(getScrollIntent({
            scrollTop: 610,
            previousScrollTop: 590,
            scrollHeight: 1232,
            clientHeight: 530
        })).toMatchObject({
            distanceFromBottom: 92,
            isNearBottom: false,
            isScrollingUp: false
        })
    })

    it('does not classify downward movement as upward manual scroll intent', () => {
        expect(getScrollIntent({
            scrollTop: 702,
            previousScrollTop: 690,
            scrollHeight: 1232,
            clientHeight: 530
        })).toMatchObject({
            distanceFromBottom: 0,
            isNearBottom: true,
            isScrollingUp: false
        })
    })

    it('shows the jump button in either direction away from the bottom', () => {
        const downward = getScrollIntent({
            scrollTop: 610,
            previousScrollTop: 590,
            scrollHeight: 1232,
            clientHeight: 530
        })
        const upward = getScrollIntent({
            scrollTop: 590,
            previousScrollTop: 610,
            scrollHeight: 1232,
            clientHeight: 530
        })
        const atBottom = getScrollIntent({
            scrollTop: 702,
            previousScrollTop: 690,
            scrollHeight: 1232,
            clientHeight: 530
        })

        expect(downward.isScrollingDown).toBe(true)
        expect(shouldShowScrollToBottomButton(downward)).toBe(true)
        expect(shouldShowScrollToBottomButton(upward)).toBe(true)
        expect(shouldShowScrollToBottomButton(atBottom)).toBe(false)
    })

    it('keeps the jump button hidden while the new-message indicator has content', () => {
        expect(shouldRenderScrollToBottomButton(true, 0)).toBe(true)
        expect(shouldRenderScrollToBottomButton(true, 1)).toBe(false)
        expect(shouldRenderScrollToBottomButton(false, 0)).toBe(false)
    })

    it('keeps the jump button visible when scrolling stops or reverses', () => {
        const downward = getScrollIntent({
            scrollTop: 610,
            previousScrollTop: 590,
            scrollHeight: 1232,
            clientHeight: 530
        })
        const stationary = getScrollIntent({
            scrollTop: 610,
            previousScrollTop: 610,
            scrollHeight: 1232,
            clientHeight: 530
        })
        const upward = getScrollIntent({
            scrollTop: 590,
            previousScrollTop: 610,
            scrollHeight: 1232,
            clientHeight: 530
        })

        expect(getScrollToBottomButtonVisibility(false, downward)).toBe(true)
        expect(getScrollToBottomButtonVisibility(true, stationary)).toBe(true)
        expect(getScrollToBottomButtonVisibility(true, upward)).toBe(true)
    })

    it('cancels initial scroll settling when the user scrolls up away from the bottom', () => {
        const intent = getScrollIntent({
            scrollTop: 520,
            previousScrollTop: 700,
            scrollHeight: 1232,
            clientHeight: 530
        })

        expect(intent).toMatchObject({
            distanceFromBottom: 182,
            isScrollingUp: true
        })
        expect(shouldCancelInitialScrollSettling(intent, true)).toBe(true)
    })

    it('keeps initial scroll settling for programmatic upward movement', () => {
        const intent = getScrollIntent({
            scrollTop: 0,
            previousScrollTop: 700,
            scrollHeight: 1232,
            clientHeight: 530
        })

        expect(shouldCancelInitialScrollSettling(intent, false)).toBe(false)
    })

    it('keeps initial scroll settling for negligible movement at the bottom', () => {
        const intent = getScrollIntent({
            scrollTop: 702,
            previousScrollTop: 702,
            scrollHeight: 1232,
            clientHeight: 530
        })

        expect(intent).toMatchObject({
            distanceFromBottom: 0,
            isScrollingUp: false
        })
        expect(shouldCancelInitialScrollSettling(intent, false)).toBe(false)
    })

    it('resolves a streamed card anchor to its raw message id, not the stream id', () => {
        // A Pi assistant card renders with its stream id in the DOM id, while
        // the store protects rows by canonical message id.
        const group = document.createElement('div')
        group.id = 'berry-message-agent-text:stream-abc:0'
        group.setAttribute('data-berry-source-message-ids', 'raw-msg-1 raw-msg-2')
        document.body.append(group)

        expect(anchorMessageIdFromAnchor({ id: group.id, topOffset: 0 })).toBe('raw-msg-1')

        group.remove()
    })

    it('falls back to the DOM id for kinds that embed a raw message id', () => {
        expect(anchorMessageIdFromAnchor({ id: 'berry-message-user-text:raw-msg-9', topOffset: 0 }))
            .toBe('raw-msg-9')
    })

    it('restores the captured message to the same viewport offset', () => {
        const viewport = document.createElement('div')
        const message = document.createElement('div')
        message.id = 'anchored-message'
        viewport.append(message)
        document.body.append(viewport)
        viewport.scrollTop = 200

        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(rect({ top: 100, bottom: 500 }))
        vi.spyOn(message, 'getBoundingClientRect').mockReturnValue(rect({ top: 180, bottom: 260 }))

        expect(restoreScrollAnchor(viewport, { id: 'anchored-message', topOffset: 30 })).toBe(true)
        expect(viewport.scrollTop).toBe(250)

        viewport.remove()
    })
})

describe('top-triggered history loading', () => {
    it('recognizes an underfilled viewport and a top sentinel inside the preload margin', () => {
        expect(shouldLoadOlderForViewport({
            scrollHeight: 300,
            clientHeight: 500,
            viewportTop: 100,
            sentinelTop: 100,
            sentinelBottom: 101
        })).toBe(true)
        expect(shouldLoadOlderForViewport({
            scrollHeight: 1_000,
            clientHeight: 500,
            viewportTop: 100,
            sentinelTop: -200,
            sentinelBottom: -199
        })).toBe(false)
    })

    it('defers an intersection signal until the initial scroll-settling deadline', () => {
        expect(getHistoryCoverageRetryDelay(2_800, 1_000)).toBe(1_816)
        expect(getHistoryCoverageRetryDelay(900, 1_000)).toBe(16)
    })

    it('shows pull feedback at 16px and arms release loading at 64px', () => {
        expect(getPullToLoadState(15)).toBe('idle')
        expect(getPullToLoadState(16)).toBe('pulling')
        expect(getPullToLoadState(63)).toBe('pulling')
        expect(getPullToLoadState(64)).toBe('ready')
    })
})

describe('outline target loading', () => {
    it('loads older messages through the scroll-preserving wrapper until the target appears', async () => {
        const loadOlderPreservingScroll = vi.fn<() => Promise<boolean>>()
        let loadCount = 0
        loadOlderPreservingScroll.mockImplementation(async () => {
            loadCount += 1
            return true
        })

        const findTarget = vi.fn((anchorId: string) => {
            if (anchorId !== 'berry-message-user-text:target') {
                return null
            }
            return loadCount >= 2 ? document.createElement('div') : null
        })

        const target = await locateOutlineTargetMessage({
            targetMessageId: 'user-text:target',
            findTarget,
            hasMoreMessages: () => loadCount < 2,
            loadOlderPreservingScroll
        })

        expect(target).toBeInstanceOf(HTMLElement)
        expect(loadOlderPreservingScroll).toHaveBeenCalledTimes(2)
        expect(findTarget).toHaveBeenCalledWith('berry-message-user-text:target')
    })

    it('stops when history is exhausted before the target is loaded', async () => {
        const loadOlderPreservingScroll = vi.fn(async () => false)

        const target = await locateOutlineTargetMessage({
            targetMessageId: 'user-text:missing',
            findTarget: () => null,
            hasMoreMessages: () => true,
            loadOlderPreservingScroll
        })

        expect(target).toBeNull()
        expect(loadOlderPreservingScroll).toHaveBeenCalledTimes(1)
    })
})

describe('share turn snapshots', () => {
    it('restores the preceding user prompt when a long rendered turn only contains assistant DOM', () => {
        const assistant = { html: '<div data-berry-message-role="assistant">answer</div>', text: 'answer', role: 'assistant' as const }
        const user = { html: '', text: 'original long-conversation prompt', role: 'user' as const }

        expect(prependMissingUserSnapshot([assistant], user)).toEqual([user, assistant])
    })

    it('does not duplicate a user prompt already captured from the DOM', () => {
        const user = { html: '<div data-berry-message-role="user">prompt</div>', text: 'prompt' }
        const fallback = { html: '', text: 'prompt', role: 'user' as const }

        expect(prependMissingUserSnapshot([user], fallback)).toEqual([user])
    })
})

describe('user scroll priority', () => {
    it('treats a live pointer, touch or recent wheel/key hold as owning the viewport', () => {
        expect(hasUserScrollPriority(null, 1_000)).toBe(false)
        expect(hasUserScrollPriority({ pointerActive: false, touchActive: false, until: 0 }, 1_000)).toBe(false)
        expect(hasUserScrollPriority({ pointerActive: true, touchActive: false, until: 0 }, 1_000)).toBe(true)
        expect(hasUserScrollPriority({ pointerActive: false, touchActive: true, until: 0 }, 1_000)).toBe(true)
        expect(hasUserScrollPriority({ pointerActive: false, touchActive: false, until: 1_001 }, 1_000)).toBe(true)
        expect(hasUserScrollPriority({ pointerActive: false, touchActive: false, until: 1_000 }, 1_000)).toBe(false)
    })
})

describe('residual scroll momentum after an older-page load', () => {
    const frames = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))

    it('toggles the viewport to non-scrollable for one frame and restores it', async () => {
        const element = document.createElement('div')
        element.style.overflow = 'auto'
        cancelResidualScrollMomentum(element)
        expect(element.style.overflow).toBe('hidden')
        await frames()
        expect(element.style.overflow).toBe('auto')
        expect(element.dataset.berryMomentumKill).toBeUndefined()
    })

    it('a second call while the kill frame is pending keeps a single restore', async () => {
        const element = document.createElement('div')
        element.style.overflow = 'auto'
        cancelResidualScrollMomentum(element)
        cancelResidualScrollMomentum(element)
        expect(element.style.overflow).toBe('hidden')
        await frames()
        expect(element.style.overflow).toBe('auto')
    })
})
