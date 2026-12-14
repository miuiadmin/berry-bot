import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { AttachedJob, AttachedJobPrimaryState } from '@berry/protocol'
import { isAttachedJobStale } from '@/lib/attachedJob'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { HubClock } from '@/lib/hubClock'
import { AppContextProvider } from '@/lib/app-context'
import { ToastProvider } from '@/lib/toast-context'
import { en } from '@/lib/locales'
import { SessionList } from './SessionList'

afterEach(() => { cleanup(); localStorage.clear() })

const SESSION_ID = 'session-1'
const SESSION_NAME = 'Job session'

/**
 * A meter whose supervisor is still reporting: heartbeat inside `ATTACHED_JOB_STALE_MS`.
 * The copy (and the hub) only treat *this* as a job that will keep the session from being
 * deleted; a `running` row with an old heartbeat is a zombie the delete cascades over.
 */
function runningJob(key: string): AttachedJob {
    return { key, label: `Job ${key}`, status: 'running', heartbeatAt: Date.now(), startedAt: Date.now() - 60_000, updatedAt: 1 }
}

/** The same row after its supervisor stopped reporting (2026-12-11 audit, A: it blocks nothing). */
function zombieJob(key: string): AttachedJob {
    return { ...runningJob(key), heartbeatAt: Date.now() - 16 * 60 * 1000 }
}

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: false, thinking: false, activeAt: 0, updatedAt: 1, metadata: { path: '/work/app', name: SESSION_NAME },
        metadataVersion: 0, agentStateVersion: 0, todosUpdatedAt: 0, todoProgress: null,
        pendingRequestsCount: 0, pendingRequestKinds: [], pendingRequests: [], backgroundTaskCount: 0,
        futureScheduledMessageCount: 0, nextScheduledAt: null, activeTaskCount: 0, nextTaskRunAt: null, model: null, effort: null,
        attachedJob: null, attachedJobUpdatedAt: 0,
        ...overrides
    }
}

/** The hub's own word for a job projection — the delete confirm acts on this and nothing else. */
function primaryStateOf(jobs: AttachedJob[]): AttachedJobPrimaryState {
    const running = jobs.find((job) => job.status === 'running')
    if (!running) return 'none'
    return isAttachedJobStale(running) ? 'stale' : 'live'
}

function setup(
    sessions: SessionSummary[],
    options: { jobs?: AttachedJob[]; deleteSession?: () => Promise<void>; clock?: false } = {}
) {
    const calls: string[] = []
    const jobs = options.jobs ?? []
    const listSessionJobs = vi.fn(async () => {
        calls.push('list')
        return { jobs, primary: jobs.find((job) => job.status === 'running') ?? null, primaryState: primaryStateOf(jobs) }
    })
    const deleteSessionJob = vi.fn(async (_id: string, key: string) => { calls.push(`clear:${key}`); return { ok: true as const } })
    const deleteSession = vi.fn(async () => { calls.push('delete'); await (options.deleteSession ?? (async () => {}))() })
    const api = { listSessionJobs, deleteSessionJob, deleteSession, getMachines: vi.fn(async () => ({ machines: [] })) } as unknown as ApiClient

    // The row's verdict is a *claim*, and a claim needs the hub's clock (v29.271 on iOS/Android; this client
    // joins them here). Without one the sheet stops promising a job is still reporting, which is the correct
    // answer — see the `a row without the hub's clock names no job` case below.
    const withClock = options.clock !== false
    const hubClock = new HubClock()
    if (withClock) hubClock.observe(Date.now())
    const appApi = { ...api, hubClock } as unknown as ApiClient
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })}>
            <AppContextProvider value={{ api: appApi, token: 'token', baseUrl: 'https://hub.example' }}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList sessions={sessions} selectedSessionId={SESSION_ID} onSelect={vi.fn()} onNewSession={vi.fn()}
                            onRefresh={vi.fn()} isLoading={false} renderHeader={false} api={api} />
                    </I18nProvider>
                </ToastProvider>
            </AppContextProvider>
        </QueryClientProvider>
    )
    return { calls, listSessionJobs, deleteSessionJob, deleteSession }
}

function openDeleteDialog() {
    const row = screen.getByRole('button', { name: new RegExp(SESSION_NAME) })
    fireEvent.mouseDown(row, { button: 2, clientX: 10, clientY: 10 })
    fireEvent.mouseUp(row, { button: 2, clientX: 10, clientY: 10 })
    fireEvent.contextMenu(row, { clientX: 10, clientY: 10 })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    return screen.getByRole('dialog')
}

const plainDescription = en['dialog.delete.description'].replace('{name}', SESSION_NAME)

describe('SessionList row delete with a running attached job', () => {
    it('names the live job in the copy, then deletes the session without touching the job', async () => {
        // 2026-12-11 audit (A): the delete used to clear the meter first, through an endpoint with no
        // liveness guard — so a live background job lost its meter and its supervisor went on PATCHing a
        // session that no longer existed. The hub asks about the live job itself (409 + the job),
        // so the row's copy warns and the delete asks once.
        const state = setup([makeSession({ id: SESSION_ID, attachedJob: runningJob('import'), attachedJobUpdatedAt: 1 })],
            { jobs: [runningJob('import')] })
        const dialog = openDeleteDialog()

        expect(within(dialog).getByText(`${plainDescription} ${en['dialog.delete.attachedJob']}`)).toBeInTheDocument()
        // The confirm asks the hub before it offers anything (2026-12-12 audit, B): `live` is work in
        // progress, so there is no erase to offer and the hub's 409 names the meter instead.
        await waitFor(() => expect(state.listSessionJobs).toHaveBeenCalledWith(SESSION_ID, { signal: expect.anything() }))
        expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.deleteSession).toHaveBeenCalledOnce())
        expect(state.deleteSession).toHaveBeenCalledWith(SESSION_ID)
        expect(state.deleteSessionJob).not.toHaveBeenCalled()
        expect(state.calls).toEqual(['list', 'delete'])
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    })

    it('offers the leftover the hub named when the row\'s job stopped reporting', async () => {
        // A zombie row no longer makes the hub refuse the delete (v29.248), so the copy must not promise a
        // refusal that will not come. The record is still the hub's to name: `primaryState = stale` is the
        // one word that licenses erasing it, and the confirm asks for that word before it offers the box
        // (2026-12-12 audit, B).
        const state = setup([makeSession({ id: SESSION_ID, attachedJob: zombieJob('import'), attachedJobUpdatedAt: 1 })],
            { jobs: [zombieJob('import')] })
        const dialog = openDeleteDialog()

        expect(within(dialog).getByText(plainDescription)).toBeInTheDocument()
        expect(within(dialog).queryByText(en['dialog.delete.attachedJob']!)).not.toBeInTheDocument()
        expect(await within(dialog).findByRole('checkbox')).toBeChecked()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.deleteSession).toHaveBeenCalledOnce())
        expect(state.deleteSessionJob).toHaveBeenCalledWith(SESSION_ID, 'import')
        expect(state.calls).toEqual(['list', 'clear:import', 'delete'])
    })

    it('keeps the plain copy and a plain delete when no job is running', async () => {
        const state = setup([makeSession({ id: SESSION_ID })])
        const dialog = openDeleteDialog()

        expect(within(dialog).getByText(plainDescription)).toBeInTheDocument()
        expect(within(dialog).queryByText(/long-running job/)).not.toBeInTheDocument()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.deleteSession).toHaveBeenCalledOnce())
        await waitFor(() => expect(state.listSessionJobs).toHaveBeenCalledWith(SESSION_ID, { signal: expect.anything() }))
        expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument()
        expect(state.deleteSessionJob).not.toHaveBeenCalled()
    })

    it('ignores terminal jobs the summary might carry', async () => {
        const state = setup([makeSession({ id: SESSION_ID, attachedJob: { ...runningJob('sync'), status: 'completed' }, attachedJobUpdatedAt: 1 })])
        const dialog = openDeleteDialog()

        expect(within(dialog).queryByText(/long-running job/)).not.toBeInTheDocument()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.deleteSession).toHaveBeenCalledOnce())
        expect(state.deleteSessionJob).not.toHaveBeenCalled()
    })

    it('shows the readable conflict copy instead of the raw 409 when the row did not show the job', async () => {
        const body = '{"error":"Cannot delete a session while an attached job is running. Complete or clear it first."}'
        const reject = async () => {
            throw new ApiError(`HTTP 409 Conflict: ${body}`, 409,
                'Cannot delete a session while an attached job is running. Complete or clear it first.', body)
        }
        const state = setup([makeSession({ id: SESSION_ID })], { deleteSession: reject })
        const dialog = openDeleteDialog()
        expect(within(dialog).queryByText(/long-running job/)).not.toBeInTheDocument()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(within(dialog).getByText(en['dialog.delete.attachedJobConflict'])).toBeInTheDocument())
        expect(within(dialog).queryByText(/HTTP 409/)).not.toBeInTheDocument()
        expect(screen.getByRole('dialog')).toBe(dialog)
        // The hub answered `none` for this session, so there was no entry to offer and nothing was cleared.
        expect(state.deleteSessionJob).not.toHaveBeenCalled()
    })

    it('keeps other failures on their original message', async () => {
        const state = setup([makeSession({ id: SESSION_ID })], { deleteSession: async () => { throw new Error('runner offline') } })
        const dialog = openDeleteDialog()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(within(dialog).getByText('runner offline')).toBeInTheDocument())
    })

    it('picks up a job that lands on the row while the dialog is open', async () => {
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
        const deleteSession = vi.fn(async () => {})
        const listSessionJobs = vi.fn(async () => ({
            jobs: [runningJob('export')], primary: runningJob('export'), primaryState: 'live' as const
        }))
        const deleteSessionJob = vi.fn(async () => ({ ok: true as const }))
        const api = { deleteSession, listSessionJobs, deleteSessionJob } as unknown as ApiClient
        // Same reason as `setup`: a claim needs the hub's clock, and these two cases render their own tree.
        const clock = new HubClock()
        clock.observe(Date.now())
        const appApi = { ...api, hubClock: clock } as unknown as ApiClient
        const list = (attachedJob: AttachedJob | null) => (
            <QueryClientProvider client={client}>
                <AppContextProvider value={{ api: appApi, token: 'token', baseUrl: 'https://hub.example' }}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList sessions={[makeSession({ id: SESSION_ID, attachedJob, attachedJobUpdatedAt: attachedJob?.updatedAt ?? 0 })]}
                            selectedSessionId={SESSION_ID} onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()}
                            isLoading={false} renderHeader={false} api={api} />
                    </I18nProvider>
                </ToastProvider>
                </AppContextProvider>
            </QueryClientProvider>
        )
        const { rerender } = render(list(null))
        const dialog = openDeleteDialog()
        expect(within(dialog).queryByText(/long-running job/)).not.toBeInTheDocument()

        // The SSE attached-job patch reaches the row through props.
        rerender(list(runningJob('export')))

        await waitFor(() => expect(within(dialog).getByText(/long-running job/)).toBeInTheDocument())
        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(deleteSession).toHaveBeenCalledOnce())
        expect(listSessionJobs).toHaveBeenCalled()
        expect(deleteSessionJob).not.toHaveBeenCalled()
    })
})
