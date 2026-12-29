import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { Machine } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { queryKeys } from '@/lib/query-keys'
import { useAgentUpgrade } from './useAgentUpgrade'

type Progress = NonNullable<NonNullable<Machine['runnerState']>['upgrade']>
function machine(phase?: Progress['phase'], updatedAt = Date.now()): Machine {
    return {
        id: 'laptop', namespace: 'default', active: true,
        metadata: { host: 'office', platform: 'linux', happyCliVersion: '0.2.9', capabilities: ['upgrade-runner'] },
        runnerState: {
            status: 'running', pid: 1,
            upgrade: phase ? { pid: 1, phase, targetVersion: '0.2.10', startedAt: updatedAt - 300_000, updatedAt } : undefined,
        },
    } as Machine
}

function setup(initialProps: Machine) {
    const client = new QueryClient()
    const refresh = vi.spyOn(client, 'invalidateQueries')
    const install = vi.fn().mockResolvedValue({ status: 'upgraded', phase: 'verified', targetVersion: '0.2.10' })
    const api = { upgradeMachineRunner: install } as unknown as ApiClient
    const wrapper = ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={client}><I18nProvider>{children}</I18nProvider></QueryClientProvider>
    )
    const view = renderHook((device: Machine) => useAgentUpgrade(api, device), { initialProps, wrapper })
    return { ...view, client, refresh, install, wrapper, api }
}

afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
})

describe('Agent update feedback', () => {
    it.each(['checking', 'installing', 'waiting_idle', 'switching', 'manual', 'unknown'] as const)(
        'never overlaps %s with a manual install', async phase => {
            const { result, install } = setup(machine(phase))
            expect(result.current.blocked).toBe(true)
            expect(result.current.text).toBeTruthy()
            await act(() => result.current.start())
            expect(install).not.toHaveBeenCalled()
        },
    )

    it('ignores progress from an offline, shutting down or replaced process', () => {
        const device = machine('installing')
        const { result, rerender } = setup({ ...device, active: false })
        expect(result.current.text).toBeUndefined()
        rerender({ ...device, runnerState: { ...device.runnerState!, status: 'shutting-down' } })
        expect(result.current.text).toBeUndefined()
        rerender({ ...device, runnerState: { ...device.runnerState!, pid: 2 } })
        expect(result.current.blocked).toBe(false)
        expect(result.current.text).toBeUndefined()
    })

    it('waits for a registered version, not an idle model, PID change or installed binary', () => {
        const { result, rerender } = setup(machine('waiting_idle', Date.now() - 360_000))
        expect(result.current.text).toContain('Let the model finish')
        const next = machine()
        next.runnerState!.pid = 2
        rerender(next)
        expect(result.current.text).toBeUndefined()
        rerender({ ...next, metadata: { ...next.metadata!, happyCliVersion: '0.2.10' } })
        expect(result.current.text).toBe('Agent 0.2.10 is now running.')
    })

    it.each(['checking', 'installing'] as const)('ages %s from the last update and stops polling', phase => {
        vi.useFakeTimers()
        const { result, refresh, rerender } = setup(machine(phase, Date.now() - 239_000))
        expect(result.current.verify).toBe(false)
        act(() => vi.advanceTimersByTime(1000))
        expect(result.current.verify).toBe(true)
        expect(result.current.blocked).toBe(true)
        expect(result.current.text).toContain('Refresh the device status')
        rerender(machine(phase, Date.now() + 900_000))
        expect(result.current.verify).toBe(false)
        act(() => vi.advanceTimersByTime(240_000))
        expect(result.current.verify).toBe(true)
        expect(refresh.mock.calls.length).toBeGreaterThan(0)
        expect(refresh.mock.calls.length).toBeLessThanOrEqual(8)
        refresh.mockClear()
        act(() => vi.advanceTimersByTime(600_000))
        expect(refresh).not.toHaveBeenCalled()
    })

    it('pauses in the background and stops when progress disappears', () => {
        vi.useFakeTimers()
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
        const { refresh, rerender } = setup(machine('installing'))
        act(() => vi.advanceTimersByTime(20_000))
        expect(refresh).not.toHaveBeenCalled()
        hidden.mockReturnValue(false)
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        expect(refresh).toHaveBeenCalledTimes(1)
        rerender(machine())
        act(() => vi.advanceTimersByTime(300_000))
        expect(refresh).toHaveBeenCalledTimes(1)
    })

    it('locks both entry points synchronously and aborts if automatic installation wins preflight', async () => {
        const { result, install, client, wrapper, api } = setup(machine())
        const other = renderHook(() => useAgentUpgrade(api, machine()), { wrapper })
        let proceed!: (action: 'install') => void
        const check = new Promise<'install'>(resolve => { proceed = resolve })
        let task!: Promise<void>
        act(() => {
            task = result.current.start(() => check)
            void other.result.current.start()
        })
        expect(result.current.text).toContain('Checking for an Agent update')
        expect(install).not.toHaveBeenCalled()
        client.setQueryData(queryKeys.machines, { machines: [machine('installing')] })
        await act(async () => { proceed('install'); await task })
        expect(install).not.toHaveBeenCalled()
    })

    it('checks status after a lost response rather than sending another install', async () => {
        const { result, install } = setup(machine())
        install.mockRejectedValueOnce(new Error('HTTP 504: timeout'))
        await act(() => result.current.start())
        await waitFor(() => expect(result.current.verify).toBe(true))
        expect(result.current.text).toContain('Refresh the device status')
        expect(result.current.error).toBe(false)
        await act(() => result.current.start())
        expect(install).toHaveBeenCalledTimes(1)
    })

    it.each(['resume', 'idle', 'forced', 'stalled'] as const)('sends the %s mode when chosen', async mode => {
        const { result, install } = setup(machine())
        await act(() => result.current.start(undefined, mode))
        expect(install).toHaveBeenCalledWith('laptop', { mode })
    })

    it('defaults to cutting the stalled turns only', async () => {
        const { result, install } = setup(machine())
        await act(() => result.current.start())
        expect(install).toHaveBeenCalledWith('laptop', { mode: 'stalled' })
    })

    it('keeps a legacy acknowledgement pending through duplicate clicks until registration', async () => {
        const { result, install, rerender } = setup(machine())
        await act(() => result.current.start())
        await waitFor(() => expect(result.current.text).toContain('Waiting for the device'))
        await act(() => result.current.start())
        expect(install).toHaveBeenCalledTimes(1)
        const next = machine()
        next.metadata!.happyCliVersion = '0.2.10'
        rerender(next)
        expect(result.current.text).toContain('0.2.10 is now running')
    })
})
