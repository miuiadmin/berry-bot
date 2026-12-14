import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { BotSummary } from '@berry/protocol'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { en } from '@/lib/locales'
import { ToastProvider, useToast, type Toast } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import { useBotHomeChatGuard, useBotOwningSession, useBots } from './useBots'

function bot(overrides: Partial<BotSummary> = {}): BotSummary {
    return {
        id: 'bot-1',
        name: 'Release manager',
        purpose: '',
        machineId: 'm1',
        homeDir: '~/.berry-bot/bots/release-manager',
        agent: 'claude',
        model: null,
        permissionMode: 'default',
        homeChatSessionId: 'home-1',
        state: 'active',
        lastError: null,
        createdAt: 1,
        updatedAt: 1,
        machineOnline: true,
        homeChatActive: false,
        counts: { needsYou: 0, working: 0, workers: 0 },
        ...overrides
    }
}

let toasts: Toast[] = []
function ToastProbe() {
    toasts = useToast().toasts
    return null
}

function setup(bots: BotSummary[], options: { listBots?: () => Promise<{ bots: BotSummary[] }>; deleteBot?: () => Promise<unknown> } = {}) {
    // A hub that answers the list as it stands: an archived bot is gone from it.
    let listed = [...bots]
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const api = {
        listBots: vi.fn(async () => (options.listBots ? options.listBots() : { bots: listed })),
        deleteBot: vi.fn(async (botId: string) => {
            if (options.deleteBot) return options.deleteBot()
            listed = listed.filter((entry) => entry.id !== botId)
            return { ok: true as const }
        })
    }
    const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}><ToastProvider><I18nProvider>
            <ToastProbe />
            {children}
        </I18nProvider></ToastProvider></QueryClientProvider>
    )
    toasts = []
    return { client, api, wrapper, toasts: () => toasts }
}

describe('useBotOwningSession', () => {
    it('names the live bot whose home chat the session is, once the hub has answered, and nobody else', async () => {
        const state = setup([bot(), bot({ id: 'bot-2', name: 'Broken', state: 'failed', homeChatSessionId: 'home-dead' })])
        const { result, rerender } = renderHook(({ sessionId }) => useBotOwningSession(state.api as unknown as ApiClient, sessionId), {
            wrapper: state.wrapper,
            initialProps: { sessionId: 'home-1' }
        })
        expect(result.current).toBeUndefined()
        await waitFor(() => expect(result.current?.id).toBe('bot-1'))

        rerender({ sessionId: 'some-other-session' })
        expect(result.current).toBeUndefined()
        // A failed bot no longer lives anywhere: what was its conversation is an ordinary session now.
        rerender({ sessionId: 'home-dead' })
        expect(result.current).toBeUndefined()
    })

    it('renders a row that is nobody’s home chat no more than once, whether the list lands or fails', async () => {
        let renders = 0
        const loaded = setup([bot()])
        const quiet = renderHook(() => { renders += 1; return useBotOwningSession(loaded.api as unknown as ApiClient, 'other') }, { wrapper: loaded.wrapper })
        // Only the bot's own row is rendered again when the list lands.
        const owner = renderHook(() => useBotOwningSession(loaded.api as unknown as ApiClient, 'home-1'), { wrapper: loaded.wrapper })
        await waitFor(() => expect(owner.result.current?.id).toBe('bot-1'))
        expect(loaded.api.listBots).toHaveBeenCalledOnce()
        expect(renders).toBe(1)
        expect(quiet.result.current).toBeUndefined()
        quiet.unmount()
        owner.unmount()

        renders = 0
        const failed = setup([], { listBots: async () => { throw new Error('db is locked') } })
        const { result } = renderHook(() => { renders += 1; return useBotOwningSession(failed.api as unknown as ApiClient, 'other') }, { wrapper: failed.wrapper })
        await waitFor(() => expect(failed.api.listBots).toHaveBeenCalledOnce())
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
        expect(result.current).toBeUndefined()
        expect(renders).toBe(1)
    })

    it('shares the one bots query with the rest of the app', async () => {
        const state = setup([bot()])
        const { result } = renderHook(() => ({
            all: useBots(state.api as unknown as ApiClient),
            first: useBotOwningSession(state.api as unknown as ApiClient, 'home-1'),
            second: useBotOwningSession(state.api as unknown as ApiClient, 'home-1')
        }), { wrapper: state.wrapper })
        await waitFor(() => expect(result.current.all.bots).toHaveLength(1))
        expect(state.api.listBots).toHaveBeenCalledOnce()
        expect(result.current.first).toBe(result.current.second)
        expect(result.current.first).toBe(result.current.all.bots[0])
    })
})

describe('useBotHomeChatGuard', () => {
    const archiveWarning = en['session.botHomeChat.archiveWarning'].replace('{bot}', 'Release manager')
    const deleteWarning = en['session.botHomeChat.deleteWarning'].replace('{bot}', 'Release manager')

    it('says nothing, and archives nothing, for a conversation that is nobody’s home chat', async () => {
        const state = setup([bot()])
        const { result } = renderHook(() => useBotHomeChatGuard(state.api as unknown as ApiClient, 'other'), { wrapper: state.wrapper })
        await waitFor(() => expect(state.api.listBots).toHaveBeenCalledOnce())
        await act(async () => { await Promise.resolve() })
        expect(result.current.bot).toBeUndefined()
        expect(result.current.archiveWarning).toBeNull()
        expect(result.current.deleteWarning).toBeNull()
        await act(async () => { await result.current.archiveBotAfterRemoval() })
        expect(state.api.deleteBot).not.toHaveBeenCalled()
    })

    it('names the bot in both confirmations and archives it once its conversation is gone', async () => {
        const state = setup([bot()])
        const { result } = renderHook(() => useBotHomeChatGuard(state.api as unknown as ApiClient, 'home-1'), { wrapper: state.wrapper })
        await waitFor(() => expect(result.current.bot?.id).toBe('bot-1'))
        expect(result.current.archiveWarning).toBe(archiveWarning)
        expect(result.current.deleteWarning).toBe(deleteWarning)
        expect(state.api.deleteBot).not.toHaveBeenCalled()

        await act(async () => { await result.current.archiveBotAfterRemoval() })
        expect(state.api.deleteBot).toHaveBeenCalledWith('bot-1')
        // Gone from the shared list at once, as from the sidebar.
        expect(state.client.getQueryData<{ bots: BotSummary[] }>(queryKeys.bots)?.bots).toEqual([])
        expect(state.toasts()).toEqual([])
    })

    it('shows the bot as being archived while the request is out', async () => {
        let finish!: () => void
        const state = setup([bot()], { deleteBot: () => new Promise<void>((resolve) => { finish = resolve }) })
        const { result } = renderHook(() => useBotHomeChatGuard(state.api as unknown as ApiClient, 'home-1'), { wrapper: state.wrapper })
        await waitFor(() => expect(result.current.bot?.id).toBe('bot-1'))
        expect(result.current.isArchivingBot).toBe(false)
        let running!: Promise<void>
        act(() => { running = result.current.archiveBotAfterRemoval() })
        await waitFor(() => expect(result.current.isArchivingBot).toBe(true))
        await act(async () => { finish(); await running })
        await waitFor(() => expect(result.current.isArchivingBot).toBe(false))
    })

    it('a refused bot archive is said in a toast and never fails the removal that already succeeded', async () => {
        const state = setup([bot()], { deleteBot: async () => { throw new Error('bot is busy') } })
        const { result } = renderHook(() => useBotHomeChatGuard(state.api as unknown as ApiClient, 'home-1'), { wrapper: state.wrapper })
        await waitFor(() => expect(result.current.bot?.id).toBe('bot-1'))

        await act(async () => { await expect(result.current.archiveBotAfterRemoval()).resolves.toBeUndefined() })
        expect(state.toasts().map((toast) => `${toast.title} ${toast.body}`)).toEqual([`${en['bots.ledger.archiveFailed']} Release manager`])
        // Still listed: the hub shows it as failed, and its row offers the archive.
        expect(state.client.getQueryData<{ bots: BotSummary[] }>(queryKeys.bots)?.bots.map((entry) => entry.id)).toEqual(['bot-1'])
    })
})
