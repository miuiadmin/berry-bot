import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { Session } from '@/types/api'
import { en } from '@/lib/locales'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { AppContextProvider } from '@/lib/app-context'
import type { ModelOption } from './AssistantChat/modelOptions'
import { MODEL_PICKER_SHOW_MORE_VALUE } from './AssistantChat/modelOptions'
import { SessionChat } from './SessionChat'

type ComposerProps = {
    availableModelOptions?: ModelOption[]
    onShowMoreModels?: () => void
}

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

// The machine's Claude model list, as the hub answers it from the shared catalog.
const claudeModels = vi.hoisted(() => ({ rows: [] as unknown[] }))
vi.mock('@/hooks/queries/useClaudeModels', () => ({
    useClaudeModels: () => ({ availableModels: claudeModels.rows, catalogRevision: 7 }),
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

const api = {
    getSessionDshModels: vi.fn(async () => ({ success: true, availableModels: [] })),
} as unknown as ApiClient

const tokenOf = (namespace: 'default' | 'tenant') => `x.${btoa(JSON.stringify({ ns: namespace }))}.x`

function renderChat(token: string, model = 'src_home001:glm-5.4', metadata: Record<string, unknown> = {}) {
    const session = {
        id: 'ses-model-catalog',
        active: true,
        thinking: false,
        activeTurnStartedAt: null,
        machineId: 'home-mac',
        model,
        metadata: { flavor: 'claude', modelSourceId: 'src_home001', ...metadata },
        agentState: { controlledByUser: false, requests: {}, completedRequests: {} },
    } as unknown as Session
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } })
    render(
        <QueryClientProvider client={queryClient}>
            <AppContextProvider value={{ api, token, baseUrl: '' }}>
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
                            onRefresh={async () => {}}
                            onLoadMore={async () => 'terminal-stop' as never}
                            onCancelLoadMore={() => {}}
                            onSend={async () => false}
                            onViewModeChange={() => {}}
                            onJumpToTail={() => {}}
                        />
                    </ToastProvider>
                </I18nProvider>
            </AppContextProvider>
        </QueryClientProvider>,
    )
}

afterEach(() => {
    cleanup()
    state.captured = null
})

describe('SessionChat model picker fed by the hub model catalog', () => {
    beforeEach(() => {
        claudeModels.rows = [
            { value: 'default', displayName: 'Default', sourceId: 'src_home001', sourceName: 'Home', available: true },
            { value: 'src_home001:glm-5.4', displayName: 'glm-5.4', sourceId: 'src_home001', sourceName: 'Home', available: true },
            { value: 'src_work001:qwen4-max', displayName: 'qwen4-max', sourceId: 'src_work001', sourceName: 'Company', available: true },
            { value: 'src_work001:qwen4-ultra', displayName: 'qwen4-ultra', sourceId: 'src_work001', sourceName: 'Company', available: false, unavailableReason: 'http-401' },
        ]
    })

    it('hands the composer the rows by gateway, the unreachable one greyed with its reason, and the show-more row last', async () => {
        renderChat(tokenOf('default'))
        await waitFor(() => expect(state.captured?.availableModelOptions).toBeDefined())

        const options = state.captured!.availableModelOptions!
        expect(options.map((option) => [option.value, option.group])).toEqual([
            [null, undefined],
            ['src_home001:glm-5.4', 'Home'],
            ['src_work001:qwen4-max', 'Company'],
            ['src_work001:qwen4-ultra', 'Company'],
            [MODEL_PICKER_SHOW_MORE_VALUE, undefined],
        ])
        expect(options[3]).toMatchObject({ disabled: true, disabledReason: en['modelCatalog.reason.badKey'] })
        expect(options[4]).toMatchObject({ label: en['composer.modelPicker.showMore'], isMoreRow: true })
        // The session stands on its model's row, found by the value the session names.
        expect(options.filter((option) => option.isCurrent).map((option) => option.value)).toEqual(['src_home001:glm-5.4'])
        expect(typeof state.captured?.onShowMoreModels).toBe('function')
    })

    it('finds the current row by gateway and model when the session names the model alone', async () => {
        // A session from before the list: its model has no gateway prefix, the source sits in its metadata.
        renderChat(tokenOf('default'), 'glm-5.4')
        await waitFor(() => expect(state.captured?.availableModelOptions).toBeDefined())
        expect(state.captured!.availableModelOptions!.find((option) => option.isCurrent)?.value).toBe('src_home001:glm-5.4')
    })

    it('gives the show-more row, and the way into the catalog, to the hub owner only', async () => {
        renderChat(tokenOf('tenant'))
        await waitFor(() => expect(state.captured?.availableModelOptions).toBeDefined())

        const options = state.captured!.availableModelOptions!
        expect(options.some((option) => option.isMoreRow)).toBe(false)
        expect(state.captured?.onShowMoreModels).toBeUndefined()
        // The rows themselves are the same list.
        expect(options.map((option) => option.value)).toEqual([null, 'src_home001:glm-5.4', 'src_work001:qwen4-max', 'src_work001:qwen4-ultra'])
    })

    it('says under the header when the session runs on another model than planned, with the reason, until it is dismissed', async () => {
        // The machine holding the planned model's gateway was away when the session was reopened: the hub started it on another model and recorded it.
        renderChat(tokenOf('default'), 'glm-5.4', {
            // A catalog value as the picker hands it back: the source id (`src_` and eight characters), a colon, the model.
            modelFallback: { from: 'src_work0001:qwen4-max', fromSourceId: 'src_work0001', to: 'glm-5.4', toSourceId: 'src_home0001', at: 1000, reasonCode: 'machine-offline' },
        })

        const notice = await screen.findByTestId('model-fallback-notice')
        expect(notice).toHaveTextContent(en['modelCatalog.fallback.title'])
        expect(notice).toHaveTextContent('glm-5.4')
        expect(notice).toHaveTextContent('qwen4-max')
        expect(notice).toHaveTextContent(en['modelCatalog.reason.machineOffline'])
        // The planned model's catalog value is shown as its model, not as the source id and the colon.
        expect(notice).not.toHaveTextContent('src_work001:')

        fireEvent.click(within(notice).getByRole('button', { name: en['session.modelError.banner.dismiss'] }))
        await waitFor(() => expect(screen.queryByTestId('model-fallback-notice')).toBeNull())
    })

    it('names the gateway of each model in the fallback notice when the picker\'s rows know it, and the model alone otherwise', async () => {
        // The machine's model rows, which the picker is drawn from, say which gateway each model is on.
        renderChat(tokenOf('default'), 'glm-5.4', {
            modelFallback: { from: 'qwen4-max', fromSourceId: 'src_work001', to: 'glm-5.4', toSourceId: 'src_home001', at: 1000, reasonCode: 'machine-offline' },
        })
        const notice = await screen.findByTestId('model-fallback-notice')
        expect(notice).toHaveTextContent('This is running on glm-5.4 on Home; planned was qwen4-max on Company (That machine is offline).')
        cleanup()

        // A gateway whose rows are not in the picker (nothing of it is ticked): the model alone, as before.
        renderChat(tokenOf('default'), 'glm-5.4', {
            modelFallback: { from: 'qwen4-max', fromSourceId: 'src_else001', to: 'glm-5.4', toSourceId: null, at: 1000, reasonCode: 'machine-offline' },
        })
        expect(await screen.findByTestId('model-fallback-notice')).toHaveTextContent('This is running on glm-5.4; planned was qwen4-max (That machine is offline).')
    })

    it('shows dsh models in the fallback notice as their model ids, not as the stored pair', async () => {
        renderChat(tokenOf('default'), '["berry-0a1b2c3d","made-up-model"]', {
            flavor: 'dsh',
            modelFallback: { from: '["berry-0a1b2c3d","made-up-model"]', fromSourceId: 'src_work001', to: '', toSourceId: null, at: 1000, reasonCode: 'machine-offline' },
        })

        const notice = await screen.findByTestId('model-fallback-notice')
        expect(notice).toHaveTextContent('made-up-model')
        expect(notice).not.toHaveTextContent('berry-0a1b2c3d')
    })

    it('says nothing when the session is on the model it was planned on', async () => {
        renderChat(tokenOf('default'))

        await waitFor(() => expect(state.captured?.onShowMoreModels).toBeTypeOf('function'))
        expect(screen.queryByTestId('model-fallback-notice')).toBeNull()
    })

    it('says when the list changed under the session and its process could not be given the change, and that a reopen picks it up', async () => {
        // Its gateway moved after the session started; the new setup could not be handed to the session's process.
        renderChat(tokenOf('default'), 'glm-5.4', { modelPlanStale: { reasonCode: 'gateway-changed', at: 1000 } })

        const notice = await screen.findByTestId('model-plan-stale-notice')
        expect(notice).toHaveTextContent(en['modelCatalog.planStale.title'])
        expect(notice).toHaveTextContent(en['modelCatalog.planStale.reason.gateway-changed'])
        expect(notice).toHaveTextContent('Reopen it once')
        expect(screen.queryByTestId('model-fallback-notice')).toBeNull()

        fireEvent.click(within(notice).getByRole('button', { name: en['session.modelError.banner.dismiss'] }))
        await waitFor(() => expect(screen.queryByTestId('model-plan-stale-notice')).toBeNull())
    })

    it('says the other reason a plan went stale in the page\'s words, and one it has no words for as the code', async () => {
        renderChat(tokenOf('default'), 'glm-5.4', { modelPlanStale: { reasonCode: 'push-failed', at: 1000 } })
        const refused = await screen.findByTestId('model-plan-stale-notice')
        expect(refused).toHaveTextContent(en['modelCatalog.planStale.reason.push-failed'])
        expect(refused).not.toHaveTextContent('push-failed')
        cleanup()

        renderChat(tokenOf('default'), 'glm-5.4', { modelPlanStale: { reasonCode: 'something-new', at: 1000 } })
        expect(await screen.findByTestId('model-plan-stale-notice')).toHaveTextContent('something-new')
    })

    it('says a stale plan and a fallback each on its own, and closes them separately', async () => {
        renderChat(tokenOf('default'), 'glm-5.4', {
            modelFallback: { from: 'src_work0001:qwen4-max', fromSourceId: 'src_work0001', to: 'glm-5.4', toSourceId: 'src_home0001', at: 1000, reasonCode: 'machine-offline' },
            modelPlanStale: { reasonCode: 'gateway-changed', at: 2000 },
        })

        const fallback = await screen.findByTestId('model-fallback-notice')
        const stale = screen.getByTestId('model-plan-stale-notice')
        expect(fallback).toHaveTextContent(en['modelCatalog.fallback.title'])
        expect(stale).toHaveTextContent(en['modelCatalog.planStale.title'])

        fireEvent.click(within(fallback).getByRole('button', { name: en['session.modelError.banner.dismiss'] }))
        await waitFor(() => expect(screen.queryByTestId('model-fallback-notice')).toBeNull())
        expect(screen.getByTestId('model-plan-stale-notice')).toBeInTheDocument()

        fireEvent.click(within(stale).getByRole('button', { name: en['session.modelError.banner.dismiss'] }))
        await waitFor(() => expect(screen.queryByTestId('model-plan-stale-notice')).toBeNull())
    })

    it('ignores a stale-plan record that is not whole', async () => {
        renderChat(tokenOf('default'), 'glm-5.4', { modelPlanStale: { reasonCode: 'gateway-changed' } })

        await waitFor(() => expect(state.captured?.onShowMoreModels).toBeTypeOf('function'))
        expect(screen.queryByTestId('model-plan-stale-notice')).toBeNull()
    })

    it('opens the catalog dialog from the picker\'s show-more row', async () => {
        renderChat(tokenOf('default'))
        await waitFor(() => expect(state.captured?.onShowMoreModels).toBeTypeOf('function'))

        await act(async () => {
            state.captured!.onShowMoreModels!()
        })

        expect(await screen.findByRole('dialog', { name: en['modelCatalog.dialogTitle'] })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: en['button.close'] }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })
})
