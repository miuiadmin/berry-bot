import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

afterEach(() => cleanup())

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: 0,
        metadata: null,
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        activeTaskCount: 0,
        nextTaskRunAt: null,
        model: null,
        effort: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        contentRevision: overrides.updatedAt ?? 0,
        ...overrides
    }
}

function renderSessionList(sessions: SessionSummary[], api: ApiClient | null) {
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    })
    const tree: ReactNode = (
        <QueryClientProvider client={client}>
            <ToastProvider>
                <I18nProvider>
                    <SessionList
                        sessions={sessions}
                        selectedSessionId={null}
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        renderHeader
                        api={api}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    return render(tree)
}

const scope = (ns: string) => ({ getReadStateScope: () => ns } as ApiClient)

const pinned = makeSession({
    id: 'pinned-1',
    globalPinned: true,
    metadata: { path: '/work/pinned', name: 'Pinned row' }
})

const running = makeSession({
    id: 'running-1',
    active: true,
    thinking: true,
    metadata: { path: '/work/running', name: 'Running row' }
})

describe('SessionList section folds', () => {
    beforeEach(() => {
        localStorage.clear()
        // Any pin bucket shows: the running row below is in progress. (`restored-v1` stops the one-time reset of a
        // mode that was set before this device first ran the restored default.)
        localStorage.setItem('berry-pin-in-progress-sessions', 'all')
        localStorage.setItem('berry-pin-in-progress-restored-v1', '1')
    })

    it('keeps the pinned section folded across a reload, per account', () => {
        const first = renderSessionList([pinned], scope('account-a'))
        expect(screen.getByTitle('Pinned sessions')).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('button', { name: /Pinned row/ })).toBeInTheDocument()

        fireEvent.click(screen.getByTitle('Pinned sessions'))
        expect(screen.getByTitle('Pinned sessions')).toHaveAttribute('aria-expanded', 'false')
        // Saved the moment it was folded, under the account's own key.
        expect(localStorage.getItem('berry.closed-sections.v1:account-a')).toBe(JSON.stringify(['pinned']))
        first.unmount()

        const second = renderSessionList([pinned], scope('account-a'))
        expect(screen.getByTitle('Pinned sessions')).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByRole('button', { name: /Pinned row/ })).toBeNull()
        second.unmount()

        // Another account on the same browser folded nothing.
        renderSessionList([pinned], scope('account-b'))
        expect(screen.getByTitle('Pinned sessions')).toHaveAttribute('aria-expanded', 'true')
    })

    it('keeps the running section folded across a reload', () => {
        const first = renderSessionList([running], scope('account-a'))
        expect(screen.getByTitle('In progress')).toHaveAttribute('aria-expanded', 'true')

        fireEvent.click(screen.getByTitle('In progress'))
        expect(screen.getByTitle('In progress')).toHaveAttribute('aria-expanded', 'false')
        expect(localStorage.getItem('berry.closed-sections.v1:account-a')).toBe(JSON.stringify(['running']))
        first.unmount()

        renderSessionList([running], scope('account-a'))
        expect(screen.getByTitle('In progress')).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByRole('button', { name: /Running row/ })).toBeNull()
    })

    it('folds the two sections apart: opening one leaves the other as it was', () => {
        renderSessionList([pinned, running], scope('account-a'))
        fireEvent.click(screen.getByTitle('Pinned sessions'))
        expect(screen.getByTitle('In progress')).toHaveAttribute('aria-expanded', 'true')
        expect(JSON.parse(localStorage.getItem('berry.closed-sections.v1:account-a')!)).toEqual(['pinned'])
        fireEvent.click(screen.getByTitle('In progress'))
        expect(JSON.parse(localStorage.getItem('berry.closed-sections.v1:account-a')!).sort()).toEqual(['pinned', 'running'])
        fireEvent.click(screen.getByTitle('Pinned sessions'))
        expect(JSON.parse(localStorage.getItem('berry.closed-sections.v1:account-a')!).sort()).toEqual(['running'])
    })

    it('leaves the remembered fold alone when a search is holding the sections open', () => {
        renderSessionList([pinned], scope('account-a'))
        fireEvent.click(screen.getByTitle('Pinned sessions'))
        expect(JSON.parse(localStorage.getItem('berry.closed-sections.v1:account-a')!)).toEqual(['pinned'])
        cleanup()
        // A text filter forces every section open; a click there must not silently unfold the remembered choice.
        renderSessionList([pinned], scope('account-a'))
        fireEvent.click(screen.getByRole('button', { name: /Search sessions/ }))
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Pinned' } })
        expect(screen.getByTitle('Pinned sessions')).toHaveAttribute('aria-expanded', 'true')
        fireEvent.click(screen.getByTitle('Pinned sessions'))
        expect(JSON.parse(localStorage.getItem('berry.closed-sections.v1:account-a')!)).toEqual(['pinned'])
    })

    it('does not remember a fold it never made: a scope-less client keeps working in memory', () => {
        const api = { getReadStateScope: () => null } as unknown as ApiClient
        renderSessionList([pinned], api)
        fireEvent.click(screen.getByTitle('Pinned sessions'))
        expect(screen.getByTitle('Pinned sessions')).toHaveAttribute('aria-expanded', 'false')
        expect(localStorage.getItem('berry.closed-sections.v1:null')).toBeNull()
    })

    it('folds the Bots group like other sections and persists it across remounts', async () => {
        const botApi = {
            getReadStateScope: () => 'account-a',
            listBots: vi.fn(async () => ({
                bots: [{
                    id: 'bot-1',
                    name: 'Release manager',
                    purpose: 'Ship releases',
                    machineId: 'm1',
                    machineOnline: true,
                    homeDir: '/tmp/bot',
                    agent: 'claude',
                    state: 'running',
                    homeChatSessionId: 'home-1',
                    lastError: null,
                    createdAt: 1,
                    updatedAt: 1,
                    counts: { needsYou: 0, working: 0, workers: 0 },
                }],
            })),
        } as unknown as ApiClient

        const first = renderSessionList([pinned], botApi)
        const header = await screen.findByTestId('section-header-bots')
        expect(header).toHaveAttribute('aria-expanded', 'true')
        expect(header).toHaveTextContent('Bots(1)')

        fireEvent.click(header)
        expect(header).toHaveAttribute('aria-expanded', 'false')
        expect(localStorage.getItem('berry.closed-sections.v1:account-a')).toBe(JSON.stringify(['bots']))
        first.unmount()

        renderSessionList([pinned], botApi)
        const restored = await screen.findByTestId('section-header-bots')
        expect(restored).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByTestId('bot-row-bot-1')).toBeNull()
    })
})
