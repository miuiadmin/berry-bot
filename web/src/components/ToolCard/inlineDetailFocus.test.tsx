import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { ToolCallBlock } from '@/chat/types'
import { ToolCard } from '@/components/ToolCard/ToolCard'
import { I18nProvider } from '@/lib/i18n-context'

const block: ToolCallBlock = {
    kind: 'tool-call', id: 'bash-1', localId: null, createdAt: 1_000,
    tool: {
        id: 'bash-1', name: 'Bash', state: 'completed', input: { command: 'echo preview' },
        createdAt: 1_000, startedAt: 1_000, completedAt: 1_100, execStartedAt: null, execCompletedAt: null, description: null,
    }, children: [],
}

describe('ToolCard inline detail', () => {
    it('expands and collapses from both the header trigger and an inline preview invoker', async () => {
        const { container } = render(
            <I18nProvider><ToolCard api={{ request: vi.fn() } as unknown as ApiClient} sessionId="session-1" metadata={null} terminalToolDisplayMode="detailed" disabled={false} onDone={() => {}} block={block} /></I18nProvider>
        )

        const headerTrigger = container.querySelector('button')!
        headerTrigger.focus()
        fireEvent.click(headerTrigger)
        expect(screen.getByTestId('tool-inline-detail')).toBeInTheDocument()
        fireEvent.click(headerTrigger)
        expect(screen.queryByTestId('tool-inline-detail')).not.toBeInTheDocument()
        await waitFor(() => expect(headerTrigger).toHaveFocus())

        const inlinePreview = container.querySelector('[role="button"]') as HTMLElement
        fireEvent.click(inlinePreview)
        expect(screen.getByTestId('tool-inline-detail')).toBeInTheDocument()
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('remembers an opened tool detail across remounts in the same session', () => {
        const renderCard = (sessionId: string) => render(
            <I18nProvider><ToolCard api={{ request: vi.fn() } as unknown as ApiClient} sessionId={sessionId} metadata={null} terminalToolDisplayMode="detailed" disabled={false} onDone={() => {}} block={block} /></I18nProvider>
        )
        const first = renderCard('session-memory')
        fireEvent.click(first.container.querySelector('button')!)
        expect(screen.getByTestId('tool-inline-detail')).toBeInTheDocument()
        first.unmount()

        renderCard('session-memory')
        expect(screen.getByTestId('tool-inline-detail')).toBeInTheDocument()
    })
})
