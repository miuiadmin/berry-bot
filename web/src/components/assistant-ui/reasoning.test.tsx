import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, fireEvent, act, cleanup, screen } from '@testing-library/react'
import React from 'react'

// ReasoningGroup consumes assistant-ui message state. Mock it so the message
// status and per-part status can be controlled per test.
const { mockMessage } = vi.hoisted(() => ({
    mockMessage: {
        status: null as { type: string } | null,
        content: [] as { type: string }[],
        parts: [] as { type: string; status: { type: string }; text?: string }[],
    },
}))

vi.mock('@assistant-ui/react', () => ({
    useMessage: () => mockMessage,
    useAuiState: (selector: (state: { message: typeof mockMessage }) => unknown) =>
        selector({ message: mockMessage }),
}))

vi.mock('@assistant-ui/react-markdown', () => ({
    MarkdownTextPrimitive: ({ smooth }: { smooth?: boolean }) => (
        <div data-testid="reasoning-markdown" data-smooth={String(smooth)}>
            reasoning text
        </div>
    )
}))

vi.mock('@/components/assistant-ui/markdown-text', () => ({
    MARKDOWN_CLASSNAME: '',
    MARKDOWN_COMPONENTS_BY_LANGUAGE: {},
    MARKDOWN_PLUGINS: [],
    MARKDOWN_REHYPE_PLUGINS: [],
    defaultComponents: {},
    denyOnlyTransform: vi.fn(),
    UriConfirmProvider: ({ children }: React.PropsWithChildren) => <>{children}</>
}))

vi.mock('@/components/AssistantChat/context', () => ({
    useOptionalHappyChatContext: () => ({ sessionId: 'reasoning-memory-session' }),
}))

import { Reasoning, ReasoningGroup } from './reasoning'

const STORAGE_KEY = 'berry-reasoning-collapsed'

function renderGroup() {
    return render(
        <ReasoningGroup>
            <div data-testid="reasoning-content">thinking text</div>
        </ReasoningGroup>
    )
}

function isCollapsed(container: HTMLElement): boolean {
    const region = container.querySelector('[data-testid="reasoning-collapse"]') as HTMLElement
    return region.getAttribute('data-open') !== 'true'
}

function setStreaming() {
    mockMessage.status = { type: 'running' }
    mockMessage.content = [{ type: 'reasoning' }]
    mockMessage.parts = [{ type: 'reasoning', status: { type: 'running' } }]
}

function setHydratedReasoning() {
    mockMessage.status = { type: 'running' }
    mockMessage.content = [{ type: 'reasoning' }]
    mockMessage.parts = [{ type: 'reasoning', status: { type: 'complete' } }]
}

function renderReasoning(text: string, statusType: 'complete' | 'running' = 'complete') {
    return render(<Reasoning type="reasoning" text={text} status={{ type: statusType }} />)
}

describe('ReasoningGroup', () => {
    beforeEach(() => {
        window.localStorage.clear()
        cleanup()
        mockMessage.status = null
        mockMessage.content = []
        mockMessage.parts = []
    })

    it('is collapsed by default', () => {
        const { container } = renderGroup()
        expect(isCollapsed(container)).toBe(true)
    })

    it('remembers a user-expanded reasoning block across remounts', () => {
        const first = renderGroup()
        fireEvent.click(first.container.querySelector('button')!)
        expect(isCollapsed(first.container)).toBe(false)
        first.unmount()

        const second = renderGroup()
        expect(isCollapsed(second.container)).toBe(false)
    })

    it('uses the shared work-row geometry for its collapsed trigger', () => {
        const { container } = renderGroup()
        expect(container.querySelector('[data-testid="reasoning-trigger"]')).toHaveClass('zcode-work-row')
    })

    it('expands into the conversation flow without an inner scroll region', () => {
        const { container } = renderGroup()
        fireEvent.click(container.querySelector('button')!)
        expect(isCollapsed(container)).toBe(false)
        const content = container.querySelector('.aui-reasoning-scroll') as HTMLDivElement
        expect(content).toBeTruthy()
        // Only an expanded tool may own a scrollbar; the thinking block grows
        // in the thread and scrolls with the page.
        expect(content.className).not.toContain('berry-inner-scroll')
        expect(content.className).not.toContain('overflow-y-auto')
        expect(content.className).not.toContain('max-h-')
        expect(content).not.toHaveAttribute('data-berry-nested-scroll')
    })

    it('stays collapsed while streaming by default, like ZCode', () => {
        const { container, rerender } = renderGroup()
        setStreaming()
        rerender(
            <ReasoningGroup>
                <div data-testid="reasoning-content">thinking text</div>
            </ReasoningGroup>
        )
        expect(isCollapsed(container)).toBe(true)
        expect(screen.getByText('Thinking')).toHaveClass('animated-gradient-text')
    })

    it('auto-expands while streaming when the expanded preference is set', () => {
        window.localStorage.setItem(STORAGE_KEY, 'false')
        const { container, rerender } = renderGroup()
        setStreaming()
        rerender(
            <ReasoningGroup>
                <div data-testid="reasoning-content">thinking text</div>
            </ReasoningGroup>
        )
        expect(isCollapsed(container)).toBe(false)
    })

    it('collapses an auto-expanded streaming block when the preference is enabled from another tab', () => {
        window.localStorage.setItem(STORAGE_KEY, 'false')
        const { container, rerender } = renderGroup()
        setStreaming()
        rerender(
            <ReasoningGroup>
                <div data-testid="reasoning-content">thinking text</div>
            </ReasoningGroup>
        )
        expect(isCollapsed(container)).toBe(false)

        act(() => {
            window.localStorage.setItem(STORAGE_KEY, 'true')
            window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))
        })

        expect(isCollapsed(container)).toBe(true)
    })

    it('does not mark reasoning as a nested scroll target for the thread gesture handlers', () => {
        const { container } = renderGroup()
        const content = container.querySelector('.aui-reasoning-scroll') as HTMLDivElement
        expect(content).not.toHaveAttribute('data-berry-nested-scroll')
        expect(content.className).not.toContain('overscroll-contain')
    })

    it('does not show a running indicator when only the message status is running', () => {
        setHydratedReasoning()
        const { container } = renderGroup()

        expect(container.querySelector('.animate-pulse')).toBeNull()
        expect(isCollapsed(container)).toBe(true)
    })

    it('uses the reasoning part status for the running shimmer', () => {
        setHydratedReasoning()
        const { container, rerender } = renderGroup()
        expect(container.querySelector('.animated-gradient-text')).toBeNull()

        setStreaming()
        rerender(
            <ReasoningGroup>
                <div data-testid="reasoning-content">thinking text</div>
            </ReasoningGroup>
        )
        expect(container.querySelector('.animated-gradient-text')).toBeInTheDocument()
        expect(isCollapsed(container)).toBe(true)
    })
    it('shows the latest reasoning line as a one-line streaming summary while collapsed', () => {
        setStreaming()
        mockMessage.parts = [{ type: 'reasoning', status: { type: 'running' }, text: 'first line\nlast thought' }]
        const { container } = renderGroup()
        const summary = container.querySelector('[data-testid="reasoning-streaming-summary"]')
        expect(summary).not.toBeNull()
        expect(summary).toHaveTextContent('last thought')
    })

    it('shows a live duration while open, then freezes it and auto-collapses untouched panels on completion', () => {
        vi.useFakeTimers()
        vi.setSystemTime(1_000_000)
        window.localStorage.setItem(STORAGE_KEY, 'false')
        setStreaming()
        const { container, rerender } = renderGroup()
        expect(isCollapsed(container)).toBe(false)
        act(() => {
            vi.advanceTimersByTime(2_000)
        })
        expect(screen.getByText('2 seconds')).toBeInTheDocument()

        mockMessage.parts = [{ type: 'reasoning', status: { type: 'complete' } }]
        rerender(
            <ReasoningGroup>
                <div data-testid="reasoning-content">thinking text</div>
            </ReasoningGroup>
        )
        expect(isCollapsed(container)).toBe(true)
        expect(screen.getByText('2 seconds')).toBeInTheDocument()
        vi.useRealTimers()
    })

})

describe('Reasoning', () => {
    it('keeps the typewriter for a newly mounted running reasoning part', () => {
        const view = renderReasoning('Already thought.', 'running')

        expect(screen.getByTestId('reasoning-markdown')).toHaveAttribute('data-smooth', 'true')

        view.rerender(<Reasoning type="reasoning" text="Already thought with more." status={{ type: 'running' }} />)

        expect(screen.getByTestId('reasoning-markdown')).toHaveAttribute('data-smooth', 'true')
    })

    it('does not enable smoothing when completed reasoning is briefly marked running', () => {
        const view = renderReasoning('Already thought.')

        view.rerender(<Reasoning type="reasoning" text="Already thought." status={{ type: 'running' }} />)
        view.rerender(<Reasoning type="reasoning" text="Already thought." status={{ type: 'running' }} />)

        expect(screen.getByTestId('reasoning-markdown')).toHaveAttribute('data-smooth', 'false')
    })

    it('smooths new reasoning when completed reasoning becomes running', () => {
        const view = renderReasoning('Already thought.')

        view.rerender(<Reasoning type="reasoning" text="Already thought with new output." status={{ type: 'running' }} />)

        expect(screen.getByTestId('reasoning-markdown')).toHaveAttribute('data-smooth', 'true')
    })

    it('does not reuse an earlier reasoning stream after the part completes', () => {
        const view = renderReasoning('Already thought.', 'running')

        view.rerender(<Reasoning type="reasoning" text="Already thought with new output." status={{ type: 'running' }} />)
        expect(screen.getByTestId('reasoning-markdown')).toHaveAttribute('data-smooth', 'true')

        view.rerender(<Reasoning type="reasoning" text="Already thought with new output." status={{ type: 'complete' }} />)
        view.rerender(<Reasoning type="reasoning" text="Already thought with new output." status={{ type: 'running' }} />)

        expect(screen.getByTestId('reasoning-markdown')).toHaveAttribute('data-smooth', 'false')
    })
})
