import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ApiError } from '@/api/client'
import type { Machine } from '@/types/api'
import SettingsMachinesPage, {
    outstandingMachineRecovery,
    parseMachineRecoveryItems,
    summarizeMachineRecovery,
    type MachineRecoveryItem,
} from '@/routes/settings/machines'

const renameMachineMock = vi.fn()
const upgradeMachineRunnerMock = vi.fn()
const getMachineRecoveryMock = vi.fn()
const getAttendedUpgradesMock = vi.fn()
const machinesMock = vi.fn()
const navigateMock = vi.fn()
// What the app context hands the page beyond renaming; only the model-config tests fill it in.
// `api: null` stands in for a signed-out reader: the page asks the hub nothing then.
const extraContext = {
    token: undefined as string | undefined,
    getAgentModelConfig: undefined as undefined | ReturnType<typeof vi.fn>,
    api: undefined as undefined | null,
}

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: extraContext.api === null ? null : {
            renameMachine: renameMachineMock,
            upgradeMachineRunner: upgradeMachineRunnerMock,
            getMachineRecovery: getMachineRecoveryMock,
            getAttendedUpgrades: getAttendedUpgradesMock,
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
    it('renders each runtime health card with metrics, no-data and stale states', () => {
        vi.clearAllMocks()
        renameMachineMock.mockResolvedValue(undefined)
        getMachineRecoveryMock.mockResolvedValue({ items: [] })
        getAttendedUpgradesMock.mockResolvedValue({ targetVersion: '0.2.8', machines: [] })
        machinesMock.mockReturnValue([
            makeMachine({
                health: {
                    collectedAt: Date.now(),
                    cpuCount: 8,
                    load1m: 2.4,
                    cpuPercent: 18,
                    memoryPercent: 64,
                    uptimeSeconds: 6540,
                    diskTotalBytes: 200 * 1024 ** 3,
                    diskUsedBytes: 150 * 1024 ** 3,
                    diskAvailableBytes: 50 * 1024 ** 3,
                },
            } as Partial<Machine>),
            makeMachine({ id: 'machine-2', health: null }),
            makeMachine({
                id: 'machine-3',
                health: {
                    collectedAt: Date.now() - 10 * 60_000,
                    cpuPercent: 5,
                    memoryPercent: 20,
                    uptimeSeconds: 120,
                },
            } as Partial<Machine>),
        ])
        sessionsMock.mockReturnValue([])
        renderPage()
        const first = screen.getByTestId('machine-health-card-machine-1')
        expect(first.textContent).toContain('18%')
        expect(first.textContent).toContain('64%')
        expect(first.textContent).toContain('75%')
        expect(first.textContent).toContain('up 1h 49m')
        expect(screen.getByTestId('machine-health-card-machine-2').textContent).toContain('has not reported health data yet')
        expect(screen.getByTestId('machine-health-stale').textContent).toContain('stale')
    })

    beforeEach(() => {
        vi.clearAllMocks()
        extraContext.token = undefined
        extraContext.getAgentModelConfig = undefined
        extraContext.api = undefined
        renameMachineMock.mockResolvedValue(undefined)
        machinesMock.mockReturnValue([makeMachine()])
        sessionsMock.mockReturnValue([])
        // The hub holding nothing open is the ordinary answer; recovery tests override it.
        getMachineRecoveryMock.mockResolvedValue({ items: [] })
        getAttendedUpgradesMock.mockResolvedValue({ targetVersion: '0.2.8', machines: [] })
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

    it('never exposes raw HTTP 503 certificate JSON or restarts sessions', async () => {
        extraContext.token = `header.${btoa('{"ns":"default"}')}.signature`
        machinesMock.mockReturnValue([makeMachine({ metadata: {
            host: 'office', platform: 'darwin', happyCliVersion: '0.2.1', capabilities: ['upgrade-runner'],
        } as Machine['metadata'] })])
        upgradeMachineRunnerMock.mockRejectedValueOnce(new ApiError('HTTP 503: {"error":"unable to verify the first certificate","code":"upgrade_failed"}',503))
        renderPage()
        const button = screen.getByRole('button', { name: 'Upgrade runner: office' })
        fireEvent.click(button)
        expect(screen.getByRole('status')).toHaveTextContent('Waiting for the device to respond')
        expect(button).toBeDisabled()
        fireEvent.click(button)
        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('update server certificate')
        expect(alert).not.toHaveTextContent(/503|upgrade_failed|unable to verify/)
        expect(upgradeMachineRunnerMock).toHaveBeenCalledTimes(1)
        fireEvent.click(screen.getByRole('button', {name: 'Dismiss'}))
        await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    })

    it('explains automatic switching instead of offering a second install or claiming the device is current', async () => {
        extraContext.token = `header.${btoa('{"ns":"default"}')}.signature`
        const now = Date.now()
        machinesMock.mockReturnValue([makeMachine({
            metadata: { host: 'office', platform: 'darwin', happyCliVersion: '0.2.1', capabilities: ['upgrade-runner'] },
            runnerState: {
                status: 'running', pid: 1,
                upgrade: { phase: 'waiting_idle', pid: 1, targetVersion: '0.2.2', startedAt: now, updatedAt: now },
            },
        })])
        const payload = JSON.stringify({ version: '0.2.1', assets: { a: {}, b: {}, c: {}, d: {}, e: {} } })
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ payload })))
        vi.stubGlobal('location', new URL('https://berry.ucyy.cn/settings/machines'))
        try {
            renderPage()
            expect(screen.getByRole('status')).toHaveTextContent('Let the model finish')
            const check = await screen.findByRole('button', { name: 'Check for updates: office' })
            expect(check).toBeDisabled()
            expect(screen.queryByText('Matches published version')).toBeNull()
            fireEvent.click(check)
            expect(upgradeMachineRunnerMock).not.toHaveBeenCalled()
        } finally { vi.unstubAllGlobals() }
    })

    it('rechecking the currently published Agent version never calls the installer', async () => {
        extraContext.token = `header.${btoa('{"ns":"default"}')}.signature`
        machinesMock.mockReturnValue([makeMachine({ metadata: {
            host: 'office', platform: 'darwin', happyCliVersion: '0.2.1', capabilities: ['upgrade-runner'],
        } as Machine['metadata'] })])
        const fetchMock = vi.fn(async () => Response.json({payload: JSON.stringify({version:'0.2.1',assets:{a:{},b:{},c:{},d:{},e:{}}})}))
        vi.stubGlobal('fetch',fetchMock)
        vi.stubGlobal('location',new URL('https://berry.ucyy.cn/settings/machines'))
        try {
            renderPage()
            await screen.findByText('Matches published version')
            const check = await screen.findByRole('button', {name:'Check for updates: office'})
            fireEvent.click(check)
            expect(screen.getByRole('status')).toHaveTextContent('Checking for an Agent update')
            await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
            expect(upgradeMachineRunnerMock).not.toHaveBeenCalled()
        } finally { vi.unstubAllGlobals() }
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

        await waitFor(() => expect(upgradeMachineRunnerMock).toHaveBeenCalledWith('machine-ota', { mode: 'stalled' }))
        expect(await screen.findByText(/Update acknowledged/)).toBeTruthy()
    })

    it('says an upgrade that answers phase pending is not confirmed, not done', async () => {
        upgradeMachineRunnerMock.mockReset()
        upgradeMachineRunnerMock.mockResolvedValue({
            status: 'upgraded',
            currentVersion: '0.1.7',
            targetVersion: '0.1.8',
            message: 'Runner 0.1.8 owns the service lock; session verification pending',
            handoffTriggered: true,
            phase: 'pending',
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

        fireEvent.click(screen.getByRole('button', { name: 'Upgrade runner: workstation.local' }))

        await waitFor(() => expect(upgradeMachineRunnerMock).toHaveBeenCalledWith('machine-ota', { mode: 'stalled' }))
        expect(await screen.findByText(/Waiting for the device to reconnect/)).toBeTruthy()
    })

    it('does not claim success based on a runner self-report', async () => {
        upgradeMachineRunnerMock.mockReset()
        upgradeMachineRunnerMock.mockResolvedValue({
            status: 'upgraded',
            currentVersion: '0.1.7',
            targetVersion: '0.1.8',
            message: 'Runner upgraded to 0.1.8 and verified',
            handoffTriggered: true,
            phase: 'verified',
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

        fireEvent.click(screen.getByRole('button', { name: 'Upgrade runner: workstation.local' }))

        await waitFor(() => expect(upgradeMachineRunnerMock).toHaveBeenCalled())
        expect(await screen.findByText(/Waiting for the device to reconnect/)).toBeTruthy()
        expect(screen.queryByText(/and verified/)).toBeNull()
    })
})

describe('the machine recovery report (RFC 002)', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        extraContext.token = undefined
        extraContext.getAgentModelConfig = undefined
        extraContext.api = undefined
        renameMachineMock.mockResolvedValue(undefined)
        machinesMock.mockReturnValue([makeMachine()])
        sessionsMock.mockReturnValue([])
        getMachineRecoveryMock.mockResolvedValue({ items: [] })
        getAttendedUpgradesMock.mockResolvedValue({ targetVersion: '0.2.8', machines: [] })
    })

    afterEach(() => {
        cleanup()
    })

    it('reports the progress totals and the items that need checking, and says recovery is not a finished task', async () => {
        getMachineRecoveryMock.mockResolvedValue({
            items: [
                { sessionId: 'session-a', status: 'recovered', reason: 'live_session_verified', attempts: 1, nextCheckAt: null, updatedAt: 1000 },
                { sessionId: 'session-b', status: 'attention', reason: 'probe_unconfirmed', attempts: 8, nextCheckAt: null, updatedAt: 2000 },
                { sessionId: 'session-c', status: 'waiting', reason: 'device_offline', attempts: 2, nextCheckAt: 4102444800000, updatedAt: 3000 },
            ],
        })
        sessionsMock.mockReturnValue([makeSession('session-a', 'machine-1', 'API notes')])
        renderPage()

        // The tally: 1 of 3 back, one waiting, one that needs checking.
        expect(await screen.findByText(/Recovery: 1\/3 sessions back/)).toBeTruthy()
        expect(screen.getByText(/1 waiting/)).toBeTruthy()
        expect(screen.getByText(/1 need checking/)).toBeTruthy()
        // A recovered session is not a finished task: the report says so under the tally.
        expect(screen.getByText(/not that its task finished/)).toBeTruthy()
        // The needs-check item is listed with its status and the hub's reason, not a guess.
        const item = screen.getByTestId('machine-recovery-item-session-b')
        expect(item).toHaveTextContent('Needs attention')
        expect(item).toHaveTextContent('the check could not reach it')
        // The waiting one waits behind the toggle until asked for.
        expect(screen.queryByTestId('machine-recovery-item-session-c')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Show 1 more' }))
        expect(screen.getByTestId('machine-recovery-item-session-c')).toHaveTextContent('Waiting')
    })

    it('reads the report again on Check again, which starts nothing', async () => {
        getMachineRecoveryMock.mockResolvedValue({
            items: [
                { sessionId: 'session-b', status: 'uncertain', reason: 'run_unconfirmed', attempts: 3, nextCheckAt: null, updatedAt: 2000 },
            ],
        })
        renderPage()
        await screen.findByTestId('machine-recovery-machine-1')

        fireEvent.click(screen.getByRole('button', { name: 'Check again' }))

        await waitFor(() => expect(getMachineRecoveryMock).toHaveBeenCalledTimes(2))
        // The read-only report: one machine, asked by its id, twice — no other route touched.
        expect(getMachineRecoveryMock).toHaveBeenNthCalledWith(1, 'machine-1', expect.objectContaining({ signal: expect.anything() }))
        expect(renameMachineMock).not.toHaveBeenCalled()
    })

    it('says a hub that answers 404 cannot report recovery, instead of an empty report', async () => {
        getMachineRecoveryMock.mockRejectedValue(new ApiError('HTTP 404 Not Found', 404))
        renderPage()

        expect(await screen.findByText('This hub does not report recovery state for this machine.')).toBeTruthy()
        // No fabricated success: the tally of a report that was never given is absent.
        expect(screen.queryByTestId('machine-recovery-machine-1')).toBeNull()
        expect(screen.queryByText(/sessions back/)).toBeNull()
    })

    it('shows an error, not a report, when the read itself fails', async () => {
        getMachineRecoveryMock.mockRejectedValue(new ApiError('HTTP 503 Service Unavailable', 503))
        renderPage()

        expect(await screen.findByText(/Could not read this machine’s recovery state\./)).toBeTruthy()
        expect(screen.queryByText(/sessions back/)).toBeNull()
    })

    it('shows no recovery line when the hub holds nothing open', async () => {
        getMachineRecoveryMock.mockResolvedValue({ items: [] })
        getAttendedUpgradesMock.mockResolvedValue({ targetVersion: '0.2.8', machines: [] })
        renderPage()
        await screen.findByRole('button', { name: 'Rename workstation.local' })

        expect(screen.queryByText(/Recovery:/)).toBeNull()
        expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
    })

    it('asks a signed-out page nothing: authorization gates the report read', async () => {
        extraContext.api = null
        renderPage()
        await screen.findByRole('button', { name: 'Rename workstation.local' })

        expect(getMachineRecoveryMock).not.toHaveBeenCalled()
    })

    it('asks for the recovery of the reader’s own machines, whatever their namespace', async () => {
        extraContext.token = `header.${btoa('{"ns":"team"}')}.signature`
        getMachineRecoveryMock.mockResolvedValue({
            items: [
                { sessionId: 'session-b', status: 'attention', reason: 'probe_unconfirmed', attempts: 8, nextCheckAt: null, updatedAt: 2000 },
            ],
        })
        renderPage()

        // The tally itself, not the owner-only model-config badge: recovery of one's own sessions.
        expect(await screen.findByText(/Recovery: 0\/1 sessions back/)).toBeTruthy()
        expect(getMachineRecoveryMock).toHaveBeenCalledWith('machine-1', expect.objectContaining({ signal: expect.anything() }))
    })
})

describe('reading the hub’s recovery items', () => {
    it('keeps unsupported statuses visible for review and drops unidentifiable rows', () => {
        const items = parseMachineRecoveryItems({
            items: [
                { sessionId: 'ok', status: 'waiting', reason: 'device_offline', attempts: 'not-a-number', nextCheckAt: null, updatedAt: 1 },
                { sessionId: 'bad-status', status: 'finished', reason: 'x', attempts: 1, nextCheckAt: null, updatedAt: 1 },
                { sessionId: '', status: 'recovered', reason: 'x', attempts: 1, nextCheckAt: null, updatedAt: 1 },
                'not-an-object',
            ],
        })
        expect(items.map((item) => item.sessionId)).toEqual(['ok', 'bad-status'])
        expect(items[1].status).toBe('attention')
        expect(summarizeMachineRecovery(items).review).toBe(1)
        expect(items[0].attempts).toBe(0)
        expect(parseMachineRecoveryItems(null)).toEqual([])
        expect(parseMachineRecoveryItems({ items: 'no' })).toEqual([])
    })

    it('counts the report the way the row shows it', () => {
        const counts = summarizeMachineRecovery([
            item('a', 'recovered'),
            item('b', 'attention'),
            item('c', 'uncertain'),
            item('d', 'waiting'),
            item('e', 'pending'),
            item('f', 'executing'),
            item('g', 'verifying'),
            item('h', 'cancelled'),
        ])
        expect(counts).toEqual({ total: 8, recovered: 1, inProgress: 3, waiting: 1, review: 2, cancelled: 1 })
    })

    it('orders the open items needs-check first, and leaves the settled kinds to the counts', () => {
        const order = outstandingMachineRecovery([
            item('settled', 'recovered'),
            item('queued', 'pending'),
            item('stuck', 'attention'),
            item('gone', 'cancelled'),
            item('held', 'waiting'),
            item('unsure', 'uncertain'),
        ])
        expect(order.map((item) => item.sessionId)).toEqual(['stuck', 'unsure', 'held', 'queued'])
    })

    function item(sessionId: string, status: MachineRecoveryItem['status']): MachineRecoveryItem {
        return { sessionId, status, reason: 'device_offline', attempts: 0, nextCheckAt: null, updatedAt: 0 }
    }
})

describe('a device no OTA can reach', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        extraContext.token = undefined
        extraContext.getAgentModelConfig = undefined
        extraContext.api = undefined
        renameMachineMock.mockResolvedValue(undefined)
        machinesMock.mockReturnValue([makeMachine({ id: 'old-machine', metadata: { happyCliVersion: '0.1.9', capabilities: [] } as never })])
        sessionsMock.mockReturnValue([])
        getMachineRecoveryMock.mockResolvedValue({ items: [] })
    })

    afterEach(() => {
        cleanup()
    })

    it('names the release and the one command, instead of a version with no next step', async () => {
        getAttendedUpgradesMock.mockResolvedValue({
            targetVersion: '0.2.8',
            machines: [{
                machineId: 'old-machine',
                fromVersion: '0.1.9',
                targetVersion: '0.2.8',
                reason: 'no-upgrade-runner',
                command: 'berry-bot runner upgrade --version 0.2.8',
            }],
        })
        renderPage()

        const block = await screen.findByTestId('machine-attended-old-machine')
        expect(block.textContent).toContain('0.1.9 → 0.2.8')
        expect(block.textContent).toContain('berry-bot runner upgrade --version 0.2.8')
        // No upgrade button for a device that cannot take one; the row would otherwise offer a request the hub refuses.
        expect(screen.queryByRole('button', { name: /Upgrade runner/i })).toBeNull()
    })

    it('copies the command, because a command on a phone screen is a screenshot', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined)
        Object.assign(navigator, { clipboard: { writeText } })
        getAttendedUpgradesMock.mockResolvedValue({
            targetVersion: '0.2.8',
            machines: [{
                machineId: 'old-machine',
                fromVersion: null,
                targetVersion: '0.2.8',
                reason: 'no-upgrade-runner',
                command: 'berry-bot runner upgrade --version 0.2.8',
            }],
        })
        renderPage()

        fireEvent.click(await screen.findByRole('button', { name: 'Copy command' }))
        await waitFor(() => expect(writeText).toHaveBeenCalledWith('berry-bot runner upgrade --version 0.2.8'))
        // An unreadable version is still a device to visit: the row says so rather than pretending it is current.
        expect((await screen.findByTestId('machine-attended-old-machine')).textContent).toContain('0.2.8')
    })

    it('shows nothing when the hub lists nothing', async () => {
        getAttendedUpgradesMock.mockResolvedValue({ targetVersion: '0.2.8', machines: [] })
        renderPage()
        await screen.findByTestId('machine-row-old-machine').catch(() => undefined)
        expect(screen.queryByTestId('machine-attended-old-machine')).toBeNull()
    })
})
