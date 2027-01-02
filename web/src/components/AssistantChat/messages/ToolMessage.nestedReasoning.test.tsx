import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ApiClient } from '@/api/client'
import { HappyChatProvider, type HappyChatContextValue } from '@/components/AssistantChat/context'
import { I18nProvider } from '@/lib/i18n-context'
import { HappyNestedBlockList } from './ToolMessage'

function contextValue(): HappyChatContextValue {
    return {
        api: {} as ApiClient,
        sessionId: 'session-nested',
        metadata: null,
        terminalToolDisplayMode: 'compact',
        showSessionSummaryInChat: false,
        disabled: false,
        onRefresh: vi.fn(),
        hasMoreMessages: false,
        isSyncingTail: false,
        isLoadingMoreMessages: false,
        loadOlderMessagesPreservingScroll: async () => 'loaded',
    }
}

describe('HappyNestedBlockList', () => {
    it('renders a subagent reasoning child in the shared fold row instead of dropping it', async () => {
        render(
            <I18nProvider>
                <HappyChatProvider value={contextValue()}>
                    <HappyNestedBlockList
                        blocks={[
                            { kind: 'agent-reasoning', id: 'nested-thought', localId: null, createdAt: 1, invokedAt: 1, text: 'subagent private thought' },
                            { kind: 'agent-text', id: 'nested-text', localId: null, createdAt: 2, text: 'visible answer' },
                        ]}
                    />
                </HappyChatProvider>
            </I18nProvider>
        )

        const trigger = screen.getByTestId('nested-reasoning-trigger')
        expect(trigger.getAttribute('aria-expanded')).toBe('false')
        fireEvent.click(trigger)
        expect(trigger.getAttribute('aria-expanded')).toBe('true')
        expect(await screen.findByText('subagent private thought')).toBeTruthy()
        expect(screen.getByText('visible answer')).toBeTruthy()
    })

    it('skips an empty reasoning child without leaving an empty row', () => {
        render(
            <I18nProvider>
                <HappyChatProvider value={contextValue()}>
                    <HappyNestedBlockList
                        blocks={[
                            { kind: 'agent-reasoning', id: 'empty-thought', localId: null, createdAt: 1, text: '   ' },
                        ]}
                    />
                </HappyChatProvider>
            </I18nProvider>
        )
        expect(screen.queryByTestId('nested-reasoning-trigger')).toBeNull()
    })
})
