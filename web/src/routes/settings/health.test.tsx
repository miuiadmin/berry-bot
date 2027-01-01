import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import type { Machine } from '@/types/api'
import SettingsHealthPage from './health'

const machinesMock = vi.fn()
const refetchMock = vi.fn()

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api: null, token: undefined }),
}))

vi.mock('@/hooks/queries/useMachines', () => ({
    useMachines: () => ({
        machines: machinesMock(),
        isLoading: false,
        error: null,
        refetch: refetchMock,
    }),
}))

function makeMachine(overrides?: Partial<Machine>): Machine {
    return {
        id: 'machine-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: {
            host: 'workstation.local',
            platform: 'linux',
            happyCliVersion: '1.0.0',
        },
        metadataVersion: 1,
        runnerState: null,
        runnerStateVersion: 1,
        health: {
            collectedAt: 1_700_000_000_000,
            cpuCount: 8,
            load1m: 2.4,
            cpuPercent: 18,
            memoryPercent: 64,
            uptimeSeconds: 6_540,
            diskTotalBytes: 200 * 1024 ** 3,
            diskUsedBytes: 150 * 1024 ** 3,
            diskAvailableBytes: 50 * 1024 ** 3,
        },
        ...overrides,
    } as Machine
}

function renderPage() {
    return render(
        <I18nProvider>
            <SettingsHealthPage />
        </I18nProvider>
    )
}

describe('SettingsHealthPage', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        machinesMock.mockReturnValue([makeMachine()])
        refetchMock.mockResolvedValue(undefined)
    })

    afterEach(() => cleanup())

    it('shows CPU, memory, disk, load and uptime for each machine', () => {
        renderPage()

        const card = screen.getByTestId('machine-health-card-machine-1')
        expect(within(card).getByText('workstation.local')).toBeTruthy()
        expect(within(card).getByTestId('machine-health-cpu').textContent).toContain('18%')
        expect(within(card).getByTestId('machine-health-cpu').textContent).toContain('Load 2.4/8')
        expect(within(card).getByTestId('machine-health-ram').textContent).toContain('64%')
        expect(within(card).getByTestId('machine-health-disk').textContent).toContain('75%')
        expect(within(card).getByTestId('machine-health-disk').textContent).toContain('150 GB')
        expect(card.textContent).toContain('up 1h 49m')
    })

    it('shows a no-data hint when a machine has not reported health yet', () => {
        machinesMock.mockReturnValue([makeMachine({ health: null, metadata: { host: 'old.local', platform: 'linux' } as Machine['metadata'] })])

        renderPage()

        const card = screen.getByTestId('machine-health-card-machine-1')
        expect(card.textContent).toContain('has not reported health data yet')
    })

    it('renders an empty state and refreshes on demand', () => {
        machinesMock.mockReturnValue([])
        renderPage()
        expect(screen.getByText('No machines registered yet.')).toBeTruthy()

        fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
        expect(refetchMock).toHaveBeenCalledTimes(1)
    })
})
