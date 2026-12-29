import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render as renderView, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CURRENT_MACHINE_CAPABILITIES } from '@berry/protocol/runnerCapabilities'
import type { Machine } from '@/types/api'
import {
    RunnerVersionSkewBanner,
    listSkewedMachines,
    machineDisplayHost,
} from './RunnerVersionSkewBanner'
import { I18nProvider } from '@/lib/i18n-context'
import {
    clearRunnerSkewTempDismiss,
    resetRunnerSkewBannerMemoryForTests,
    setRunnerSkewMinimized,
} from '@/lib/runnerSkewBannerState'

function render(view: React.ReactElement) {
    const client = new QueryClient()
    return renderView(view, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> })
}

const useMachinesMock = vi.fn()
const restartMachineRunnerMock = vi.fn(async () => ({ message: 'ok' }))
const upgradeMachineRunnerMock = vi.fn()
const useAppContextMock = vi.fn(() => ({
    api: { restartMachineRunner: restartMachineRunnerMock, upgradeMachineRunner: upgradeMachineRunnerMock } as never,
    token: 't',
    baseUrl: 'http://localhost',
}))

vi.mock('@/hooks/queries/useMachines', () => ({
    useMachines: (...args: unknown[]) => useMachinesMock(...args),
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => useAppContextMock(),
}))

vi.mock('@/hooks/useOnlineStatus', () => ({
    useOnlineStatus: () => true,
}))

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({
        haptic: { impact: vi.fn(), notification: vi.fn() },
    }),
}))

function makeMachine(overrides: Partial<Machine> & { id: string }): Machine {
    const { id, ...rest } = overrides
    return {
        id,
        namespace: 'default',
        seq: 1,
        createdAt: 0,
        updatedAt: 0,
        active: rest.active ?? true,
        activeAt: Date.now(),
        metadata: rest.metadata ?? {
            host: 'proxmox',
            platform: 'linux',
            happyCliVersion: '0.20.0',
        },
        metadataVersion: 1,
        runnerState: null,
        runnerStateVersion: 0,
        ...rest,
    } as Machine
}

describe('listSkewedMachines', () => {
    it('flags online machines without required capabilities', () => {
        const skewed = listSkewedMachines([
            makeMachine({ id: 'old', metadata: { host: 'proxmox', platform: 'linux', happyCliVersion: '0.20.0' } }),
            makeMachine({
                id: 'new',
                metadata: {
                    host: 'oos',
                    platform: 'linux',
                    happyCliVersion: '0.23.0',
                    capabilities: [...CURRENT_MACHINE_CAPABILITIES],
                },
            }),
            makeMachine({
                id: 'offline-old',
                active: false,
                metadata: { host: 'ha', platform: 'linux', happyCliVersion: '0.19.0' },
            }),
        ])
        expect(skewed.map((m) => m.id)).toEqual(['old'])
    })

    it('uses displayName when present', () => {
        expect(machineDisplayHost(makeMachine({
            id: 'm1',
            metadata: {
                host: 'proxmox.local',
                platform: 'linux',
                happyCliVersion: '0.20.0',
                displayName: 'Proxmox box',
            },
        }))).toBe('Proxmox box')
    })
})

describe('RunnerVersionSkewBanner', () => {
    beforeEach(() => {
        window.sessionStorage.clear()
        resetRunnerSkewBannerMemoryForTests()
        setRunnerSkewMinimized(false)
        clearRunnerSkewTempDismiss()
        restartMachineRunnerMock.mockClear()
        upgradeMachineRunnerMock.mockReset()
    })

    afterEach(() => {
        cleanup()
        vi.clearAllMocks()
    })

    it('renders a compact banner with minimize and snooze actions', () => {
        useMachinesMock.mockReturnValue({
            machines: [
                makeMachine({ id: 'old', metadata: { host: 'proxmox', platform: 'linux', happyCliVersion: '0.20.0' } }),
            ],
            isLoading: false,
            error: null,
        })

        render(
            <I18nProvider>
                <RunnerVersionSkewBanner />
            </I18nProvider>,
        )

        expect(screen.getByTestId('runner-version-skew-banner')).toHaveAttribute('data-state', 'expanded')
        expect(screen.getByText(/1 runner\(s\) out of date/)).toBeInTheDocument()
        expect(screen.getByTestId('runner-version-skew-minimize')).toBeInTheDocument()
        expect(screen.getByTestId('runner-version-skew-dismiss')).toBeInTheDocument()
        expect(screen.getByTestId('runner-version-skew-restart-old')).toBeInTheDocument()
    })

    it('minimizes so the strip stays small', () => {
        useMachinesMock.mockReturnValue({
            machines: [
                makeMachine({ id: 'old', metadata: { host: 'proxmox', platform: 'linux', happyCliVersion: '0.20.0' } }),
            ],
            isLoading: false,
            error: null,
        })

        render(
            <I18nProvider>
                <RunnerVersionSkewBanner />
            </I18nProvider>,
        )

        fireEvent.click(screen.getByTestId('runner-version-skew-minimize'))
        expect(screen.getByTestId('runner-version-skew-banner')).toHaveAttribute('data-state', 'minimized')
        expect(screen.getByTestId('runner-version-skew-expand')).toBeInTheDocument()
    })

    it('temp-dismisses so sessions are reachable', () => {
        useMachinesMock.mockReturnValue({
            machines: [
                makeMachine({ id: 'old', metadata: { host: 'proxmox', platform: 'linux', happyCliVersion: '0.20.0' } }),
            ],
            isLoading: false,
            error: null,
        })

        render(
            <I18nProvider>
                <RunnerVersionSkewBanner />
            </I18nProvider>,
        )

        fireEvent.click(screen.getByTestId('runner-version-skew-dismiss'))
        expect(screen.queryByTestId('runner-version-skew-banner')).not.toBeInTheDocument()
    })

    it('disables Restart when no newer CLI is on disk', () => {
        useMachinesMock.mockReturnValue({
            machines: [
                makeMachine({ id: 'old', metadata: { host: 'proxmox', platform: 'linux', happyCliVersion: '0.20.0' } }),
            ],
            isLoading: false,
            error: null,
        })

        render(
            <I18nProvider>
                <RunnerVersionSkewBanner />
            </I18nProvider>,
        )

        const restart = screen.getByTestId('runner-version-skew-restart-old')
        expect(restart).toBeDisabled()
        expect(restart).toHaveTextContent(/Upgrade CLI first/)
    })

    it('disables Restart when newer CLI is on disk but runner is unsupervised', () => {
        useMachinesMock.mockReturnValue({
            machines: [
                makeMachine({
                    id: 'old',
                    metadata: {
                        host: 'laptop',
                        platform: 'linux',
                        happyCliVersion: '0.20.0',
                        startedCliMtimeMs: 100,
                        installedCliMtimeMs: 200,
                    },
                }),
            ],
            isLoading: false,
            error: null,
        })

        render(
            <I18nProvider>
                <RunnerVersionSkewBanner />
            </I18nProvider>,
        )

        expect(screen.getByTestId('runner-version-skew-restart-old')).toBeDisabled()
    })

    it('calls restartMachineRunner when Restart is clicked on a supervised host with newer CLI', async () => {
        useMachinesMock.mockReturnValue({
            machines: [
                makeMachine({
                    id: 'old',
                    metadata: {
                        host: 'proxmox',
                        platform: 'linux',
                        happyCliVersion: '0.20.0',
                        startedCliMtimeMs: 100,
                        installedCliMtimeMs: 200,
                        supervisedRestart: true,
                    },
                }),
            ],
            isLoading: false,
            error: null,
        })

        render(
            <I18nProvider>
                <RunnerVersionSkewBanner />
            </I18nProvider>,
        )

        fireEvent.click(screen.getByTestId('runner-version-skew-restart-old'))
        await waitFor(() => {
            expect(restartMachineRunnerMock).toHaveBeenCalledWith('old')
        })
    })
    it('minimizes even when sessionStorage setItem throws QuotaExceededError', () => {
        const proto = Object.getPrototypeOf(window.sessionStorage) as Storage
        vi.spyOn(proto, 'setItem').mockImplementation(() => {
            throw new DOMException('quota', 'QuotaExceededError')
        })

        useMachinesMock.mockReturnValue({
            machines: [
                makeMachine({ id: 'old', metadata: { host: 'proxmox', platform: 'linux', happyCliVersion: '0.20.0' } }),
            ],
            isLoading: false,
            error: null,
        })

        render(
            <I18nProvider>
                <RunnerVersionSkewBanner />
            </I18nProvider>,
        )

        expect(() => fireEvent.click(screen.getByTestId('runner-version-skew-minimize'))).not.toThrow()
        expect(screen.getByTestId('runner-version-skew-banner')).toHaveAttribute('data-state', 'minimized')
    })

    it('hides when all online machines advertise required capabilities', async () => {
        useMachinesMock.mockReturnValue({
            machines: [
                makeMachine({
                    id: 'new',
                    metadata: {
                        host: 'oos',
                        platform: 'linux',
                        happyCliVersion: '0.23.0',
                        capabilities: [...CURRENT_MACHINE_CAPABILITIES],
                    },
                }),
            ],
            isLoading: false,
            error: null,
        })

        render(
            <I18nProvider>
                <RunnerVersionSkewBanner />
            </I18nProvider>,
        )

        await waitFor(() => {
            expect(screen.queryByTestId('runner-version-skew-banner')).not.toBeInTheDocument()
        })
    })

    it('says an upgrade answer of phase pending is not a completed upgrade, and not an error', async () => {
        useMachinesMock.mockReturnValue({
            machines: [
                makeMachine({
                    id: 'old',
                    metadata: {
                        host: 'proxmox',
                        platform: 'linux',
                        happyCliVersion: '0.20.0',
                        capabilities: ['upgrade-runner'],
                    },
                }),
            ],
            isLoading: false,
            error: null,
        })
        upgradeMachineRunnerMock.mockResolvedValue({
            status: 'upgraded',
            currentVersion: '0.20.0',
            targetVersion: '0.21.0',
            message: 'Runner 0.21.0 owns the service lock; session verification pending',
            handoffTriggered: true,
            phase: 'pending',
        })

        render(
            <I18nProvider>
                <RunnerVersionSkewBanner />
            </I18nProvider>,
        )

        fireEvent.click(screen.getByTestId('runner-version-skew-upgrade-old'))

        // Do not echo raw runner output or imply completion.
        await waitFor(() => {
            expect(screen.getByTestId('runner-version-skew-upgrade-pending')).toHaveTextContent(
                /Waiting for the device to reconnect/,
            )
        })
        expect(screen.queryByTestId('runner-version-skew-restart-error')).not.toBeInTheDocument()
    })

    it('waits for registration even after a phase-verified answer', async () => {
        useMachinesMock.mockReturnValue({
            machines: [
                makeMachine({
                    id: 'old',
                    metadata: {
                        host: 'proxmox',
                        platform: 'linux',
                        happyCliVersion: '0.20.0',
                        capabilities: ['upgrade-runner'],
                    },
                }),
            ],
            isLoading: false,
            error: null,
        })
        upgradeMachineRunnerMock.mockResolvedValue({
            status: 'upgraded',
            currentVersion: '0.20.0',
            targetVersion: '0.21.0',
            message: 'Runner upgraded to 0.21.0 and verified',
            handoffTriggered: true,
            phase: 'verified',
        })

        render(
            <I18nProvider>
                <RunnerVersionSkewBanner />
            </I18nProvider>,
        )

        fireEvent.click(screen.getByTestId('runner-version-skew-upgrade-old'))

        await waitFor(() => expect(upgradeMachineRunnerMock).toHaveBeenCalledWith('old', { mode: 'stalled' }))
        expect(await screen.findByText(/Waiting for the device to reconnect/)).toBeInTheDocument()
        expect(screen.getByTestId('runner-version-skew-upgrade-old')).toBeDisabled()
        expect(screen.queryByTestId('runner-version-skew-restart-error')).not.toBeInTheDocument()
    })
})
