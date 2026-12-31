import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { ToolCallBlock } from '@/chat/types'
import { ToolCard } from '@/components/ToolCard/ToolCard'
import { I18nProvider } from '@/lib/i18n-context'

function renderDetailedBash(command: string, state: 'pending' | 'completed' = 'completed') {
    const completed = state === 'completed'
    const block: ToolCallBlock = {
        kind: 'tool-call',
        id: 'tool-1',
        localId: null,
        createdAt: 1_000,
        tool: {
            id: 'tool-1',
            name: 'Bash',
            state,
            input: { command },
            createdAt: 1_000,
            startedAt: completed ? 1_000 : null,
            completedAt: completed ? 1_500 : null,
            execStartedAt: null,
            execCompletedAt: null,
            description: null,
            result: completed ? 'ok' : undefined,
        },
        children: [],
    }

    render(
        <I18nProvider>
            <ToolCard
                api={{} as ApiClient}
                sessionId="session-1"
                metadata={null}
                terminalToolDisplayMode="detailed"
                disabled={false}
                onDone={() => {}}
                block={block}
            />
        </I18nProvider>
    )

    return screen.getByText('Input').parentElement?.parentElement
}

describe('ToolCard spacing', () => {
    it('exposes the correlated tool-call anchor for pending navigation', () => {
        renderDetailedBash('pwd')
        expect(document.querySelector('[data-berry-source-message-id="tool-call:tool-1"]')).not.toBeNull()
    })
    it('keeps the same body top offset regardless of tool state or headline', () => {
        for (const state of ['completed', 'pending'] as const) {
            for (const command of ['echo hello && pwd', 'pwd']) {
                const view = renderDetailedBash(command, state)
                expect(view).toHaveClass('mt-0')
                expect(view).not.toHaveClass('mt-1')
                expect(view).not.toHaveClass('mt-3')
                view!.remove()
            }
        }
    })

    it('keeps the inline body layout regardless of tool state', () => {
        const withSubtitle = renderDetailedBash('echo hello && pwd')
        expect(withSubtitle).toHaveClass('gap-4')
        expect(withSubtitle).not.toHaveClass('gap-3')
    })
})

describe('ToolCard inline detail', () => {
    it('opens the per-tool detail inline on the row instead of a modal card', () => {
        renderDetailedBash('pwd')
        const trigger = screen.getByRole('button', { expanded: false })
        fireEvent.click(trigger)
        expect(trigger).toHaveAttribute('aria-expanded', 'true')
        const detail = screen.getByTestId('tool-inline-detail')
        const scrollArea = detail.querySelector('[data-berry-nested-scroll="true"]') as HTMLElement
        expect(scrollArea).toHaveClass('berry-inner-scroll', 'overflow-y-auto')
        expect(within(detail).getAllByText('Input').length).toBeGreaterThan(0)
        expect(within(detail).getAllByText('Result').length).toBeGreaterThan(0)
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        fireEvent.click(trigger)
        expect(screen.queryByTestId('tool-inline-detail')).not.toBeInTheDocument()
    })
})

describe('ToolCard dsh command rendering', () => {
    // DSH emits tool_call updates with raw lowercase snake names; a `bash`
    // card must render the bash CodeBlock ("Command"), not the JSON input dump.
    it('renders the dsh bash invocation as a command block', () => {
        const block: ToolCallBlock = {
            kind: 'tool-call',
            id: 'tool-dsh-1',
            localId: null,
            createdAt: 1_000,
            tool: {
                id: 'tool-dsh-1',
                name: 'bash',
                state: 'completed',
                input: { command: 'git status --short' },
                createdAt: 1_000,
                startedAt: 1_000,
                completedAt: 1_500,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
                result: 'ok',
            },
            children: [],
        }

        render(
            <I18nProvider>
                <ToolCard
                    api={{} as ApiClient}
                    sessionId="session-1"
                    metadata={null}
                    terminalToolDisplayMode="detailed"
                    disabled={false}
                    onDone={() => {}}
                    block={block}
                />
            </I18nProvider>
        )

        expect(screen.getByText('Command')).toBeInTheDocument()
        // The command CodeBlock renders the bare command in a data-code-cell
        // (the header subtitle repeats it); the JSON fallback would instead
        // render the pretty-printed `{"command": ...}` object.
        const codeCell = screen
            .getAllByText('git status --short')
            .map((node) => node.closest('[data-code-cell]'))
            .find((cell) => cell !== null)
        expect(codeCell).not.toBeUndefined()
        expect(codeCell?.textContent).toBe('git status --short')
    })
})
