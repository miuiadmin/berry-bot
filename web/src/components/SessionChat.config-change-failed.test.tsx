import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { ApiError, ApiTimeoutError } from '@/api/client'
import type { Session } from '@/types/api'
import { en } from '@/lib/locales'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionChat } from './SessionChat'
import { ToastContainer } from './ToastContainer'

type ComposerProps = { onModelChange?: (model: unknown) => Promise<void> }

const state = vi.hoisted(() => ({ captured: null as ComposerProps | null }))

vi.mock('@tanstack/react-router', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useNavigate: () => async () => {}
}))

vi.mock('@/components/AssistantChat/HappyComposer', () => ({
    HappyComposer: (props: ComposerProps) => {
        state.captured = props
        return null
    }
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

const ok = (extra: Record<string, unknown> = {}) => ({ success: true, ...extra })

const api = {
    getSessionClaudeModels: vi.fn(async () => ok({ availableModels: ['model-a', 'model-b'] })),
    setModel: vi.fn(),
    setModelReasoningEffort: vi.fn(),
} as unknown as ApiClient

const session = {
    id: 'ses-change-failed',
    active: true,
    thinking: false,
    activeTurnStartedAt: null,
    metadata: { flavor: 'claude' },
    agentState: { controlledByUser: false, requests: {}, completedRequests: {} },
} as unknown as Session

function renderChat() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } })
    const onRefresh = vi.fn(async () => {})
    render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <ToastProvider>
                    <SessionChat
                        api={api}
                        session={session}
                        messages={[]}
                        messagesWarning={null}
                        hasMoreMessages={false}
                        isSyncingTail={false}
                        isCatchingUpFromCache={false}
                        cachedTailFirstFrame={false}
                        isLoadingMoreMessages={false}
                        isSending={false}
                        viewMode="tail"
                        messagesVersion={0}
                        historyVersion={0}
                        tailRevision={0}
                        onBack={() => {}}
                        onRefresh={onRefresh}
                        onLoadMore={async () => 'terminal-stop' as never}
                        onCancelLoadMore={() => {}}
                        onSend={async () => false}
                        onViewModeChange={() => {}}
                        onJumpToTail={() => {}}
                    />
                    <ToastContainer />
                </ToastProvider>
            </I18nProvider>
        </QueryClientProvider>
    )
    return { onRefresh }
}

afterEach(() => {
    cleanup()
    state.captured = null
    vi.mocked(api.setModel).mockReset()
})

describe('SessionChat when the hub did not confirm a change of model', () => {
    it('says so in a toast, in the page\'s words, asks for the session again, and offers to try again', async () => {
        vi.mocked(api.setModel).mockRejectedValueOnce(new ApiTimeoutError('POST', 30_000))
        const { onRefresh } = renderChat()
        await waitFor(() => expect(state.captured?.onModelChange).toBeTypeOf('function'))

        await act(async () => {
            await state.captured!.onModelChange!('model-b')
        })

        expect(await screen.findByText(en['session.configChange.unconfirmed'])).toBeInTheDocument()
        expect(screen.getByText(en['request.noAnswer']?.replace('{seconds}', '30') ?? '')).toBeInTheDocument()
        expect(screen.queryByText(/No answer from the hub/)).not.toBeInTheDocument()
        // A change whose answer was lost may have been made: the picker is to show the session as it stands.
        expect(onRefresh).toHaveBeenCalled()

        vi.mocked(api.setModel).mockResolvedValueOnce(undefined)
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        })
        await waitFor(() => expect(api.setModel).toHaveBeenCalledTimes(2))
        // Asked again for the same model.
        expect(vi.mocked(api.setModel).mock.calls[1]?.slice(0, 2)).toEqual(vi.mocked(api.setModel).mock.calls[0]?.slice(0, 2))
        expect(vi.mocked(api.setModel).mock.calls[1]?.[1]).toBe('model-b')
    })

    it('keeps the hub\'s own sentence when it refused the change', async () => {
        vi.mocked(api.setModel).mockRejectedValueOnce(new Error('Session is inactive'))
        renderChat()
        await waitFor(() => expect(state.captured?.onModelChange).toBeTypeOf('function'))

        await act(async () => {
            await state.captured!.onModelChange!('model-b')
        })

        expect(await screen.findByText(en['session.configChange.unconfirmed'])).toBeInTheDocument()
        expect(screen.getByText('Session is inactive')).toBeInTheDocument()
    })

    // The hub answers 409 `model_unavailable` with a reason code when the session's machine cannot use the model.
    const refused = (reasonCode: string) => new ApiError(
        `HTTP 409: ${JSON.stringify({ code: 'model_unavailable', reasonCode })}`,
        409,
        'model_unavailable',
        JSON.stringify({ error: 'Model glm-5.4 cannot be used on this machine', code: 'model_unavailable', reasonCode }),
    )

    it.each([
        ['session-started-before-catalog', 'modelCatalog.reason.startedBeforeCatalog'],
        ['http-401', 'modelCatalog.reason.badKey'],
        ['network', 'modelCatalog.reason.unreachable'],
        ['something-else', 'modelCatalog.reason.unavailable'],
    ])('says a model the machine cannot use in the page\'s words, for reason %s', async (reasonCode, key) => {
        vi.mocked(api.setModel).mockRejectedValueOnce(refused(reasonCode))
        renderChat()
        await waitFor(() => expect(state.captured?.onModelChange).toBeTypeOf('function'))

        await act(async () => {
            await state.captured!.onModelChange!('src_aaaaaaaa:glm-5.4')
        })

        expect(await screen.findByText(en['session.configChange.unconfirmed'])).toBeInTheDocument()
        expect(screen.getByText((en as Record<string, string>)[key])).toBeInTheDocument()
        // The hub's English sentence is for the console.
        expect(screen.queryByText('Model glm-5.4 cannot be used on this machine')).not.toBeInTheDocument()
    })
})
