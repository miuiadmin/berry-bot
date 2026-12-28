import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { toSessionSummary, type Session } from '@berry/protocol'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

afterEach(() => {
    cleanup()
    window.localStorage.clear()
})

function makeSessions(): Session[] {
    return ['A', 'B', 'C'].map((id, index): Session => ({
        id, namespace: 'default', seq: 1, createdAt: index + 1,
        lastUserMessageAt: (index + 1) * 1_000, updatedAt: 10_000,
        active: true, activeAt: 10_000, thinking: false, thinkingAt: 0,
        metadata: { path: `/proj${id}`, host: 'mac', name: `Pick ${id}`, machineId: 'm1' },
        metadataVersion: 1, agentState: null, agentStateVersion: 1,
        model: null, modelReasoningEffort: null, effort: null, serviceTier: null
    }))
}

function renderList(options: { selectedSessionId?: string | null; lastOpenedSessionId?: string | null } = {}) {
    return render(
        <QueryClientProvider client={new QueryClient()}>
            <ToastProvider>
                <I18nProvider>
                    <SessionList
                        sessions={makeSessions().map(s => toSessionSummary(s))}
                        onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()}
                        isLoading={false} renderHeader={false} api={null}
                        selectedSessionId={options.selectedSessionId}
                        lastOpenedSessionId={options.lastOpenedSessionId}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

const rowButton = (name: string) => screen.getByRole('button', { name: new RegExp(`Pick ${name}`) })
const rowCard = (name: string) => rowButton(name).closest('.session-list-row') as HTMLElement

it('keeps the pressed highlight on the last opened session after returning to the list', () => {
    renderList({ lastOpenedSessionId: 'B' })
    expect(rowButton('B')).toHaveAttribute('data-last-opened', 'true')
    expect(rowButton('A')).not.toHaveAttribute('data-last-opened')
    expect(rowButton('C')).not.toHaveAttribute('data-last-opened')
    // The open-row mark stays the page's own when a session is open.
    cleanup()
    renderList({ selectedSessionId: 'A', lastOpenedSessionId: 'A' })
    expect(rowButton('A')).toHaveAttribute('aria-current', 'page')
    expect(rowButton('A')).not.toHaveAttribute('data-last-opened')
})

it('highlights the row under the finger while pressed and clears it on release', () => {
    renderList({ lastOpenedSessionId: 'B' })
    expect(rowCard('C')).not.toHaveAttribute('data-pressed')
    expect(rowButton('C')).not.toHaveAttribute('data-pressed')
    fireEvent.pointerDown(rowButton('C'), { button: 0, pointerType: 'touch' })
    expect(rowButton('C')).toHaveAttribute('data-pressed', 'true')
    expect(rowButton('B')).toHaveAttribute('data-last-opened', 'true')
    fireEvent.pointerUp(rowButton('C'))
    expect(rowButton('C')).not.toHaveAttribute('data-pressed')
    expect(rowButton('B')).toHaveAttribute('data-last-opened', 'true')
})

it('moves the highlight to the next session the user opens', () => {
    const { rerender } = renderList({ lastOpenedSessionId: 'B' })
    expect(rowButton('B')).toHaveAttribute('data-last-opened', 'true')
    rerender(
        <QueryClientProvider client={new QueryClient()}>
            <ToastProvider>
                <I18nProvider>
                    <SessionList
                        sessions={makeSessions().map(s => toSessionSummary(s))}
                        onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()}
                        isLoading={false} renderHeader={false} api={null}
                        selectedSessionId={null}
                        lastOpenedSessionId="C"
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    expect(rowButton('C')).toHaveAttribute('data-last-opened', 'true')
    expect(rowButton('B')).not.toHaveAttribute('data-last-opened')
})