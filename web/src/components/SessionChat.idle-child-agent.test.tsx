import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { SessionChat } from './SessionChat'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import type { DecryptedMessage, Session } from '@/types/api'

vi.mock('@tanstack/react-router', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useNavigate: () => async () => {}
}))

class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
    ;(globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub
}
if (typeof Element.prototype.scrollTo !== 'function') {
    Element.prototype.scrollTo = function scrollTo() {}
}

describe('SessionChat idle session with stale child-agent block', () => {
    afterEach(() => {
        cleanup()
    })

    it('does not show Thinking or enable Abort when session.thinking is false even if a cached subagent card is still running', () => {
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        const api = {
            getSession: vi.fn(),
            getSessionDrafts: vi.fn(async () => ({ drafts: [] })),
            fetchTranscriptionProviders: vi.fn(async () => ({ providers: [] })),
            listSessionTasks: vi.fn(async () => ({ tasks: [] })),
            getMachines: vi.fn(async () => ({ machines: [] })),
            getBots: vi.fn(async () => ({ bots: [] })),
            listModels: vi.fn(async () => ({ models: [] })),
            getHubSettings: vi.fn(async () => ({})),
            setEffort: vi.fn(async () => ({})),
        } as unknown as ApiClient

        const session = {
            id: 'ses-idle-subagent',
            active: true,
            thinking: false,
            activeTurnStartedAt: null,
            metadata: {
                flavor: 'claude',
                path: '/repo',
                host: 'machine',
                claudeSessionId: 'agent-1',
                lifecycleState: 'idle'
            },
            permissionMode: 'default',
        } as unknown as Session

        const messages: DecryptedMessage[] = [
            {
                id: 'u1',
                seq: 1,
                localId: 'u1-local',
                createdAt: 1_000,
                invokedAt: 1_000,
                content: { role: 'user', content: { type: 'text', text: 'do work' } }
            },
            {
                id: 'subagent:stale-worker',
                seq: null,
                localId: null,
                createdAt: 1_100,
                invokedAt: null,
                content: {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: {
                            type: 'agent-run-start',
                            agentId: 'stale-worker',
                            status: 'running',
                            statusText: 'Running research'
                        }
                    }
                }
            },
            {
                id: 'a1',
                seq: 2,
                localId: null,
                createdAt: 2_000,
                invokedAt: null,
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                role: 'assistant',
                                content: [{ type: 'text', text: 'Final answer delivered.' }]
                            }
                        }
                    }
                }
            }
        ]

        render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <ToastProvider>
                        <SessionChat
                            api={api}
                            session={session}
                            messages={messages}
                            messagesWarning={null}
                            hasMoreMessages={false}
                            isSyncingTail={false}
                            isCatchingUpFromCache={false}
                            cachedTailFirstFrame={false}
                            isLoadingMoreMessages={false}
                            isSending={false}
                            viewMode="tail"
                            messagesVersion={1}
                            historyVersion={0}
                            tailRevision={0}
                            onBack={() => {}}
                            onRefresh={() => {}}
                            onLoadMore={async () => 'terminal-stop' as never}
                            onCancelLoadMore={() => {}}
                            onSend={async () => false}
                            onViewModeChange={() => {}}
                            onJumpToTail={() => {}}
                        />
                    </ToastProvider>
                </I18nProvider>
            </QueryClientProvider>
        )

        expect(screen.getByText('Final answer delivered.')).toBeTruthy()
        expect(screen.queryByTestId('thinking-indicator')).toBeNull()
        // The five-slot bottom row shows Send (never an enabled Stop) while idle.
        expect(screen.queryByRole('button', { name: /abort|中止/i })).toBeNull()
    })
})
