import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { HubUpgradeCard } from '@/components/settings/HubUpgradeCard'
import type { HubUpgradeStatus } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'

type Controller = {
    status: HubUpgradeStatus | undefined
    isLoading: boolean
    message: string | null
    start: { mutate: (mode: 'idle' | 'forced') => void; isPending: boolean }
    cancel: { mutate: () => void; isPending: boolean }
    check: { data?: { currentVersion: string; targetVersion: string | null; message: string } }
}

function controllerOf(overrides?: Partial<Controller>): Controller {
    return {
        status: undefined,
        isLoading: false,
        message: null,
        start: { mutate: vi.fn(), isPending: false },
        cancel: { mutate: vi.fn(), isPending: false },
        check: { data: { currentVersion: '0.2.10', targetVersion: '0.2.11', message: 'A newer release 0.2.11 is available' } },
        ...overrides,
    }
}

function mount(controller: Controller) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    return render(
        <QueryClientProvider client={client}>
            <I18nProvider>
                <HubUpgradeCard controller={controller as never} />
            </I18nProvider>
        </QueryClientProvider>,
    )
}

describe('HubUpgradeCard', () => {
    beforeEach(() => { vi.useRealTimers() })
    afterEach(() => { vi.restoreAllMocks() })

    it('shows the current and target versions with both modes available', () => {
        mount(controllerOf())
        expect(screen.getByText('0.2.10')).toBeTruthy()
        expect(screen.getByText(/0\.2\.11/)).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Upgrade when idle' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Upgrade now' })).toBeTruthy()
    })

    it('starts an idle upgrade from its own button', () => {
        const start = vi.fn()
        mount(controllerOf({ start: { mutate: start, isPending: false } }))
        fireEvent.click(screen.getByRole('button', { name: 'Upgrade when idle' }))
        expect(start).toHaveBeenCalledWith('idle')
    })

    it('asks before a forced upgrade, saying what it interrupts', () => {
        const start = vi.fn()
        mount(controllerOf({ start: { mutate: start, isPending: false } }))
        fireEvent.click(screen.getByRole('button', { name: 'Upgrade now' }))
        // The confirm text is the interruption warning, not the button label.
        expect(screen.getByText(/interrupts every conversation/i)).toBeTruthy()
        expect(start).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button', { name: 'Interrupt and upgrade' }))
        expect(start).toHaveBeenCalledWith('forced')
    })

    it('offers cancel while an idle upgrade only waits', () => {
        const cancel = vi.fn()
        mount(controllerOf({
            status: { phase: 'waiting_idle', mode: 'idle', currentVersion: '0.2.10', targetVersion: '0.2.11', startedAt: 1, updatedAt: 2, message: 'Waiting' },
            cancel: { mutate: cancel, isPending: false },
        }))
        fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }))
        expect(cancel).toHaveBeenCalled()
        // While one upgrade waits, neither mode button offers a second run.
        expect(screen.queryByRole('button', { name: 'Upgrade when idle' })).toBeNull()
    })

    it('reports a finished upgrade and its receipt message', () => {
        mount(controllerOf({
            status: { phase: 'done', mode: 'idle', currentVersion: '0.2.11', targetVersion: '0.2.11', startedAt: 1, updatedAt: 2, message: 'verified' },
            check: { data: { currentVersion: '0.2.11', targetVersion: null, message: 'current' } },
        }))
        expect(screen.getByText(/Upgrade complete/i)).toBeTruthy()
    })

    it('hides both start buttons while a run is live', () => {
        mount(controllerOf({
            status: { phase: 'stopping', mode: 'forced', currentVersion: '0.2.10', targetVersion: '0.2.11', startedAt: 1, updatedAt: 2, message: 'Stopping' },
        }))
        expect(screen.queryByRole('button', { name: 'Upgrade when idle' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Upgrade now' })).toBeNull()
    })
})
