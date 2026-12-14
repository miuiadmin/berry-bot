import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import type { Machine } from '@/types/api'
import SettingsMachinesPage from '@/routes/settings/machines'

const renameMachineMock = vi.fn()
const upgradeMachineRunnerMock = vi.fn()
const machinesMock = vi.fn()
const navigateMock = vi.fn()
// What the app context hands the page beyond renaming; only the model-config tests fill it in.
const extraContext = { token: undefined as string | undefined, getAgentModelConfig: undefined as undefined | ReturnType<typeof vi.fn> }

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: {
            renameMachine: renameMachineMock,
            upgradeMachineRunner: upgradeMachineRunnerMock,
            ...(extraContext.getAgentModelConfig ? { getAgentModelConfig: extraContext.getAgentModelConfig } : {}),
        },
        token: extraContext.token,
    }),
}))

vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => navigateMock,
}))

vi.mock('@/hooks/queries/useMachines', () => ({
    useMachines: () => ({ machines: machinesMock(), isLoading: false, error: null, refetch: vi.fn() }),
}))

const sessionsMock = vi.fn()

vi.mock('@/hooks/queries/useSessions', () => ({
    useSessions: () => ({ sessions: sessionsMock(), isLoading: false, error: null, refetch: vi.fn() }),
}))

function makeSession(id: string, machineId: string, name?: string) {
    return {
        id,
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: { machineId, ...(name === undefined ? {} : { name }) },
    }
}

function makeMachine(overrides?: Partial<Machine>): Machine {
    return {
        id: 'machine-1',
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
        ...overrides,
    } as Machine
}

function renderPage() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <SettingsMachinesPage />
            </I18nProvider>
        </QueryClientProvider>,
    )
}

function startEditing(name: string) {
    fireEvent.click(screen.getByRole('button', { name: `Rename ${name}` }))
    return screen.getByRole('textbox')
}

describe('SettingsMachinesPage', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        extraContext.token = undefined
        extraContext.getAgentModelConfig = undefined
        renameMachineMock.mockResolvedValue(undefined)
        machinesMock.mockReturnValue([makeMachine()])
        sessionsMock.mockReturnValue([])
    })

    afterEach(() => {
        cleanup()
    })

    it('falls back to the hostname and always shows host and platform', () => {
        renderPage()

        expect(screen.getByRole('button', { name: 'Rename workstation.local' })).toBeTruthy()
        expect(screen.getByText('workstation.local · linux')).toBeTruthy()
    })

    it('shows the custom name while keeping the hostname visible', () => {
        machinesMock.mockReturnValue([makeMachine({
            metadata: { host: 'workstation.local', platform: 'linux', happyCliVersion: '1.0.0', displayName: 'Workstation' },
        } as Partial<Machine>)])

        renderPage()

        expect(screen.getByRole('button', { name: 'Rename Workstation' })).toBeTruthy()
        expect(screen.getByText('workstation.local · linux')).toBeTruthy()
    })

    it('seeds the input with the current custom name, not the hostname', () => {
        machinesMock.mockReturnValue([makeMachine({
            metadata: { host: 'workstation.local', platform: 'linux', happyCliVersion: '1.0.0', displayName: 'Workstation' },
        } as Partial<Machine>)])
        renderPage()

        expect((startEditing('Workstation') as HTMLInputElement).value).toBe('Workstation')
    })

    it('leaves the input empty when no custom name is set', () => {
        renderPage()

        expect((startEditing('workstation.local') as HTMLInputElement).value).toBe('')
    })

    it('saves a trimmed name on Enter', async () => {
        renderPage()
        const input = startEditing('workstation.local')

        fireEvent.change(input, { target: { value: '  Workstation  ' } })
        fireEvent.keyDown(input, { key: 'Enter' })

        await waitFor(() => expect(renameMachineMock).toHaveBeenCalledWith('machine-1', 'Workstation'))
    })

    it('saves on blur', async () => {
        renderPage()
        const input = startEditing('workstation.local')

        fireEvent.change(input, { target: { value: 'Workstation' } })
        fireEvent.blur(input)

        await waitFor(() => expect(renameMachineMock).toHaveBeenCalledWith('machine-1', 'Workstation'))
    })

    it('submits once when Enter is followed by a blur', async () => {
        // Disabling a focused control forces it to blur, so a real browser fires
        // blur right after Enter starts the save. jsdom does not reproduce that,
        // so the sequence is driven explicitly here.
        renderPage()
        const input = startEditing('workstation.local')

        fireEvent.change(input, { target: { value: 'Workstation' } })
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.blur(input)

        await waitFor(() => expect(renameMachineMock).toHaveBeenCalled())
        expect(renameMachineMock).toHaveBeenCalledTimes(1)
    })

    it('clears the name with an empty string', async () => {
        machinesMock.mockReturnValue([makeMachine({
            metadata: { host: 'workstation.local', platform: 'linux', happyCliVersion: '1.0.0', displayName: 'Workstation' },
        } as Partial<Machine>)])
        renderPage()
        const input = startEditing('Workstation')

        fireEvent.change(input, { target: { value: '   ' } })
        fireEvent.keyDown(input, { key: 'Enter' })

        await waitFor(() => expect(renameMachineMock).toHaveBeenCalledWith('machine-1', ''))
    })

    it('does not call the API when the name is unchanged', async () => {
        renderPage()
        const input = startEditing('workstation.local')

        fireEvent.keyDown(input, { key: 'Enter' })

        await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
        expect(renameMachineMock).not.toHaveBeenCalled()
    })

    it('cancels on Escape without calling the API', async () => {
        renderPage()
        const input = startEditing('workstation.local')

        fireEvent.change(input, { target: { value: 'Workstation' } })
        fireEvent.keyDown(input, { key: 'Escape' })

        await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
        expect(renameMachineMock).not.toHaveBeenCalled()
    })

    it('surfaces an error and keeps the editor open when the save fails', async () => {
        renameMachineMock.mockRejectedValue(new Error('HTTP 409'))
        renderPage()
        const input = startEditing('workstation.local')

        fireEvent.change(input, { target: { value: 'Workstation' } })
        fireEvent.keyDown(input, { key: 'Enter' })

        await waitFor(() => expect(screen.getByText('Could not rename this machine.')).toBeTruthy())
        expect(screen.getByRole('textbox')).toBeTruthy()
    })

    it('renders an empty state when no machines are online', () => {
        machinesMock.mockReturnValue([])
        renderPage()

        expect(screen.getByText('No machines online.')).toBeTruthy()
    })

    it('tells the hub owner how far a machine is with the model configuration and leads to its page', async () => {
        extraContext.token = `header.${btoa('{"ns":"default"}')}.signature`
        extraContext.getAgentModelConfig = vi.fn().mockResolvedValue({
            config: null,
            machines: [{
                machineId: 'machine-1', name: 'workstation.local', online: true, capable: true,
                state: 'inert', appliedRevision: null, targetRevision: null, lastSyncAt: null, lastError: null, flavors: {},
            }],
        })
        renderPage()

        fireEvent.click(await screen.findByRole('button', { name: 'Model config: Not configured' }))

        expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/models' })
    })

    it('names the machine on each row’s restart button, and only disables it while a run is going', () => {
        extraContext.token = `header.${btoa('{"ns":"default"}')}.signature`
        machinesMock.mockReturnValue([
            makeMachine({ id: 'machine-1', metadata: { host: 'workstation.local', platform: 'linux' } as Machine['metadata'] }),
            makeMachine({ id: 'machine-2', metadata: { host: 'laptop.local', platform: 'darwin' } as Machine['metadata'] }),
        ])
        sessionsMock.mockReturnValue([makeSession('session-a', 'machine-1'), makeSession('session-b', 'machine-2')])
        renderPage()

        // "Restart this machine's sessions" on every row is one label for two different actions: a screen reader
        // listing them has nothing to tell one from another (WCAG 2.4.6 / 2.5.3).
        expect(screen.getByRole('button', { name: "Restart this machine's sessions: workstation.local" })).toBeEnabled()
        expect(screen.getByRole('button', { name: "Restart this machine's sessions: laptop.local" })).toBeEnabled()
    })

    it('says one online session in the singular, and does not announce the count', () => {
        extraContext.token = `header.${btoa('{"ns":"default"}')}.signature`
        sessionsMock.mockReturnValue([makeSession('session-a', 'machine-1')])
        renderPage()

        expect(screen.getByText('1 online session')).toBeTruthy()
        // A count that changes with every session patch is not a status to announce: it interrupted the page once
        // per refresh (2026-12-11 audit).
        expect(screen.queryByRole('status')).toBeNull()
    })

    it('asks nothing about the model configuration for someone who is not the hub owner', async () => {
        extraContext.token = `header.${btoa('{"ns":"team"}')}.signature`
        extraContext.getAgentModelConfig = vi.fn().mockResolvedValue({ config: null, machines: [] })
        renderPage()
        await screen.findByRole('button', { name: 'Rename workstation.local' })

        expect(extraContext.getAgentModelConfig).not.toHaveBeenCalled()
        expect(screen.queryByRole('button', { name: /Model config/ })).toBeNull()
    })

    it('offers OTA upgrade only when the owner views an upgrade-capable machine', async () => {
        upgradeMachineRunnerMock.mockReset()
        upgradeMachineRunnerMock.mockResolvedValue({
            status: 'upgraded',
            currentVersion: '0.1.7',
            targetVersion: '0.1.8',
            message: 'Runner upgraded to 0.1.8; handing over cleanly',
            handoffTriggered: true,
        })
        extraContext.token = `header.${btoa('{"ns":"default"}')}.signature`
        machinesMock.mockReturnValue([
            makeMachine({
                id: 'machine-ota',
                metadata: {
                    host: 'workstation.local',
                    platform: 'darwin',
                    happyCliVersion: '0.1.7',
                    capabilities: ['upgrade-runner'],
                } as Machine['metadata'],
            }),
        ])
        renderPage()

        const button = screen.getByRole('button', { name: 'Upgrade runner: workstation.local' })
        fireEvent.click(button)

        await waitFor(() => expect(upgradeMachineRunnerMock).toHaveBeenCalledWith('machine-ota'))
        expect(await screen.findByText('Runner upgraded to 0.1.8; handing over cleanly')).toBeTruthy()
    })
})
