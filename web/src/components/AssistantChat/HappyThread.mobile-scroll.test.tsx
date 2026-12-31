import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { PropsWithChildren, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import type { MessageWindowLoadStatus } from '@/lib/message-window-store'

const searchTargetTestState = vi.hoisted(() => ({
    extras: undefined as unknown,
    renderMessages: (() => null) as () => ReactNode
}))

vi.mock('@/hooks/queries/useMachines', () => ({
    useMachines: () => ({ machines: [] })
}))

vi.mock('@assistant-ui/react', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@assistant-ui/react')>()
    return {
        ...actual,
        useAuiState: (selector: (state: unknown) => unknown) => selector({
            thread: { extras: searchTargetTestState.extras }
        }),
        unstable_useThreadMessageIds: () => ['target-message'],
        ThreadPrimitive: {
            ...actual.ThreadPrimitive,
            Root: ({ children, className }: PropsWithChildren<{ className?: string }>) => (
                <div className={className}>{children}</div>
            ),
            Viewport: ({ children }: PropsWithChildren) => children,
            Messages: () => searchTargetTestState.renderMessages(),
            Unstable_MessageById: () => searchTargetTestState.renderMessages()
        }
    }
})

import { HappyThread } from '@/components/AssistantChat/HappyThread'
import type { ApiClient } from '@/api/client'
import { appendOptimisticMessage, clearMessageWindow, markMessagesConsumed, type OlderLoadOutcome } from '@/lib/message-window-store'
import { queryKeys } from '@/lib/query-keys'
import type { Session } from '@/types/api'

const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')
const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')
let resizeCallbacks: Array<() => void> = []

class TestResizeObserver {
    constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(() => callback([], this as unknown as ResizeObserver))
    }

    observe() {}

    disconnect() {}
}

function renderThread(
    onViewModeChange = vi.fn(),
    unseenCount = 0,
    onJumpToTail?: () => void
) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    const renderHappyThread = (forceScrollToken: number) => (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <HappyThread
                    api={{ getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }) } as unknown as ApiClient}
                    session={{ metadata: {} } as Session}
                    sessionId="mobile-scroll-session"
                    metadata={null}
                    disabled={false}
                    onRefresh={vi.fn()}
                    onViewModeChange={onViewModeChange}
                    onJumpToTail={onJumpToTail}
                    isSyncingTail={false}
                    messagesWarning={null}
                    hasMoreMessages={false}
                    isLoadingMoreMessages={false}
                    onLoadMore={vi.fn().mockResolvedValue({ status: 'exhausted' })}
                    onCancelLoadMore={vi.fn()}
                    unseenCount={unseenCount}
                    rawMessagesCount={1}
                    normalizedMessagesCount={1}
                    messagesVersion={1}
                    historyVersion={0}
                    forceScrollToken={forceScrollToken}
                    outlineOpen={false}
                    outlineItems={[]}
                    onOutlineOpenChange={vi.fn()}
                />
            </I18nProvider>
        </QueryClientProvider>
    )
    const result = render(renderHappyThread(0))
    const viewport = result.container.querySelector<HTMLElement>('.chat-scroll-y')
    if (!viewport) {
        throw new Error('Chat viewport was not rendered')
    }
    Object.defineProperties(viewport, {
        scrollHeight: { configurable: true, value: 1_232 },
        clientHeight: { configurable: true, value: 530 }
    })
    act(() => {
        vi.advanceTimersByTime(0)
    })
    return {
        ...result,
        viewport,
        onViewModeChange,
        rerenderThread: (forceScrollToken: number) => result.rerender(renderHappyThread(forceScrollToken))
    }
}

beforeEach(() => {
    vi.useFakeTimers()
    resizeCallbacks = []
    Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        value: TestResizeObserver
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
        configurable: true,
        writable: true,
        value(this: HTMLElement, options: ScrollToOptions | number, y?: number) {
            const requestedTop = typeof options === 'number' ? y ?? 0 : options.top ?? 0
            const maxScrollTop = Math.max(0, this.scrollHeight - this.clientHeight)
            this.scrollTop = Math.min(Math.max(0, requestedTop), maxScrollTop)
        }
    })
})

afterEach(() => {
    cleanup()
    vi.clearAllTimers()
    vi.useRealTimers()
    searchTargetTestState.extras = undefined
    searchTargetTestState.renderMessages = () => null
    if (originalScrollTo) {
        Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo)
    } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
    }
    if (originalScrollIntoView) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
    } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
    if (originalResizeObserver) {
        Object.defineProperty(globalThis, 'ResizeObserver', originalResizeObserver)
    } else {
        Reflect.deleteProperty(globalThis, 'ResizeObserver')
    }
})

function renderSearchThread(options: {
    initialTargetMessageId?: string
    initialTargetMessageQuery?: string
    targetHighlightKind?: 'search' | 'pending-request'
    searchRequestId?: number
    onLoadMessageContext: (messageId: string) => Promise<boolean>
    onInitialTargetConsumed: () => void
    onSearchTargetDismissed?: () => void
    onViewModeChange?: (mode: 'tail' | 'history') => void
    messagesVersion: number
    historyVersion: number
    rawMessagesCount: number
}) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    const onViewModeChange = options.onViewModeChange ?? (() => {})
    const api = {
        getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }),
        searchSessionContentMatches: vi.fn().mockResolvedValue({
            matches: options.initialTargetMessageId
                ? [{
                    messageId: options.initialTargetMessageId,
                    role: 'user' as const,
                    seq: 1,
                    createdAt: 1,
                    snippet: options.initialTargetMessageQuery ?? ''
                }]
                : [],
            total: options.initialTargetMessageId ? 1 : 0
        })
    } as unknown as ApiClient
    const renderHappyThread = (targetMessageId: string | null = options.initialTargetMessageId ?? null) => (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <HappyThread
                    api={api}
                    session={{ metadata: {} } as Session}
                    sessionId="search-target-session"
                    metadata={null}
                    disabled={false}
                    onRefresh={vi.fn()}
                    onViewModeChange={onViewModeChange}
                    isSyncingTail={false}
                    messagesWarning={null}
                    hasMoreMessages={true}
                    isLoadingMoreMessages={false}
                    onLoadMore={vi.fn().mockResolvedValue({ status: 'exhausted' })}
                    onCancelLoadMore={vi.fn()}
                    unseenCount={0}
                    rawMessagesCount={options.rawMessagesCount}
                    normalizedMessagesCount={options.rawMessagesCount}
                    messagesVersion={options.messagesVersion}
                    historyVersion={options.historyVersion}
                    forceScrollToken={0}
                    outlineOpen={false}
                    outlineItems={[]}
                    onOutlineOpenChange={vi.fn()}
                    initialTargetMessageId={targetMessageId ?? undefined}
                    initialTargetMessageQuery={options.initialTargetMessageQuery}
                    targetHighlightKind={options.targetHighlightKind}
                    searchRequestId={options.searchRequestId}
                    onLoadMessageContext={options.onLoadMessageContext}
                    onInitialTargetConsumed={options.onInitialTargetConsumed}
                    onSearchTargetDismissed={options.onSearchTargetDismissed}
                />
            </I18nProvider>
        </QueryClientProvider>
    )
    return { queryClient, renderHappyThread, onViewModeChange }
}

describe('mobile initial scroll settling', () => {
    it('paints no scrollbar or transient fallback on the conversation viewport', () => {
        const { viewport } = renderThread()
        const classes = viewport.className.split(/\s+/)
        expect(classes).toContain('berry-hide-scrollbar')
        expect(classes).not.toContain('scrollbar-auto-hide')
        expect(viewport.parentElement?.querySelector('.transient-scrollbar-fallback')).toBeNull()
    })

    it('shows the jump control during continuous upward scrolling and hides it at the bottom', () => {
        const { viewport, queryByRole } = renderThread()
        act(() => { vi.advanceTimersByTime(3_000) })
        viewport.scrollTop = 702
        fireEvent.scroll(viewport)
        expect(queryByRole('button', { name: /scroll to bottom/i })).toBeNull()

        // A real reader's upward scroll carries input (wheel / touch); without
        // one the tail's churn guard rightly treats a bare scroll event as the
        // content moving under the reader.
        fireEvent.wheel(viewport, { deltaY: -100 })
        viewport.scrollTop = 600
        fireEvent.scroll(viewport)
        expect(queryByRole('button', { name: /scroll to bottom/i })).not.toBeNull()
        viewport.scrollTop = 400
        fireEvent.scroll(viewport)
        expect(queryByRole('button', { name: /scroll to bottom/i })).not.toBeNull()

        viewport.scrollTop = 702
        fireEvent.scroll(viewport)
        expect(queryByRole('button', { name: /scroll to bottom/i })).toBeNull()
    })

    it('lets an active finger own the viewport while streaming grows content', () => {
        const { viewport } = renderThread()
        act(() => { vi.advanceTimersByTime(3_000) })
        expect(viewport.scrollTop).toBe(702)

        const touchStart = new Event('touchstart', { bubbles: true })
        Object.defineProperty(touchStart, 'touches', { value: [{ clientY: 400 }] })
        fireEvent(viewport, touchStart)

        Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1_900 })
        act(() => { resizeCallbacks.at(-1)?.() })

        // Growth while a finger is down must not re-pin the tail or freeze
        // native scrolling to kill momentum.
        expect(viewport.scrollTop).toBe(702)
        expect(viewport.style.overflow).not.toBe('hidden')
        expect(viewport.dataset.berryMomentumKill).toBeUndefined()

        fireEvent(viewport, new Event('touchend', { bubbles: true }))
        act(() => { vi.advanceTimersByTime(250) })
        act(() => { resizeCallbacks.at(-1)?.() })
        act(() => { vi.advanceTimersByTime(50) })
        // Once the gesture has settled, tail-follow may take over again.
        expect(viewport.scrollTop).toBe(1_370)
    })

    it('treats a nested scroll gesture as real input when chaining scrolls the outer thread', () => {
        const { viewport, queryByRole } = renderThread()
        act(() => { vi.advanceTimersByTime(3_000) })
        viewport.scrollTop = 702
        fireEvent.scroll(viewport)

        const nested = document.createElement('div')
        nested.setAttribute('data-berry-nested-scroll', 'true')
        viewport.querySelector('.chat-scroll-content')!.appendChild(nested)
        fireEvent.wheel(nested, { deltaY: -100 })

        // Inner scroll reached its edge; the next movement scrolls the outer
        // thread. The chained movement must not be mistaken for layout churn
        // and re-pinned back to the tail.
        viewport.scrollTop = 600
        fireEvent.scroll(viewport)
        expect(viewport.scrollTop).toBe(600)
        expect(queryByRole('button', { name: /scroll to bottom/i })).not.toBeNull()
    })

    it('uses the explicit tail transition when a send requests a forced scroll', () => {
        const onViewModeChange = vi.fn()
        const onJumpToTail = vi.fn()
        const { rerenderThread } = renderThread(onViewModeChange, 0, onJumpToTail)
        onViewModeChange.mockClear()

        rerenderThread(1)

        expect(onJumpToTail).toHaveBeenCalledTimes(1)
        expect(onViewModeChange).not.toHaveBeenCalledWith('tail')
    })

    it('checks the final keyboard position before clearing intent at scrollend', () => {
        const { container, viewport } = renderThread()
        const sentinel = container.querySelector('.chat-scroll-content > [aria-hidden="true"]')!
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))
        fireEvent.keyDown(viewport, { key: 'Home' })
        fireEvent.keyUp(viewport, { key: 'Home' })
        act(() => {
            vi.advanceTimersByTime(1_000)
        })
        viewport.scrollTop = 0
        fireEvent(viewport, new Event('scrollend'))
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        expect(viewport.scrollTop).toBe(0)
    })

    it.each([false, true])('keeps delayed keyboard intent only until scrollend (ended=%s)', (ended) => {
        const { container, viewport, onViewModeChange } = renderThread()
        const sentinel = container.querySelector('.chat-scroll-content > [aria-hidden="true"]')!
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))

        fireEvent.keyDown(viewport, { key: 'Home' })
        fireEvent.keyUp(viewport, { key: 'Home' })
        act(() => {
            vi.advanceTimersByTime(1_000)
        })
        if (ended) fireEvent(viewport, new Event('scrollend'))
        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(ended ? 702 : 520)
        if (!ended) expect(onViewModeChange).toHaveBeenLastCalledWith('history')
    })

    it('does not snap back after pointer cancellation ends a touch swipe', () => {
        const { viewport, onViewModeChange } = renderThread()
        expect(viewport.scrollTop).toBe(702)

        const pointerDown = new Event('pointerdown', { bubbles: true })
        Object.defineProperties(pointerDown, {
            button: { value: 0 },
            pointerType: { value: 'touch' }
        })
        fireEvent(viewport, pointerDown)
        const pointerCancel = new Event('pointercancel', { bubbles: true })
        Object.defineProperty(pointerCancel, 'pointerType', { value: 'touch' })
        fireEvent(viewport, pointerCancel)

        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(520)
        expect(onViewModeChange).toHaveBeenLastCalledWith('history')
    })

    it('keeps settling for non-explicit non-zero layout movement', () => {
        const { viewport, onViewModeChange } = renderThread()

        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(702)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('does not snap back after a window-captured native scrollbar drag', () => {
        const { viewport, onViewModeChange } = renderThread()
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            right: 320,
            bottom: 600
        } as DOMRect)

        fireEvent.mouseDown(window, { button: 0, clientX: 319, clientY: 200 })
        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        fireEvent.mouseUp(window)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(520)
        expect(onViewModeChange).toHaveBeenLastCalledWith('history')
    })

    it('ignores captured mouse input outside the chat viewport', () => {
        const { viewport, onViewModeChange } = renderThread()
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            right: 320,
            bottom: 600
        } as DOMRect)

        fireEvent.mouseDown(window, { button: 0, clientX: 400, clientY: 200 })
        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        fireEvent.mouseUp(window)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(702)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('keeps settling after the runtime resets the viewport to the exact top', () => {
        const { viewport, onViewModeChange } = renderThread()

        viewport.scrollTop = 0
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(702)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })
})

describe('cached re-entry first frame', () => {
    function renderCacheReentryThread(initial: {
        isSyncingTail: boolean
        cachedTailFirstFrame?: boolean
        isCatchingUpFromCache?: boolean
    }) {
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        let props = {
            isSyncingTail: initial.isSyncingTail,
            isCatchingUpFromCache: initial.isCatchingUpFromCache ?? false,
            cachedTailFirstFrame: initial.cachedTailFirstFrame ?? false
        }
        const renderHappyThread = () => (
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <HappyThread
                        api={{ getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }) } as unknown as ApiClient}
                        session={{ metadata: {} } as Session}
                        sessionId="cache-reentry-session"
                        metadata={null}
                        disabled={false}
                        onRefresh={vi.fn()}
                        onViewModeChange={vi.fn()}
                        isSyncingTail={props.isSyncingTail}
                        isCatchingUpFromCache={props.isCatchingUpFromCache}
                        cachedTailFirstFrame={props.cachedTailFirstFrame}
                        messagesWarning={null}
                        hasMoreMessages={false}
                        isLoadingMoreMessages={false}
                        onLoadMore={vi.fn().mockResolvedValue({ status: 'exhausted' })}
                        onCancelLoadMore={vi.fn()}
                        unseenCount={0}
                        rawMessagesCount={1}
                        normalizedMessagesCount={1}
                        messagesVersion={1}
                        historyVersion={0}
                        forceScrollToken={0}
                        outlineOpen={false}
                        outlineItems={[]}
                        onOutlineOpenChange={vi.fn()}
                    />
                </I18nProvider>
            </QueryClientProvider>
        )
        const result = render(renderHappyThread())
        const viewport = result.container.querySelector<HTMLElement>('.chat-scroll-y')
        if (!viewport) {
            throw new Error('Chat viewport was not rendered')
        }
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, value: 1_232 },
            clientHeight: { configurable: true, value: 530 }
        })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        return {
            ...result,
            viewport,
            rerenderThread: (next: Partial<typeof props> = {}) => {
                props = { ...props, ...next }
                result.rerender(renderHappyThread())
            }
        }
    }

    it('lands the first frame at the bottom of a hydrated tail window while the sync is still in flight', () => {
        const { viewport } = renderCacheReentryThread({
            // The composed isSyncingTail stays true until the authoritative
            // latest-page fetch settles (~350-450ms network leg) and never
            // flips in this test: the bottom scroll must not depend on it.
            isSyncingTail: true,
            cachedTailFirstFrame: true,
            isCatchingUpFromCache: true
        })

        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight)
        expect(viewport.scrollTop).toBe(702)
    })

    it('keeps the settle-first gate for windows without the cached-tail signal', () => {
        const { viewport } = renderCacheReentryThread({
            isSyncingTail: true
        })

        act(() => {
            vi.advanceTimersByTime(3_000)
        })

        // Cold window / retained history window: no rows have been committed
        // to the tail yet, so the viewport must stay parked until the sync
        // settles instead of painting an arbitrary position first.
        expect(viewport.scrollTop).toBe(0)
    })

    it('scrolls to the bottom only once the sync settles without the fast path', () => {
        const { viewport, rerenderThread } = renderCacheReentryThread({
            isSyncingTail: true
        })

        act(() => {
            vi.advanceTimersByTime(3_000)
        })
        expect(viewport.scrollTop).toBe(0)

        // The authoritative fetch settles -> the original gate passes and the
        // initial bottom scroll commits.
        rerenderThread({ isSyncingTail: false })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        expect(viewport.scrollTop).toBe(702)
    })
})

describe('gesture that began on the loading skeleton', () => {
    type ColdOpenProps = { isSyncingTail: boolean; rawMessagesCount: number; messagesVersion: number }

    // A cold open: the skeleton is the only content until the tail page lands.
    function renderColdOpenThread() {
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        const onViewModeChange = vi.fn()
        let props: ColdOpenProps = { isSyncingTail: true, rawMessagesCount: 0, messagesVersion: 0 }
        const renderHappyThread = () => (
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <HappyThread
                        api={{ getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }) } as unknown as ApiClient}
                        session={{ metadata: {} } as Session}
                        sessionId="cold-open-session"
                        metadata={null}
                        disabled={false}
                        onRefresh={vi.fn()}
                        onViewModeChange={onViewModeChange}
                        isSyncingTail={props.isSyncingTail}
                        messagesWarning={null}
                        hasMoreMessages={true}
                        isLoadingMoreMessages={false}
                        onLoadMore={vi.fn().mockResolvedValue({ status: 'exhausted' })}
                        onCancelLoadMore={vi.fn()}
                        unseenCount={0}
                        rawMessagesCount={props.rawMessagesCount}
                        normalizedMessagesCount={props.rawMessagesCount}
                        messagesVersion={props.messagesVersion}
                        historyVersion={0}
                        forceScrollToken={0}
                        outlineOpen={false}
                        outlineItems={[]}
                        onOutlineOpenChange={vi.fn()}
                    />
                </I18nProvider>
            </QueryClientProvider>
        )
        const result = render(renderHappyThread())
        const viewport = result.container.querySelector<HTMLElement>('.chat-scroll-y')
        if (!viewport) {
            throw new Error('Chat viewport was not rendered')
        }
        // The skeleton fits the viewport, so there is nothing to scroll until
        // the rows land and the transcript becomes taller than the viewport.
        let scrollHeight = 530
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, get: () => scrollHeight },
            clientHeight: { configurable: true, value: 530 }
        })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        const landRows = () => {
            scrollHeight = 1_232
            props = { isSyncingTail: false, rawMessagesCount: 1, messagesVersion: 1 }
            result.rerender(renderHappyThread())
            act(() => {
                vi.advanceTimersByTime(0)
            })
        }
        return {
            ...result,
            viewport,
            onViewModeChange,
            landRows,
            rerenderThread: (next: Partial<ColdOpenProps>) => {
                props = { ...props, ...next }
                result.rerender(renderHappyThread())
            }
        }
    }

    it('keeps the loading viewport out of the scroll chain until the rows land', () => {
        const { viewport, landRows } = renderColdOpenThread()

        expect(viewport.getAttribute('data-berry-awaiting-tail')).toBe('true')

        landRows()

        expect(viewport.getAttribute('data-berry-awaiting-tail')).toBeNull()
    })

    it('re-pins a touch swipe that began on the skeleton once the rows land', () => {
        const { viewport, onViewModeChange, landRows } = renderColdOpenThread()

        const pointerDown = new Event('pointerdown', { bubbles: true })
        Object.defineProperties(pointerDown, {
            button: { value: 0 },
            pointerType: { value: 'touch' }
        })
        fireEvent(viewport, pointerDown)
        const pointerCancel = new Event('pointercancel', { bubbles: true })
        Object.defineProperty(pointerCancel, 'pointerType', { value: 'touch' })
        fireEvent(viewport, pointerCancel)

        landRows()
        expect(viewport.scrollTop).toBe(702)

        // The pan is still in flight: its remaining movement reaches the rows.
        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        expect(viewport.scrollTop).toBe(702)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(702)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('re-pins a wheel burst that began on the skeleton once the rows land', () => {
        const { viewport, onViewModeChange, landRows } = renderColdOpenThread()

        fireEvent.wheel(viewport, { deltaY: -120 })
        // Rendering the first rows stalls the main thread past the ordinary
        // wheel gesture gap; for the trackpad it is still the same swipe.
        act(() => {
            vi.advanceTimersByTime(300)
        })

        landRows()
        expect(viewport.scrollTop).toBe(702)

        // Ticks of the same burst keep arriving after the initial bottom scroll.
        fireEvent.wheel(viewport, { deltaY: -60 })
        viewport.scrollTop = 640
        fireEvent.scroll(viewport)
        expect(viewport.scrollTop).toBe(702)
        fireEvent.wheel(viewport, { deltaY: -40 })
        viewport.scrollTop = 600
        fireEvent.scroll(viewport)
        expect(viewport.scrollTop).toBe(702)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(702)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('parks the viewport while a skeleton wheel burst is still running, then releases it', () => {
        const { viewport, landRows } = renderColdOpenThread()

        fireEvent.wheel(viewport, { deltaY: -120 })

        landRows()
        expect(viewport.hasAttribute('data-berry-awaiting-tail')).toBe(false)
        expect(viewport.hasAttribute('data-berry-gesture-parked')).toBe(true)

        // The burst ended: the continuation gap passes and the viewport is
        // handed back to the user.
        act(() => {
            vi.advanceTimersByTime(600)
        })
        expect(viewport.hasAttribute('data-berry-gesture-parked')).toBe(false)
    })

    it('keeps the park through the gap between the first rows and the initial tail commit', () => {
        const { viewport, rerenderThread, landRows } = renderColdOpenThread()

        fireEvent.wheel(viewport, { deltaY: -120 })
        // Rows are on screen but the tail sync has not settled yet.
        rerenderThread({ rawMessagesCount: 1, messagesVersion: 1 })
        expect(viewport.hasAttribute('data-berry-awaiting-tail')).toBe(false)

        // Ticks of the same swipe keep the viewport parked through that gap.
        act(() => {
            vi.advanceTimersByTime(100)
        })
        fireEvent.wheel(viewport, { deltaY: -60 })
        expect(viewport.hasAttribute('data-berry-gesture-parked')).toBe(true)
        act(() => {
            vi.advanceTimersByTime(500)
        })
        expect(viewport.hasAttribute('data-berry-gesture-parked')).toBe(true)

        // The commit caps the park by the initial settle window.
        landRows()
        expect(viewport.hasAttribute('data-berry-gesture-parked')).toBe(true)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        expect(viewport.hasAttribute('data-berry-gesture-parked')).toBe(false)
    })

    it('does not park for a burst that ended before the rows landed', () => {
        const { viewport, landRows } = renderColdOpenThread()

        fireEvent.wheel(viewport, { deltaY: -120 })
        act(() => {
            vi.advanceTimersByTime(700)
        })

        landRows()

        expect(viewport.hasAttribute('data-berry-gesture-parked')).toBe(false)
    })

    it('parks a touch that is still down when the rows land until it lifts and settles', () => {
        const { viewport, landRows } = renderColdOpenThread()

        fireEvent.touchStart(viewport, { target: viewport })
        landRows()
        expect(viewport.hasAttribute('data-berry-gesture-parked')).toBe(true)

        // A parked gesture never outlives the initial settle window.
        act(() => {
            vi.advanceTimersByTime(1_000)
        })
        expect(viewport.hasAttribute('data-berry-gesture-parked')).toBe(true)

        fireEvent.touchEnd(viewport, { target: viewport })
        act(() => {
            vi.advanceTimersByTime(400)
        })
        expect(viewport.hasAttribute('data-berry-gesture-parked')).toBe(true)
        act(() => {
            vi.advanceTimersByTime(400)
        })
        expect(viewport.hasAttribute('data-berry-gesture-parked')).toBe(false)
    })

    it('never keeps a parked touch past the initial settle window', () => {
        const { viewport, landRows } = renderColdOpenThread()

        fireEvent.touchStart(viewport, { target: viewport })
        landRows()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.hasAttribute('data-berry-gesture-parked')).toBe(false)
    })

    it('still follows a new upward gesture that begins after the rows land', () => {
        const { viewport, onViewModeChange, landRows } = renderColdOpenThread()

        fireEvent.wheel(viewport, { deltaY: -120 })
        landRows()
        expect(viewport.scrollTop).toBe(702)

        // The burst above has ended (past the skeleton continuation gap): the
        // next one is aimed at the conversation the user can now see.
        act(() => {
            vi.advanceTimersByTime(700)
        })
        fireEvent.wheel(viewport, { deltaY: -80 })
        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(520)
        expect(onViewModeChange).toHaveBeenLastCalledWith('history')
    })
})

describe('explicit tail scrolling', () => {
    it('renders the unread count inside the compact bottom control', () => {
        const { container } = renderThread(vi.fn(), 7)
        const button = container.querySelector<HTMLButtonElement>('button[aria-label*="7"]')

        expect(button).not.toBeNull()
        expect(button).toHaveClass('rounded-full', 'h-6', 'w-6')
        expect(button).toHaveClass('bg-[var(--app-button)]', 'text-[var(--app-button-text)]')
        expect(button?.querySelector('span')).toHaveClass('translate-y-px')
        expect(button?.textContent).toContain('7')
    })

    it('uses the same smooth end-alignment scroll as outline navigation', () => {
        const scrollIntoView = vi.fn()
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            writable: true,
            value: scrollIntoView
        })
        const { rerenderThread } = renderThread()

        rerenderThread(1)

        expect(scrollIntoView).toHaveBeenCalledWith({ block: 'end', behavior: 'smooth' })
    })

    it('retargets the smooth tail jump when content grows during the animation', () => {
        const scrollIntoView = vi.fn()
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            writable: true,
            value: scrollIntoView
        })
        const { rerenderThread } = renderThread()

        rerenderThread(1)
        expect(scrollIntoView).toHaveBeenCalledTimes(1)

        act(() => {
            resizeCallbacks.at(-1)?.()
            vi.advanceTimersByTime(16)
        })

        expect(scrollIntoView).toHaveBeenCalledTimes(2)
        expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'end', behavior: 'smooth' })
    })

    it('stays in tail mode through smooth-scroll progress and content growth', () => {
        const { viewport, onViewModeChange, rerenderThread } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        fireEvent.wheel(viewport, { deltaY: -100 })
        viewport.scrollTop = 400
        fireEvent.scroll(viewport)
        expect(onViewModeChange).toHaveBeenLastCalledWith('history')

        Object.defineProperty(viewport, 'scrollTo', {
            configurable: true,
            value: vi.fn()
        })
        onViewModeChange.mockClear()
        rerenderThread(1)
        expect(onViewModeChange).toHaveBeenLastCalledWith('tail')

        viewport.scrollTop = 500
        fireEvent.scroll(viewport)
        Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1_400 })
        viewport.scrollTop = 650
        fireEvent.scroll(viewport)

        expect(onViewModeChange).not.toHaveBeenCalledWith('history')

        viewport.scrollTop = 870
        fireEvent.scroll(viewport)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })
})

describe('width reflow', () => {
    it('keeps the first visible message in place when the chat width changes', () => {
        searchTargetTestState.renderMessages = () => (
            <>
                <div id="berry-message-session:a">a</div>
                <div id="berry-message-session:b">b</div>
            </>
        )
        const { viewport, container } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        const content = container.querySelector<HTMLElement>('.chat-scroll-content')!
        const first = container.querySelector<HTMLElement>('[id="berry-message-session:a"]')!
        const second = container.querySelector<HTMLElement>('[id="berry-message-session:b"]')!
        // Narrow layouts wrap message "a" onto more lines, pushing "b" down.
        let width = 800
        const firstHeight = () => (width === 800 ? 300 : 500)
        const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: width, width, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
        viewport.getBoundingClientRect = () => rect(0, 530)
        content.getBoundingClientRect = () => rect(-viewport.scrollTop, 1_232)
        first.getBoundingClientRect = () => rect(-viewport.scrollTop, firstHeight())
        second.getBoundingClientRect = () => rect(firstHeight() - viewport.scrollTop, 400)

        // Read in history: message "b" sits 50px below the viewport top.
        // (A wheel tick marks the scroll as the reader's; a bare programmatic
        // scroll right after the tail settles reads as layout churn.)
        fireEvent.wheel(viewport, { deltaY: -100 })
        viewport.scrollTop = 350
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(20)
            for (const callback of resizeCallbacks) callback()
            vi.advanceTimersByTime(16)
        })
        expect(second.getBoundingClientRect().top - viewport.getBoundingClientRect().top).toBe(-50)

        width = 500
        act(() => {
            for (const callback of resizeCallbacks) callback()
            vi.advanceTimersByTime(16)
        })

        expect(second.getBoundingClientRect().top - viewport.getBoundingClientRect().top).toBe(-50)
        expect(viewport.scrollTop).toBe(550)
    })
})

describe('width reflow inside a long message', () => {
    it('keeps the same relative spot when the anchored message itself shrinks', () => {
        searchTargetTestState.renderMessages = () => (
            <>
                <div id="berry-message-session:a">a</div>
                <div id="berry-message-session:b">b</div>
            </>
        )
        const { viewport, container } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        const content = container.querySelector<HTMLElement>('.chat-scroll-content')!
        const first = container.querySelector<HTMLElement>('[id="berry-message-session:a"]')!
        const second = container.querySelector<HTMLElement>('[id="berry-message-session:b"]')!
        // Closing the panel widens the chat: the long reply "a" shrinks from 1000px to 500px.
        let width = 500
        const firstHeight = () => (width === 500 ? 1_000 : 500)
        const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: width, width, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
        viewport.getBoundingClientRect = () => rect(0, 530)
        content.getBoundingClientRect = () => rect(-viewport.scrollTop, 1_232)
        first.getBoundingClientRect = () => rect(-viewport.scrollTop, firstHeight())
        second.getBoundingClientRect = () => rect(firstHeight() - viewport.scrollTop, 400)

        // 700px into "a" (70% of it).
        fireEvent.wheel(viewport, { deltaY: -100 })
        viewport.scrollTop = 700
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(20)
            for (const callback of resizeCallbacks) callback()
            vi.advanceTimersByTime(16)
        })

        width = 800
        act(() => {
            for (const callback of resizeCallbacks) callback()
            vi.advanceTimersByTime(16)
        })

        // Still 70% into "a", not past its end into "b".
        expect(viewport.scrollTop).toBe(350)
        expect(first.getBoundingClientRect().bottom).toBeGreaterThan(0)
    })

    it('keeps the pre-reflow anchor when a drag changes the width again before the scroll frame runs', () => {
        searchTargetTestState.renderMessages = () => (
            <>
                <div id="berry-message-session:a">a</div>
                <div id="berry-message-session:b">b</div>
            </>
        )
        const { viewport, container } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        const content = container.querySelector<HTMLElement>('.chat-scroll-content')!
        const first = container.querySelector<HTMLElement>('[id="berry-message-session:a"]')!
        const second = container.querySelector<HTMLElement>('[id="berry-message-session:b"]')!
        let width = 800
        const heights: Record<number, number> = { 800: 300, 650: 400, 500: 500 }
        const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: width, width, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
        viewport.getBoundingClientRect = () => rect(0, 530)
        content.getBoundingClientRect = () => rect(-viewport.scrollTop, 1_232)
        first.getBoundingClientRect = () => rect(-viewport.scrollTop, heights[width]!)
        second.getBoundingClientRect = () => rect(heights[width]! - viewport.scrollTop, 400)

        fireEvent.wheel(viewport, { deltaY: -100 })
        viewport.scrollTop = 350
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(20)
            for (const callback of resizeCallbacks) callback()
            vi.advanceTimersByTime(16)
        })

        // First drag step: the observer restores, and its scroll queues a frame.
        width = 650
        act(() => {
            for (const callback of resizeCallbacks) callback()
            vi.advanceTimersByTime(16)
        })
        fireEvent.scroll(viewport)
        // Second step lands before that frame runs.
        width = 500
        act(() => {
            vi.advanceTimersByTime(20)
            for (const callback of resizeCallbacks) callback()
            vi.advanceTimersByTime(16)
        })

        expect(second.getBoundingClientRect().top - viewport.getBoundingClientRect().top).toBe(-50)
    })
})

describe('search target loading', () => {
    it('keeps both navigation arrows active for a single result and re-jumps to it', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div data-berry-source-message-id="target-message">target</div>
        )

        const { queryClient, renderHappyThread } = renderSearchThread({
            initialTargetMessageId: 'target-message',
            initialTargetMessageQuery: 'target',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        })
        const result = render(renderHappyThread())
        act(() => {
            queryClient.setQueryData(queryKeys.sessionContentSearch('search-target-session', 'target'), {
                matches: [{
                    messageId: 'target-message',
                    role: 'user' as const,
                    seq: 1,
                    createdAt: 1,
                    snippet: 'target'
                }],
                total: 1
            })
            result.rerender(renderHappyThread())
        })

        await act(async () => {
            await Promise.resolve()
            await Promise.resolve()
            await Promise.resolve()
        })
        const previous = result.getByRole('button', { name: 'Previous match' })
        expect(previous).not.toBeDisabled()
        const next = result.getByRole('button', { name: 'Next match' })
        expect(next).not.toBeDisabled()
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)

        fireEvent.click(previous)
        await act(async () => {
            await Promise.resolve()
        })
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(2)

        fireEvent.click(next)
        await act(async () => {
            await Promise.resolve()
        })
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(3)
    })

    it('waits for assistant-ui to apply the current message window before anchoring', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div data-berry-source-message-id="target-message">stale target</div>
        )

        const options = {
            initialTargetMessageId: 'target-message',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 2,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        expect(result.container.querySelector('[data-testid="search-target-status"]')?.textContent)
            .toContain('Locating message')
        expect(onLoadMessageContext).not.toHaveBeenCalled()
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()

        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        await act(async () => {
            result.rerender(renderHappyThread())
            await Promise.resolve()
            await Promise.resolve()
            await Promise.resolve()
        })

        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
        expect(result.container.querySelector('[data-testid="search-target-status"]')).not.toBeInTheDocument()
    })

    it('refreshes cached server context before anchoring an already-rendered target', async () => {
        let resolveContext: ((loaded: boolean) => void) | undefined
        const onLoadMessageContext = vi.fn(() => new Promise<boolean>((resolve) => {
            resolveContext = resolve
        }))
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div data-berry-source-message-id="target-message">cached target</div>
        )

        const { renderHappyThread } = renderSearchThread({
            initialTargetMessageId: 'target-message',
            searchRequestId: 7,
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        })
        render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })

        expect(onLoadMessageContext).toHaveBeenCalledWith('target-message')
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()

        await act(async () => {
            resolveContext?.(true)
            await Promise.resolve()
            await Promise.resolve()
            await Promise.resolve()
        })

        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
    })

    it('uses the transient pending-request highlight for a tool-card target', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <details>
                <summary>Collapsed details</summary>
                <div id="berry-message-tool-call:call-1" data-berry-source-message-id="tool-call:call-1">tool card</div>
            </details>
        )

        const { renderHappyThread } = renderSearchThread({
            initialTargetMessageId: 'tool-call:call-1',
            targetHighlightKind: 'pending-request',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1,
        })
        const scrollTo = vi.spyOn(HTMLElement.prototype, 'scrollTo')
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
            await Promise.resolve()
        })

        expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' }))
        result.rerender(renderHappyThread(null))
        scrollTo.mockClear()
        act(() => {
            for (const callback of resizeCallbacks) callback()
        })
        expect(scrollTo).not.toHaveBeenCalledWith(expect.objectContaining({ behavior: 'instant' }))
        const target = result.container.querySelector<HTMLElement>('[data-berry-source-message-id="tool-call:call-1"]')
        expect(result.container.querySelector('details')).toHaveProperty('open', true)
        expect(target).toHaveClass('berry-message-pending-target')
        expect(target).not.toHaveClass('berry-message-search-target')
        act(() => { vi.advanceTimersByTime(1_800) })
        expect(target).not.toHaveClass('berry-message-pending-target')
    })

    it('navigates a synthesized pending card without loading transcript context', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(false)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div data-berry-source-message-id="tool-call:cursor-question">synthesized question</div>
        )

        const { renderHappyThread } = renderSearchThread({
            initialTargetMessageId: 'tool-call:cursor-question',
            targetHighlightKind: 'pending-request',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1,
        })
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
            await Promise.resolve()
        })

        const target = result.container.querySelector<HTMLElement>('[data-berry-source-message-id="tool-call:cursor-question"]')
        expect(target).toHaveClass('berry-message-pending-target')
        expect(onLoadMessageContext).not.toHaveBeenCalled()
        expect(onInitialTargetConsumed).toHaveBeenCalledOnce()
    })
    it('clears a fallback card highlight when the search target is dismissed', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div data-berry-source-message-id="target-message">target card</div>
        )

        const options = {
            initialTargetMessageId: 'target-message' as string | undefined,
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1,
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })

        const target = result.container.querySelector<HTMLElement>('[data-berry-source-message-id="target-message"]')
        expect(target).toHaveClass('berry-message-search-target')
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)

        options.initialTargetMessageId = undefined
        options.messagesVersion = 2
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        act(() => {
            result.rerender(renderHappyThread())
        })

        expect(target).not.toHaveClass('berry-message-search-target')
    })

    it('visibly highlights a markdown match spanning rendered text nodes', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div data-berry-source-message-id="target-message">
                KV <strong>Cache</strong>
            </div>
        )

        const { renderHappyThread } = renderSearchThread({
            initialTargetMessageId: 'target-message',
            initialTargetMessageQuery: 'KV Cache',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        })
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })

        const markers = result.container.querySelectorAll<HTMLElement>(
            '[data-berry-source-search-match="true"]'
        )
        expect(markers.length).toBeGreaterThan(1)
        expect(Array.from(markers).map((marker) => marker.textContent).join(''))
            .toContain('KV Cache')
        expect(result.container.querySelector('strong [data-berry-source-search-match="true"]'))
            .toBeInTheDocument()
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
    })

    it('loads context after the runtime catches up when the target is not in the latest window', () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => null

        const options = {
            initialTargetMessageId: 'target-message',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 2,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        expect(onLoadMessageContext).not.toHaveBeenCalled()

        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        act(() => {
            result.rerender(renderHappyThread())
        })

        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()
    })

    it('waits for assistant-ui to render a loaded context instead of requesting it again', async () => {
        let resolveContext: ((loaded: boolean) => void) | undefined
        const onLoadMessageContext = vi.fn(() => new Promise<boolean>((resolve) => {
            resolveContext = resolve
        }))
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => null

        const options = {
            initialTargetMessageId: 'target-message',
            initialTargetMessageQuery: 'cache',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(resolveContext).toBeDefined()

        await act(async () => {
            resolveContext?.(true)
            await Promise.resolve()
        })

        result.rerender(renderHappyThread())
        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()

        searchTargetTestState.renderMessages = () => (
            <div data-berry-source-message-id="target-message">cache hit</div>
        )
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 1 }
        options.messagesVersion = 2
        options.historyVersion = 1
        options.rawMessagesCount = 3
        act(() => {
            result.rerender(renderHappyThread())
        })

        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
        expect(result.container.querySelector('[data-berry-source-search-match="true"]')).toBeInTheDocument()
    })

    it('does not let a later initial render reset a consumed historical jump to tail', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        const onViewModeChange = vi.fn<(mode: 'tail' | 'history') => void>()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => null

        const options = {
            initialTargetMessageId: 'target-message' as string | undefined,
            onLoadMessageContext,
            onInitialTargetConsumed,
            onViewModeChange,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })
        searchTargetTestState.renderMessages = () => (
            <div data-berry-source-message-id="target-message">target</div>
        )
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 1 }
        options.messagesVersion = 2
        options.historyVersion = 1
        options.rawMessagesCount = 2
        act(() => {
            result.rerender(renderHappyThread())
        })
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)

        onViewModeChange.mockClear()
        options.initialTargetMessageId = undefined
        options.messagesVersion = 3
        act(() => {
            result.rerender(renderHappyThread())
        })

        expect(onViewModeChange).not.toHaveBeenCalledWith('tail')
    })

    it('retries a transient context rejection without clearing the route target', async () => {
        const onLoadMessageContext = vi.fn()
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => null

        const options = {
            initialTargetMessageId: 'target-message',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })
        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()

        act(() => {
            vi.advanceTimersByTime(75)
        })
        await act(async () => {
            await Promise.resolve()
        })
        expect(onLoadMessageContext).toHaveBeenCalledTimes(2)
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()

        searchTargetTestState.renderMessages = () => (
            <div data-berry-source-message-id="target-message">target</div>
        )
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 1 }
        options.messagesVersion = 2
        options.historyVersion = 1
        options.rawMessagesCount = 2
        act(() => {
            result.rerender(renderHappyThread())
        })

        expect(onLoadMessageContext).toHaveBeenCalledTimes(2)
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
    })

    it('dismisses the route target after terminal context-load failure', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(false)
        const onInitialTargetConsumed = vi.fn()
        const onSearchTargetDismissed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => null

        const options = {
            initialTargetMessageId: 'target-message',
            onLoadMessageContext,
            onInitialTargetConsumed,
            onSearchTargetDismissed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })
        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)

        for (let attempt = 0; attempt < 3; attempt += 1) {
            act(() => {
                vi.advanceTimersByTime(75)
            })
            await act(async () => {
                await Promise.resolve()
            })
        }

        expect(onLoadMessageContext).toHaveBeenCalledTimes(4)
        expect(onSearchTargetDismissed).toHaveBeenCalledTimes(1)
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()
    })

    it('resets a consumed target so the same result can be opened again', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => null

        const options = {
            initialTargetMessageId: 'target-message' as string | undefined,
            searchRequestId: undefined as number | undefined,
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })
        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)

        searchTargetTestState.renderMessages = () => (
            <div data-berry-source-message-id="target-message">target</div>
        )
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 1 }
        options.messagesVersion = 2
        options.historyVersion = 1
        options.rawMessagesCount = 2
        act(() => {
            result.rerender(renderHappyThread())
        })
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)

        options.searchRequestId = 1
        searchTargetTestState.renderMessages = () => null
        searchTargetTestState.extras = { messagesVersion: 3, historyVersion: 2 }
        options.messagesVersion = 3
        options.historyVersion = 2
        act(() => {
            result.rerender(renderHappyThread())
        })

        await act(async () => {
            await Promise.resolve()
        })
        expect(onLoadMessageContext).toHaveBeenCalledTimes(2)
    })
})
describe('tail following survives layout-driven movement', () => {
    it('re-pins to the tail when content grows without a user gesture', () => {
        const { viewport, onViewModeChange } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        expect(viewport.scrollTop).toBe(702)

        // Streaming assistant output grows the transcript while the viewport
        // sits still, so distanceFromBottom increases without any scroll input.
        Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1_400 })
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(0)
        })

        expect(viewport.scrollTop).toBe(870)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('re-pins to the tail when the mobile keyboard shrinks the viewport', () => {
        const { viewport, onViewModeChange } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        expect(viewport.scrollTop).toBe(702)

        // Opening the keyboard shortens the visual viewport; the browser
        // reports a scroll without any upward gesture from the user.
        Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 })
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(0)
        })

        expect(viewport.scrollTop).toBe(832)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })
})

type SwitchThreadProps = {
    sessionId: string
    isSyncingTail: boolean
    hasMoreMessages: boolean
    rawMessagesCount: number
    messagesVersion: number
    historyVersion: number
    onLoadMore: (onBeforeApply?: (historyVersion: number) => boolean) => Promise<OlderLoadOutcome>
    onViewModeChange: (mode: 'tail' | 'history') => void
    keyBySession?: boolean
}

function createSwitchThreadRenderer(initialProps: SwitchThreadProps) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    const api = {
        getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false })
    } as unknown as ApiClient
    const buildElement = (props: SwitchThreadProps) => (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <HappyThread
                    key={props.keyBySession ? props.sessionId : undefined}
                    api={api}
                    session={{ metadata: {} } as Session}
                    sessionId={props.sessionId}
                    metadata={null}
                    disabled={false}
                    onRefresh={vi.fn()}
                    onViewModeChange={props.onViewModeChange}
                    isSyncingTail={props.isSyncingTail}
                    messagesWarning={null}
                    hasMoreMessages={props.hasMoreMessages}
                    isLoadingMoreMessages={false}
                    onLoadMore={props.onLoadMore}
                    onCancelLoadMore={vi.fn()}
                    unseenCount={0}
                    rawMessagesCount={props.rawMessagesCount}
                    normalizedMessagesCount={props.rawMessagesCount}
                    messagesVersion={props.messagesVersion}
                    historyVersion={props.historyVersion}
                    forceScrollToken={0}
                    outlineOpen={false}
                    outlineItems={[]}
                    onOutlineOpenChange={vi.fn()}
                />
            </I18nProvider>
        </QueryClientProvider>
    )
    const result = render(buildElement(initialProps))
    const viewport = result.container.querySelector<HTMLElement>('.chat-scroll-y')
    const sentinel = result.container.querySelector<HTMLElement>('.chat-scroll-content > [aria-hidden="true"]')
    if (!viewport || !sentinel) {
        throw new Error('Chat viewport or sentinel was not rendered')
    }
    return {
        ...result,
        viewport,
        sentinel,
        rerenderWith: (nextProps: SwitchThreadProps) => result.rerender(buildElement(nextProps))
    }
}

describe('session switch tail anchoring', () => {
    it('fills an uncovered initial tail immediately and keeps tail pinned through prepend and async resize', async () => {
        let resolveLoadMore!: (outcome: OlderLoadOutcome) => void
        let pendingOnBeforeApply: ((historyVersion: number) => boolean) | undefined
        const onLoadMore = vi.fn((onBeforeApply?: (historyVersion: number) => boolean) => {
            pendingOnBeforeApply = onBeforeApply
            return new Promise<OlderLoadOutcome>((resolve) => {
                resolveLoadMore = resolve
            })
        })
        const onViewModeChange = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }

        const props: SwitchThreadProps = {
            sessionId: 'session-uncovered',
            isSyncingTail: false,
            hasMoreMessages: true,
            rawMessagesCount: 20,
            messagesVersion: 1,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange,
            keyBySession: true
        }
        const { viewport, sentinel, rerenderWith, queryByRole } = createSwitchThreadRenderer(props)
        let scrollHeight = 320
        const clientHeight = 530
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, get: () => scrollHeight },
            clientHeight: { configurable: true, value: clientHeight }
        })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: clientHeight } as DOMRect)
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))

        // Trigger initial layout resize once viewport geometry is measured; should start
        // older coverage immediately without waiting 1,800ms.
        act(() => {
            resizeCallbacks.at(-1)?.()
            vi.advanceTimersByTime(16)
        })
        expect(onLoadMore).toHaveBeenCalledTimes(1)

        await act(async () => {
            expect(pendingOnBeforeApply?.(1)).toBe(true)
            resolveLoadMore({ kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 20 })
            await Promise.resolve()
        })

        scrollHeight = 2_400
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 1 }
        act(() => {
            rerenderWith({ ...props, messagesVersion: 2, historyVersion: 1 })
        })
        expect(viewport.scrollTop).toBe(1_870)

        // Subsequent async height growth in the prepended older messages (markdown/code/images)
        // must keep the viewport pinned to the newest tail.
        scrollHeight = 2_900
        fireEvent.scroll(viewport)
        act(() => {
            resizeCallbacks.at(-1)?.()
            vi.advanceTimersByTime(3_000)
        })

        expect(viewport.scrollTop).toBe(2_370)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
        expect(queryByRole('button', { name: /scroll to bottom/i })).toBeNull()
    })

    it('does not trigger coverage loads while pinned at bottom within the 200px preload margin', () => {
        const onLoadMore = vi.fn().mockResolvedValue({ kind: 'stopped', reason: 'exhausted' } satisfies OlderLoadOutcome)
        const onViewModeChange = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }

        const props: SwitchThreadProps = {
            sessionId: 'session-filled-margin',
            isSyncingTail: false,
            hasMoreMessages: true,
            rawMessagesCount: 20,
            messagesVersion: 1,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange,
            keyBySession: true
        }
        const { viewport, sentinel, queryByRole } = createSwitchThreadRenderer(props)
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, value: 680 },
            clientHeight: { configurable: true, value: 530 }
        })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 530 } as DOMRect)
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))

        act(() => {
            viewport.scrollTop = 150
            resizeCallbacks.at(-1)?.()
            vi.advanceTimersByTime(3_000)
        })

        expect(onLoadMore).not.toHaveBeenCalled()
        expect(viewport.scrollTop).toBe(150)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
        expect(queryByRole('button', { name: /scroll to bottom/i })).toBeNull()

        fireEvent.wheel(viewport, { deltaY: -100 })
        expect(onLoadMore).toHaveBeenCalledTimes(1)
    })

    it('waits for assistant-ui runtime extras to catch up before arming initial tail settling', () => {
        const onLoadMore = vi.fn().mockResolvedValue({ kind: 'stopped', reason: 'exhausted' } satisfies OlderLoadOutcome)
        const onViewModeChange = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }

        const propsA: SwitchThreadProps = {
            sessionId: 'session-deferred-a',
            isSyncingTail: false,
            hasMoreMessages: false,
            rawMessagesCount: 5,
            messagesVersion: 1,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange
        }
        const { viewport, rerenderWith } = createSwitchThreadRenderer(propsA)
        let scrollHeight = 530
        const clientHeight = 530
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, get: () => scrollHeight },
            clientHeight: { configurable: true, value: clientHeight }
        })
        act(() => {
            vi.advanceTimersByTime(2_000)
        })
        expect(viewport.scrollTop).toBe(0)

        // Session switches and messagesVersion increments to 2, while assistant-ui
        // still renders stale DOM (extras.messagesVersion === 1).
        const propsB: SwitchThreadProps = {
            ...propsA,
            sessionId: 'session-deferred-b',
            rawMessagesCount: 20,
            messagesVersion: 2
        }
        act(() => {
            rerenderWith(propsB)
            vi.advanceTimersByTime(2_000)
        })

        // One passive effect later, assistant-ui applies messagesVersion 2 and
        // mounts the taller transcript. Initial settling must now scroll to the bottom.
        scrollHeight = 1_600
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        act(() => {
            rerenderWith(propsB)
        })
        expect(viewport.scrollTop).toBe(1_070)

        act(() => {
            vi.advanceTimersByTime(2_000)
        })
        expect(viewport.scrollTop).toBe(1_070)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('re-pins non-explicit scroll movement during isSyncingTail while preserving explicit upward scrolls', () => {
        const onLoadMore = vi.fn().mockResolvedValue({ kind: 'stopped', reason: 'exhausted' } satisfies OlderLoadOutcome)
        const onViewModeChangeA = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }

        const propsA: SwitchThreadProps = {
            sessionId: 'session-cached-nonexplicit',
            isSyncingTail: true,
            hasMoreMessages: false,
            rawMessagesCount: 20,
            messagesVersion: 1,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange: onViewModeChangeA,
            keyBySession: true
        }
        const first = createSwitchThreadRenderer(propsA)
        Object.defineProperties(first.viewport, {
            scrollHeight: { configurable: true, value: 1_232 },
            clientHeight: { configurable: true, value: 530 }
        })
        first.viewport.scrollTop = 702
        fireEvent.scroll(first.viewport)

        first.viewport.scrollTop = 520
        fireEvent.scroll(first.viewport)
        expect(first.viewport.scrollTop).toBe(702)
        expect(onViewModeChangeA).not.toHaveBeenCalledWith('history')
        expect(first.queryByRole('button', { name: /scroll to bottom/i })).toBeNull()

        cleanup()
        const onViewModeChangeB = vi.fn()
        const propsB: SwitchThreadProps = {
            ...propsA,
            sessionId: 'session-cached-explicit',
            onViewModeChange: onViewModeChangeB
        }
        const second = createSwitchThreadRenderer(propsB)
        Object.defineProperties(second.viewport, {
            scrollHeight: { configurable: true, value: 1_232 },
            clientHeight: { configurable: true, value: 530 }
        })
        vi.spyOn(second.viewport, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            right: 320,
            bottom: 530
        } as DOMRect)
        second.viewport.scrollTop = 702
        fireEvent.scroll(second.viewport)

        const pointerDown = new Event('pointerdown', { bubbles: true })
        Object.defineProperty(pointerDown, 'button', { value: 0 })
        fireEvent(second.viewport, pointerDown)
        second.viewport.scrollTop = 450
        fireEvent.scroll(second.viewport)
        fireEvent.pointerUp(window)

        expect(second.viewport.scrollTop).toBe(450)
        expect(onViewModeChangeB).toHaveBeenLastCalledWith('history')

        onViewModeChangeB.mockClear()
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        act(() => {
            second.rerenderWith({
                ...propsB,
                isSyncingTail: false,
                messagesVersion: 2
            })
            vi.advanceTimersByTime(2_000)
        })

        expect(second.viewport.scrollTop).toBe(450)
        expect(onViewModeChangeB).not.toHaveBeenCalledWith('tail')
    })

    it('preserves the bottom edge of the first card when an older prepend merges into and grows it', async () => {
        let resolveLoadMore!: (outcome: OlderLoadOutcome) => void
        let pendingOnBeforeApply: ((historyVersion: number) => boolean) | undefined
        const onLoadMore = vi.fn((onBeforeApply?: (historyVersion: number) => boolean) => {
            pendingOnBeforeApply = onBeforeApply
            return new Promise<OlderLoadOutcome>((resolve) => {
                resolveLoadMore = resolve
            })
        })
        const onViewModeChange = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div id="berry-message-tool-group:tg-1">merged tools</div>
        )

        const props: SwitchThreadProps = {
            sessionId: 'session-card-growth',
            isSyncingTail: false,
            hasMoreMessages: true,
            rawMessagesCount: 20,
            messagesVersion: 1,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange,
            keyBySession: true
        }
        const { container, viewport, sentinel, rerenderWith } = createSwitchThreadRenderer(props)
        let scrollHeight = 2_000
        const clientHeight = 530
        let cardDocTop = 12
        let cardHeight = 120
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, get: () => scrollHeight },
            clientHeight: { configurable: true, value: clientHeight }
        })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            right: 320,
            bottom: clientHeight
        } as DOMRect)
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))
        const card = container.querySelector<HTMLElement>('#berry-message-tool-group\\:tg-1')!
        vi.spyOn(card, 'getBoundingClientRect').mockImplementation(() => ({
            top: cardDocTop - viewport.scrollTop,
            bottom: cardDocTop + cardHeight - viewport.scrollTop,
            height: cardHeight
        } as DOMRect))

        act(() => {
            vi.advanceTimersByTime(3_000)
        })
        expect(viewport.scrollTop).toBe(1_470)

        const pointerDown = new Event('pointerdown', { bubbles: true })
        Object.defineProperty(pointerDown, 'button', { value: 0 })
        fireEvent(viewport, pointerDown)
        viewport.scrollTop = 0
        fireEvent.scroll(viewport)
        fireEvent.pointerUp(window)
        expect(onLoadMore).toHaveBeenCalledTimes(1)

        await act(async () => {
            expect(pendingOnBeforeApply?.(1)).toBe(true)
            resolveLoadMore({ kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 50 })
            await Promise.resolve()
        })

        // Prepended rows push the first card down by 900px AND merge older tools
        // into the top of the card, growing its height from 120px to 420px.
        scrollHeight = 3_200
        cardDocTop = 912
        cardHeight = 420
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 1 }
        act(() => {
            rerenderWith({ ...props, messagesVersion: 2, historyVersion: 1 })
        })

        // Bottom edge was at 132px; after prepending it must stay at 132px
        // (scrollTop = 912 + 420 - 132 = 1200) rather than aligning the new top
        // (scrollTop = 900) and jumping 300px upward.
        expect(viewport.scrollTop).toBe(1_200)
    })

    it('defers automatic coverage loads until runtime extras commit initial tail messages', () => {
        const onLoadMore = vi.fn().mockResolvedValue({ kind: 'stopped', reason: 'exhausted' } satisfies OlderLoadOutcome)
        const onViewModeChange = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 0, historyVersion: 0 }

        const initialProps: SwitchThreadProps = {
            sessionId: 'session-pre-runtime-commit',
            isSyncingTail: true,
            hasMoreMessages: false,
            rawMessagesCount: 0,
            messagesVersion: 0,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange,
            keyBySession: true
        }
        const { viewport, sentinel, rerenderWith } = createSwitchThreadRenderer(initialProps)
        let scrollHeight = 600
        const clientHeight = 600
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, get: () => scrollHeight },
            clientHeight: { configurable: true, value: clientHeight }
        })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: clientHeight } as DOMRect)
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))

        // Tail sync finishes with 20 messages (messagesVersion = 1), while
        // assistant-ui still renders stale empty DOM (extras.messagesVersion = 0).
        const loadedProps: SwitchThreadProps = {
            ...initialProps,
            isSyncingTail: false,
            hasMoreMessages: true,
            rawMessagesCount: 20,
            messagesVersion: 1
        }
        act(() => {
            rerenderWith(loadedProps)
            resizeCallbacks.at(-1)?.()
            vi.advanceTimersByTime(2_000)
        })
        expect(onLoadMore).not.toHaveBeenCalled()

        // Once runtime extras commit the initial page (overflow = 120px < 200px),
        // HappyThread pins to the bottom and must not trigger a coverage prepend.
        scrollHeight = 720
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        act(() => {
            rerenderWith(loadedProps)
            resizeCallbacks.at(-1)?.()
            vi.advanceTimersByTime(3_000)
        })
        expect(viewport.scrollTop).toBe(120)
        expect(onLoadMore).not.toHaveBeenCalled()
    })

    it('preserves tail following after an upward wheel on a short exhausted conversation when streaming grows content', () => {
        const onLoadMore = vi.fn().mockResolvedValue({ kind: 'stopped', reason: 'exhausted' } satisfies OlderLoadOutcome)
        const onViewModeChange = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }

        const initialProps: SwitchThreadProps = {
            sessionId: 'session-short-exhausted-wheel',
            isSyncingTail: false,
            hasMoreMessages: false,
            rawMessagesCount: 2,
            messagesVersion: 1,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange,
            keyBySession: true
        }
        const { viewport, sentinel, rerenderWith, queryByRole } = createSwitchThreadRenderer(initialProps)
        let scrollHeight = 300
        const clientHeight = 530
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, get: () => scrollHeight },
            clientHeight: { configurable: true, value: clientHeight }
        })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: clientHeight } as DOMRect)
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))

        act(() => {
            vi.advanceTimersByTime(2_000)
        })

        // Upward wheel on a short, exhausted conversation cannot scroll or load
        // older history; it must not silently break tail-following.
        fireEvent.wheel(viewport, { deltaY: -120 })
        expect(onLoadMore).not.toHaveBeenCalled()
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')

        // Subsequent streaming output grows beyond the viewport; HappyThread must
        // stay pinned to the bottom without rendering a jump-to-bottom button.
        scrollHeight = 1_200
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        act(() => {
            rerenderWith({
                ...initialProps,
                messagesVersion: 2
            })
            resizeCallbacks.at(-1)?.()
        })

        expect(viewport.scrollTop).toBe(670)
        expect(queryByRole('button', { name: /scroll to bottom/i })).toBeNull()
    })
})

describe('cached re-entry tail-sync indicator', () => {
    function renderCatchUpThread(options: {
        isCatchingUpFromCache: boolean
        rawMessagesCount: number
        restoring?: boolean
        isSyncingTail?: boolean
        loadStatus?: MessageWindowLoadStatus
        messagesWarning?: string | null
        onRetryLoad?: () => void
    }) {
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        return render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <HappyThread
                        api={{ getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }) } as unknown as ApiClient}
                        session={{ metadata: {} } as Session}
                        sessionId="catch-up-session"
                        metadata={null}
                        disabled={false}
                        onRefresh={vi.fn()}
                        onViewModeChange={vi.fn()}
                        isSyncingTail={options.isSyncingTail ?? options.isCatchingUpFromCache}
                        isCatchingUpFromCache={options.isCatchingUpFromCache}
                        restoring={options.restoring}
                        loadStatus={options.loadStatus}
                        onRetryLoad={options.onRetryLoad}
                        messagesWarning={options.messagesWarning ?? null}
                        hasMoreMessages={false}
                        isLoadingMoreMessages={false}
                        onLoadMore={vi.fn().mockResolvedValue({ status: 'exhausted' })}
                        onCancelLoadMore={vi.fn()}
                        unseenCount={0}
                        rawMessagesCount={options.rawMessagesCount}
                        normalizedMessagesCount={options.rawMessagesCount}
                        messagesVersion={1}
                        historyVersion={0}
                        forceScrollToken={0}
                        outlineOpen={false}
                        outlineItems={[]}
                        onOutlineOpenChange={vi.fn()}
                    />
                </I18nProvider>
            </QueryClientProvider>
        )
    }

    const queryIndicator = (container: HTMLElement) =>
        container.querySelector<HTMLElement>('[data-testid="tail-sync-status"]')

    it('shows the fetching-latest pill over stale cached rows during re-entry', () => {
        const { container } = renderCatchUpThread({ isCatchingUpFromCache: true, rawMessagesCount: 3 })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        const pill = queryIndicator(container)
        expect(pill).not.toBeNull()
        expect(pill?.getAttribute('role')).toBe('status')
        expect((pill?.textContent ?? '').trim().length).toBeGreaterThan(0)
    })

    // One style for every "the thread is working on it" notice: a session being restored says so in
    // the same pill, in the same place, as the thread pulling the latest messages.
    it('says "restoring" in the same pill, in the same place, as the fetch of the latest messages', () => {
        const catchingUp = renderCatchUpThread({ isCatchingUpFromCache: true, rawMessagesCount: 3 })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        const fetchPill = queryIndicator(catchingUp.container)
        expect(fetchPill).not.toBeNull()

        const restoring = renderCatchUpThread({ isCatchingUpFromCache: true, rawMessagesCount: 3, restoring: true })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        const restoringPill = restoring.container.querySelector<HTMLElement>('[data-testid="session-restoring-banner"]')
        expect(restoringPill).not.toBeNull()
        expect(restoringPill!.className).toBe(fetchPill!.className)
        expect(restoringPill!.getAttribute('role')).toBe('status')
        expect(restoringPill!.querySelectorAll('.animate-spin')).toHaveLength(1)
        // Only one pill at a time: restoring is what the user is waiting on.
        expect(queryIndicator(restoring.container)).toBeNull()
        expect(restoring.container.querySelectorAll('[role="status"][aria-live="polite"].pointer-events-none')).toHaveLength(1)
    })

    it('hides the pill once the catch-up fetch settles', () => {
        const { container } = renderCatchUpThread({ isCatchingUpFromCache: false, rawMessagesCount: 3 })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        expect(queryIndicator(container)).toBeNull()
    })

    it('never shows the pill for an empty window (the skeleton covers it)', () => {
        const { container } = renderCatchUpThread({ isCatchingUpFromCache: true, rawMessagesCount: 0 })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        expect(queryIndicator(container)).toBeNull()
    })

    // Three things the thread drew alike — a conversation still loading, one that failed to load and one
    // that is empty — are told apart by the window's load status (getMessageWindowLoadStatus).
    describe('what the load of the messages looks like', () => {
        const notice = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-testid="messages-load-failed"]')
        const viewport = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-berry-thread-viewport]')!
        const restOfPage = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-testid="tail-loading-status"]')

        it('waits with the skeleton for the first page alone: an empty conversation is drawn as soon as its page has landed', () => {
            const loading = renderCatchUpThread({ isCatchingUpFromCache: false, rawMessagesCount: 0, isSyncingTail: true, loadStatus: 'loading' })
            expect(viewport(loading.container)).toHaveAttribute('data-berry-awaiting-tail', 'true')

            const empty = renderCatchUpThread({ isCatchingUpFromCache: false, rawMessagesCount: 0, isSyncingTail: true, loadStatus: 'empty' })
            expect(viewport(empty.container)).not.toHaveAttribute('data-berry-awaiting-tail')
            expect(empty.container.querySelector('.animate-pulse')).toBeNull()
            expect(notice(empty.container)).toBeNull()
        })

        it('without the status, waits with the skeleton while the tail sync runs and nothing is drawn', () => {
            const { container } = renderCatchUpThread({ isCatchingUpFromCache: false, rawMessagesCount: 0, isSyncingTail: true })
            expect(viewport(container)).toHaveAttribute('data-berry-awaiting-tail', 'true')
        })

        it('says a load that failed in the app\'s words with the way to try again, not as an empty conversation with the error\'s own line', () => {
            const onRetryLoad = vi.fn()
            const { container } = renderCatchUpThread({
                isCatchingUpFromCache: false, rawMessagesCount: 0, isSyncingTail: false,
                loadStatus: 'failed', messagesWarning: 'Failed to fetch', onRetryLoad
            })
            act(() => {
                vi.advanceTimersByTime(0)
            })

            const card = notice(container)!
            expect(card).not.toBeNull()
            expect(card.getAttribute('role')).toBe('alert')
            expect(card.textContent).toContain('Messages could not be loaded')
            expect(container.textContent).not.toContain('Failed to fetch')
            expect(viewport(container)).not.toHaveAttribute('data-berry-awaiting-tail')

            fireEvent.click(within(card).getByRole('button', { name: 'Retry' }))
            expect(onRetryLoad).toHaveBeenCalledTimes(1)
        })

        it('keeps that notice while the next attempt is out, its button out of reach', () => {
            const { container } = renderCatchUpThread({
                isCatchingUpFromCache: false, rawMessagesCount: 0, isSyncingTail: true,
                loadStatus: 'retrying', messagesWarning: 'Failed to fetch', onRetryLoad: vi.fn()
            })

            const button = within(notice(container)!).getByRole('button')
            expect(button).toBeDisabled()
            expect(button).toHaveTextContent('Retrying…')
            expect(viewport(container)).not.toHaveAttribute('data-berry-awaiting-tail')
        })

        it('says a failed load over the rows that are on screen, floating where the list cannot scroll it away, with the way to try again', () => {
            const onRetryLoad = vi.fn()
            const { container } = renderCatchUpThread({
                isCatchingUpFromCache: false, rawMessagesCount: 3, isSyncingTail: false,
                loadStatus: 'failed', messagesWarning: 'Failed to fetch', onRetryLoad
            })
            act(() => {
                vi.advanceTimersByTime(0)
            })

            const pill = notice(container)!
            expect(pill).not.toBeNull()
            expect(pill.getAttribute('role')).toBe('status')
            expect(pill.textContent).toContain('Latest messages could not be loaded')
            // Over the list, not in it: the list scrolls, the pill stays.
            expect(pill.closest('[data-berry-thread-viewport]')).toBeNull()
            expect(pill.className).toContain('absolute')
            expect(container.querySelector('.chat-scroll-content')!.textContent).not.toContain('Failed to fetch')

            fireEvent.click(within(pill).getByRole('button', { name: 'Retry' }))
            expect(onRetryLoad).toHaveBeenCalledTimes(1)
        })

        it('says so while the rest of the page is read after its first rows are on screen', () => {
            const { container } = renderCatchUpThread({
                isCatchingUpFromCache: false, rawMessagesCount: 8, isSyncingTail: true, loadStatus: 'reconciling'
            })
            act(() => {
                vi.advanceTimersByTime(0)
            })

            const pill = restOfPage(container)!
            expect(pill).not.toBeNull()
            expect(pill.getAttribute('role')).toBe('status')
            expect(pill.textContent).toContain('Loading more messages…')
            expect(viewport(container)).not.toHaveAttribute('data-berry-awaiting-tail')
        })

        it('says nothing while a window that is current is synced again', () => {
            const { container } = renderCatchUpThread({
                isCatchingUpFromCache: false, rawMessagesCount: 8, isSyncingTail: true, loadStatus: 'ready'
            })
            act(() => {
                vi.advanceTimersByTime(0)
            })
            expect(restOfPage(container)).toBeNull()
            expect(notice(container)).toBeNull()
        })

        // A cached re-entry whose first page failed keeps its ask for the newest page (the retry is
        // made as that open), so the window still says it prefers the latest. What is on screen
        // must follow the load: failed is failed, with nothing left spinning (S9c: the pill went
        // round for ten seconds with nothing on the wire).
        it('says a failed cached open as failed over its rows, not as still fetching the latest', () => {
            const onRetryLoad = vi.fn()
            const { container } = renderCatchUpThread({
                isCatchingUpFromCache: true, rawMessagesCount: 3, isSyncingTail: false,
                loadStatus: 'failed', messagesWarning: 'Failed to fetch', onRetryLoad
            })
            act(() => {
                vi.advanceTimersByTime(0)
            })

            expect(queryIndicator(container)).toBeNull()
            expect(notice(container)!.textContent).toContain('Latest messages could not be loaded')
            fireEvent.click(within(notice(container)!).getByRole('button', { name: 'Retry' }))
            expect(onRetryLoad).toHaveBeenCalledTimes(1)
        })

        it('says a cached open that is being tried again as fetching the latest, with nothing left to press', () => {
            const { container } = renderCatchUpThread({
                isCatchingUpFromCache: true, rawMessagesCount: 3, isSyncingTail: true,
                loadStatus: 'retrying', messagesWarning: 'Failed to fetch', onRetryLoad: vi.fn()
            })
            act(() => {
                vi.advanceTimersByTime(0)
            })

            expect(queryIndicator(container)).not.toBeNull()
            expect(notice(container)).toBeNull()
        })
    })
})

describe('arrival of a message just sent', () => {
    const sessionId = 'mobile-scroll-session'
    type Animated = { element: Element; keyframes: Keyframe[] }
    let played: Animated[]
    let reduceMotion: boolean
    const originalAnimate = Object.getOwnPropertyDescriptor(Element.prototype, 'animate')
    const originalRect = Object.getOwnPropertyDescriptor(Element.prototype, 'getBoundingClientRect')
    const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia')

    beforeEach(() => {
        played = []
        reduceMotion = false
        Object.defineProperty(Element.prototype, 'animate', {
            configurable: true,
            writable: true,
            value(this: Element, keyframes: Keyframe[]) {
                played.push({ element: this, keyframes })
                return { finished: Promise.resolve(), cancel: vi.fn() } as unknown as Animation
            },
        })
        // jsdom lays nothing out; give every element a plausible box.
        Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
            configurable: true,
            writable: true,
            value: () => ({ top: 0, bottom: 60, left: 0, right: 300, width: 300, height: 60, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect,
        })
        Object.defineProperty(window, 'matchMedia', {
            configurable: true,
            writable: true,
            value: (query: string) => ({ matches: /reduced-motion/.test(query) && reduceMotion, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
        })
        clearMessageWindow(sessionId)
    })

    afterEach(() => {
        clearMessageWindow(sessionId)
        for (const [target, key, descriptor] of [
            [Element.prototype, 'animate', originalAnimate],
            [Element.prototype, 'getBoundingClientRect', originalRect],
            [window, 'matchMedia', originalMatchMedia],
        ] as const) {
            if (descriptor) Object.defineProperty(target, key, descriptor)
            else Reflect.deleteProperty(target, key)
        }
    })

    const sendNow = (localId: string, createdAt: number) => {
        appendOptimisticMessage(sessionId, {
            id: localId, seq: null, localId, createdAt, invokedAt: null, scheduledAt: null, status: 'sending', originalText: 'just sent',
            content: { role: 'user', content: { type: 'text', text: 'just sent' } },
        } as never)
    }

    it('plays once for the row that just arrived, after the tail has followed', () => {
        const view = renderThread()
        expect(played).toHaveLength(0)

        // A waiting row only arrives with a new window, which is what the thread is keyed on.
        act(() => { sendNow('local-new', 2_000) })
        const list = view.container.querySelector('.happy-thread-messages')!
        const row = list.lastElementChild as HTMLElement
        expect(row).toHaveAttribute('data-berry-local-send', 'true')
        expect(row).toHaveAttribute('data-berry-send-phase', 'sending')
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        view.rerenderThread(0)

        // The row alone fades in, in place: the list is never translated, the bubble never scaled
        // or offset — nothing is left mid-motion for a message being taken to jump from.
        expect(played.map((entry) => entry.element)).toEqual([row])
        const keyframes = played[0]!.keyframes as (Keyframe & { transform?: string })[]
        expect(keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }])
        expect(keyframes.every((frame) => frame.transform === undefined)).toBe(true)

        // Another commit, with or without a new window behind it, does not play it again.
        act(() => { view.rerenderThread(1) })
        searchTargetTestState.extras = { messagesVersion: 3, historyVersion: 0 }
        view.rerenderThread(1)
        expect(played).toHaveLength(1)
    })

    it('plays for the next one when it takes the place of the one before it, and only then', () => {
        // Two were already waiting when the conversation opened: the first is in the thread, the
        // second behind it in the pending panel. Neither arrives.
        sendNow('local-first', 1_000)
        sendNow('local-second', 2_000)
        const view = renderThread()
        const list = view.container.querySelector('.happy-thread-messages')!
        expect(list.lastElementChild).not.toHaveAttribute('data-berry-local-send')
        expect(played).toHaveLength(0)

        // The agent takes the first: the second leaves the panel and takes its place. That is its arrival.
        act(() => { markMessagesConsumed(sessionId, ['local-first'], 9_000) })
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        view.rerenderThread(0)
        expect(played).toHaveLength(1)
        expect(played.map((entry) => entry.element)).toEqual([list.lastElementChild])

        act(() => { view.rerenderThread(1) })
        expect(played).toHaveLength(1)
    })

    it('plays nothing for what was already waiting when the conversation opened', () => {
        sendNow('local-waiting', 1_000)
        renderThread()
        const list = document.querySelector('.happy-thread-messages')!
        expect(list.lastElementChild).not.toHaveAttribute('data-berry-local-send')
        expect(played).toHaveLength(0)
    })

    it('plays nothing when the page is asked to reduce motion', () => {
        reduceMotion = true
        const view = renderThread()
        act(() => { sendNow('local-new', 2_000) })
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        view.rerenderThread(0)
        expect(view.container.querySelector('.happy-thread-messages')!.lastElementChild).toHaveAttribute('data-berry-local-send', 'true')
        expect(played).toHaveLength(0)
    })
})
