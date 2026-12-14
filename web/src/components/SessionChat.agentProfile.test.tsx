import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { Session } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionChat } from './SessionChat'

vi.mock('@tanstack/react-router', async importOriginal => ({
    ...(await importOriginal<Record<string, unknown>>()), useNavigate: () => async () => {}
}))
vi.mock('@/components/AssistantChat/HappyComposer', () => ({
    HappyComposer: (props: { onModelChange?: unknown; onModelReasoningEffortChange?: unknown }) => (
        <div data-testid="selectors" data-model={!!props.onModelChange} data-reasoning={!!props.onModelReasoningEffortChange} />
    )
}))
vi.mock('@/components/AssistantChat/HappyThread', () => ({ HappyThread: () => null }))

afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
})

it.each([
    { controlled: false, modelChange: false, reasoningEffort: true, model: false, reasoning: true },
    { controlled: false, modelChange: true, reasoningEffort: false, model: true, reasoning: false },
    { controlled: true, modelChange: true, reasoningEffort: true, model: false, reasoning: false }
])('intersects the profile with existing composer controls: %j', async test => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    const session = {
        id: 's', active: true, thinking: false, agentState: { controlledByUser: test.controlled },
        metadata: { flavor: 'codex', path: '/repo', host: 'machine' }, permissionMode: 'default'
    } as Session
    const getAgentProfile = vi.fn(async () => ({
        contract: 1, sessionId: 's', flavor: 'codex',
        capabilities: { modelChange: test.modelChange, reasoningEffort: test.reasoningEffort, effort: false, steer: true, combinedEffort: false }
    }))
    const api = {
        agentDirectoryGeneration: () => 1, getAgentProfile,
        getSessionCodexModels: async () => ({ success: true, models: [] }),
        fetchTranscriptionProviders: async () => [], listSessionTasks: async () => ({ tasks: [] })
    } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
        <QueryClientProvider client={client}>
            <I18nProvider><ToastProvider>
                <SessionChat api={api} session={session} messages={[]} messagesWarning={null} hasMoreMessages={false}
                    isSyncingTail={false} isCatchingUpFromCache={false} cachedTailFirstFrame={false} isLoadingMoreMessages={false}
                    isSending={false} viewMode="tail" messagesVersion={0} historyVersion={0} tailRevision={0}
                    onBack={() => {}} onRefresh={() => {}} onLoadMore={async () => 'terminal-stop' as never}
                    onCancelLoadMore={() => {}} onSend={async () => false} onViewModeChange={() => {}} onJumpToTail={() => {}} />
            </ToastProvider></I18nProvider>
        </QueryClientProvider>
    )
    await waitFor(() => {
        expect(getAgentProfile).toHaveBeenCalledOnce()
        expect(screen.getByTestId('selectors')).toHaveAttribute('data-model', String(test.model))
        expect(screen.getByTestId('selectors')).toHaveAttribute('data-reasoning', String(test.reasoning))
    })
})
