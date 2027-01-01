import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentQuotaBucket, AgentQuotasResponse } from '@berry/protocol/apiTypes'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import {
    formatContextCapacitySummary,
    formatQuotaResetTime,
    quotaBucketRemainingPercent,
} from '@/lib/contextUsage'
import { ContextUsageButton } from './ContextUsagePopover'

const getMachineAgentQuotasMock = vi.fn<
    (machineId: string, refresh?: boolean, options?: { signal?: AbortSignal }) => Promise<AgentQuotasResponse>
>()

const api = { getMachineAgentQuotas: getMachineAgentQuotasMock } as unknown as ApiClient

function quotaBucket(overrides: Partial<AgentQuotaBucket> & Pick<AgentQuotaBucket, 'id'>): AgentQuotaBucket {
    return {
        label: overrides.id,
        group: null,
        window: null,
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: null,
        ...overrides,
    }
}

function quotaResponse(buckets: AgentQuotaBucket[], agent: 'claude' | 'agy' = 'claude'): AgentQuotasResponse {
    return {
        fetchedAt: 0,
        accounts: [
            {
                agent,
                available: true,
                status: 'ok',
                buckets,
                updatedAt: 0,
            },
        ],
    }
}

type HarnessProps = {
    initialOpen?: boolean
    queryClient?: QueryClient
    api?: ApiClient | null
    machineId?: string | null
    agentFlavor?: string | null
    contextSize?: number
    contextWindow?: number | null
    contextCacheRead?: number | null
    contextInputTokens?: number | null
    contextCacheCreation?: number | null
}

function ContextHarness(props: HarnessProps) {
    const [open, setOpen] = useState(props.initialOpen ?? false)
    const content = (
        <ContextUsageButton
            open={open}
            onOpenChange={setOpen}
            triggerRef={{ current: null }}
            api={props.api ?? undefined}
            machineId={props.machineId}
            agentFlavor={props.agentFlavor}
            contextSize={props.contextSize === undefined ? 337000 : props.contextSize}
            contextWindow={props.contextWindow === undefined ? 500000 : props.contextWindow}
            contextCacheRead={props.contextCacheRead === undefined ? 330000 : props.contextCacheRead}
            contextInputTokens={props.contextInputTokens === undefined ? 5000 : props.contextInputTokens}
            contextCacheCreation={props.contextCacheCreation === undefined ? 2000 : props.contextCacheCreation}
        />
    )
    return (
        <I18nProvider>
            {props.queryClient
                ? <QueryClientProvider client={props.queryClient}>{content}</QueryClientProvider>
                : content}
        </I18nProvider>
    )
}

function renderContext(overrides: Partial<HarnessProps> = {}) {
    return render(<ContextHarness {...overrides} />)
}

function renderWithQuota(overrides: Partial<HarnessProps> = {}) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return {
        queryClient,
        ...render(
            <ContextHarness
                api={api}
                machineId="machine-1"
                agentFlavor="claude"
                initialOpen
                queryClient={queryClient}
                {...overrides}
            />
        ),
    }
}

function fireTouchPointerDown(element: Element) {
    const event = new Event('pointerdown', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'pointerType', { value: 'touch' })
    fireEvent(element, event)
}

/** jsdom has no PointerEvent, so relatedTarget/pointerType must be attached by hand. */
function firePointerOut(element: Element, relatedTarget: EventTarget | null) {
    const event = new Event('pointerout', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'relatedTarget', { value: relatedTarget })
    Object.defineProperty(event, 'pointerType', { value: 'mouse' })
    fireEvent(element, event)
}

beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('berry-lang', 'en')
    getMachineAgentQuotasMock.mockReset()
})

afterEach(() => {
    cleanup()
})

describe('ContextUsagePopover helpers', () => {
    it('formats the capacity summary with compact units and one-decimal percent', () => {
        expect(formatContextCapacitySummary(337000, 500000, 'en')).toBe('337K/500K (67.4%)')
        expect(formatContextCapacitySummary(337000, 500000, 'zh-CN')).toBe('33.7万/50万 (67.4%)')
    })

    it('prefers remainingPercent and falls back to 100 - usedPercent', () => {
        expect(quotaBucketRemainingPercent({ usedPercent: 12, remainingPercent: 88 })).toBe(88)
        expect(quotaBucketRemainingPercent({
            usedPercent: 12,
            remainingPercent: undefined as unknown as number,
        })).toBe(88)
        expect(quotaBucketRemainingPercent({ usedPercent: 150, remainingPercent: undefined as unknown as number })).toBe(0)
        expect(quotaBucketRemainingPercent({ usedPercent: -5, remainingPercent: 140 })).toBe(100)
    })

    it('keys reset-time formatting off the bucket window, not the time to reset', () => {
        const now = Date.UTC(2027, 0, 10, 12, 0, 0)
        const farFuture = now + 3 * 24 * 60 * 60 * 1000
        const soon = now + 2 * 60 * 60 * 1000
        const clock = (ms: number) => new Intl.DateTimeFormat('en', {
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        }).format(new Date(ms))
        const day = (ms: number) => new Intl.DateTimeFormat('en', {
            month: 'short', day: 'numeric',
        }).format(new Date(ms))
        // An hour window shows HH:mm even when the reset is days away.
        expect(formatQuotaResetTime(farFuture, '5h', 'en', now)).toBe(clock(farFuture))
        // A weekly window shows the date even when the reset is only hours away.
        expect(formatQuotaResetTime(soon, 'weekly', 'en', now)).toBe(day(soon))
        // Unknown window keeps the <24h heuristic.
        expect(formatQuotaResetTime(soon, null, 'en', now)).toBe(clock(soon))
        expect(formatQuotaResetTime(farFuture, undefined, 'en', now)).toBe(day(farFuture))
        expect(formatQuotaResetTime(null, '5h', 'en', now)).toBeNull()
        expect(formatQuotaResetTime('not-a-date', '5h', 'en', now)).toBeNull()
    })
})

describe('ContextUsageButton', () => {
    it('shows the capacity section and the latest-request composition breakdown', () => {
        renderContext()
        fireEvent.click(screen.getByTestId('chat-context-usage-trigger'))
        const popup = screen.getByTestId('composer-context-popup')
        expect(popup).toHaveTextContent('Context window')
        expect(screen.getByTestId('context-usage-summary')).toHaveTextContent('337K/500K (67.4%)')
        expect(screen.getByTestId('context-capacity-progress')).toHaveStyle({ width: '67.4%' })
        expect(screen.getByTestId('context-composition')).toBeInTheDocument()
        expect(screen.getByTestId('context-composition-cacheRead')).toHaveTextContent('330K')
        expect(screen.getByTestId('context-composition-cacheRead')).toHaveTextContent('97.9%')
        expect(screen.getByTestId('context-composition-cacheCreation')).toHaveTextContent('2K')
        expect(screen.getByTestId('context-composition-input')).toHaveTextContent('5K')
        expect(screen.getByTestId('context-cache-hit-rate')).toHaveTextContent('Cache hit rate')
        expect(screen.getByTestId('context-cache-hit-rate')).toHaveTextContent('97.9%')
        // Trigger carries the full readable numbers for screen readers/tooltips.
        const trigger = screen.getByTestId('chat-context-usage-trigger')
        expect(trigger).toHaveAttribute('aria-label', 'Context used 337,000 / 500,000 tokens')
        expect(trigger).toHaveAttribute('title', 'Context used 337,000 / 500,000 tokens')
    })

    it('omits the breakdown when no request composition tokens were reported', () => {
        renderContext({ contextCacheRead: 0, contextCacheCreation: 0, contextInputTokens: 0 })
        fireEvent.click(screen.getByTestId('chat-context-usage-trigger'))
        expect(screen.getByTestId('context-capacity-section')).toBeInTheDocument()
        expect(screen.queryByTestId('context-composition')).toBeNull()
        expect(screen.queryByTestId('context-cache-hit-rate')).toBeNull()
    })

    it('hides the capacity section when used is zero but still renders quota buckets', async () => {
        getMachineAgentQuotasMock.mockResolvedValue(quotaResponse([
            quotaBucket({ id: 'claude-five_hour', window: '5h', usedPercent: 12, remainingPercent: 88 }),
        ]))
        renderWithQuota({ contextSize: 0, contextWindow: 0 })
        expect(await screen.findByTestId('context-quota-section')).toBeInTheDocument()
        expect(screen.queryByTestId('context-capacity-section')).toBeNull()
        const trigger = screen.getByTestId('chat-context-usage-trigger')
        expect(trigger).toHaveAttribute('aria-label', 'Remaining quota')
        expect(screen.getByTestId('context-quota-value-claude-five_hour')).toHaveTextContent('88%')
    })

    it('hides the capacity section when the window is unknown', async () => {
        getMachineAgentQuotasMock.mockResolvedValue(quotaResponse([
            quotaBucket({ id: 'agy-five_hour', window: '5h', usedPercent: 12, remainingPercent: 88 }),
        ], 'agy'))
        // `agy` resolves no context-window heuristic; its account still has quotas.
        renderWithQuota({ agentFlavor: 'agy', contextSize: 12000, contextWindow: null })
        expect(await screen.findByTestId('context-quota-section')).toBeInTheDocument()
        expect(screen.queryByTestId('context-capacity-section')).toBeNull()
    })

    it('renders the real 5h and weekly buckets with remaining share and window-driven reset time', async () => {
        const now = Date.now()
        const hourWindowReset = now + 3 * 24 * 60 * 60 * 1000
        const weeklyReset = now + 2 * 60 * 60 * 1000
        getMachineAgentQuotasMock.mockResolvedValue(quotaResponse([
            quotaBucket({
                id: 'claude-five_hour',
                window: '5h',
                usedPercent: 12,
                // A missing remainingPercent falls back to 100 - usedPercent.
                remainingPercent: undefined as unknown as number,
                resetsAt: hourWindowReset,
            }),
            quotaBucket({
                id: 'claude-seven_day',
                window: 'weekly',
                usedPercent: 41,
                remainingPercent: 59,
                resetsAt: weeklyReset,
            }),
        ]))
        renderWithQuota()
        expect(await screen.findByTestId('context-quota-section')).toBeInTheDocument()
        expect(screen.getByTestId('context-quota-grid').className).toContain('grid-cols-2')
        expect(screen.getByText('5 hours')).toBeInTheDocument()
        expect(screen.getByText('Weekly')).toBeInTheDocument()
        expect(screen.getByTestId('context-quota-value-claude-five_hour')).toHaveTextContent('88%')
        expect(screen.getByTestId('context-quota-value-claude-seven_day')).toHaveTextContent('59%')
        expect(screen.getByTestId('context-quota-bar-claude-five_hour')).toHaveStyle({ width: '88%' })
        expect(screen.getByTestId('context-quota-bar-claude-seven_day')).toHaveStyle({ width: '59%' })
        const clock = new Intl.DateTimeFormat('en', {
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        }).format(new Date(hourWindowReset))
        const day = new Intl.DateTimeFormat('en', {
            month: 'short', day: 'numeric',
        }).format(new Date(weeklyReset))
        expect(screen.getByTestId('context-quota-reset-claude-five_hour')).toHaveTextContent(clock)
        expect(screen.getByTestId('context-quota-reset-claude-seven_day')).toHaveTextContent(day)
        // The value is never the shrinking element; only the reset time truncates.
        expect(screen.getByTestId('context-quota-value-claude-five_hour').className).toContain('shrink-0')
        expect(screen.getByTestId('context-quota-reset-claude-five_hour').className).toContain('truncate')
        // Queries the shared machine-scoped endpoint.
        expect(getMachineAgentQuotasMock).toHaveBeenCalledWith('machine-1', undefined, { signal: expect.any(AbortSignal) })
    })

    it('uses a single-column grid when only one quota bucket is reported', async () => {
        getMachineAgentQuotasMock.mockResolvedValue(quotaResponse([
            quotaBucket({ id: 'claude-seven_day', window: 'weekly', usedPercent: 40, remainingPercent: 60 }),
        ]))
        renderWithQuota()
        expect(await screen.findByTestId('context-quota-section')).toBeInTheDocument()
        expect(screen.getByTestId('context-quota-grid').className).toContain('grid-cols-1')
        expect(screen.queryByText('5 hours')).toBeNull()
        expect(screen.getByText('Weekly')).toBeInTheDocument()
    })

    it('hides the quota section when the initial quota fetch fails but keeps capacity', async () => {
        getMachineAgentQuotasMock.mockRejectedValue(new Error('Runner offline'))
        renderWithQuota()
        await waitFor(() => expect(getMachineAgentQuotasMock).toHaveBeenCalled())
        expect(screen.getByTestId('context-capacity-section')).toBeInTheDocument()
        expect(screen.queryByTestId('context-quota-section')).toBeNull()
    })

    it('keeps the stale quota snapshot when a background refetch fails', async () => {
        getMachineAgentQuotasMock.mockResolvedValueOnce(quotaResponse([
            quotaBucket({ id: 'claude-five_hour', window: '5h', usedPercent: 12, remainingPercent: 88 }),
        ]))
        const { queryClient } = renderWithQuota()
        expect(await screen.findByTestId('context-quota-claude-five_hour')).toBeInTheDocument()

        getMachineAgentQuotasMock.mockRejectedValueOnce(new Error('Runner offline'))
        await act(async () => {
            await queryClient.refetchQueries()
        })
        expect(screen.getByTestId('context-quota-claude-five_hour')).toHaveTextContent('88%')
    })

    it('drops the previous machine quota when machineId changes and shows the new one', async () => {
        const first = quotaResponse([
            quotaBucket({ id: 'claude-five_hour', window: '5h', usedPercent: 12, remainingPercent: 88 }),
        ])
        const second = quotaResponse([
            quotaBucket({ id: 'claude-five_hour', window: '5h', usedPercent: 70, remainingPercent: 30 }),
        ])
        let resolveSecond: ((response: AgentQuotasResponse) => void) | null = null
        getMachineAgentQuotasMock.mockImplementation((machineId) => {
            if (machineId === 'machine-1') return Promise.resolve(first)
            return new Promise<AgentQuotasResponse>((resolve) => { resolveSecond = resolve })
        })
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        const view = render(
            <ContextHarness
                api={api}
                machineId="machine-1"
                agentFlavor="claude"
                initialOpen
                queryClient={queryClient}
            />
        )
        expect(await screen.findByTestId('context-quota-claude-five_hour')).toHaveTextContent('88%')

        view.rerender(
            <ContextHarness
                api={api}
                machineId="machine-2"
                agentFlavor="claude"
                initialOpen
                queryClient={queryClient}
            />
        )
        // The new machine's query is still pending: the old machine's snapshot
        // must not linger in the popover.
        expect(screen.queryByTestId('context-quota-section')).toBeNull()

        await act(async () => {
            resolveSecond?.(second)
        })
        await waitFor(() => {
            expect(screen.getByTestId('context-quota-claude-five_hour')).toHaveTextContent('30%')
        })
    })

    it('keeps hook order when context arrives after the first empty render', () => {
        const base = {
            open: false,
            onOpenChange: () => {},
            triggerRef: { current: null },
            api: undefined,
        }
        const { rerender } = render(
            <I18nProvider>
                <ContextUsageButton {...base} contextSize={0} contextWindow={0} />
            </I18nProvider>
        )
        expect(screen.queryByTestId('chat-context-usage-trigger')).toBeNull()
        // A hook first seen after the early return used to throw "Rendered more
        // hooks than during the previous render" into the route error boundary.
        rerender(
            <I18nProvider>
                <ContextUsageButton
                    {...base}
                    contextSize={337000}
                    contextWindow={500000}
                    contextCacheRead={330000}
                    contextInputTokens={5000}
                    contextCacheCreation={2000}
                />
            </I18nProvider>
        )
        expect(screen.getByTestId('chat-context-usage-trigger')).toBeInTheDocument()
    })
})

describe('ContextUsageButton trigger interaction', () => {
    const trigger = () => screen.getByTestId('chat-context-usage-trigger')
    const popup = () => screen.queryByTestId('composer-context-popup')

    it('opens on desktop hover and closes after a short delay when the pointer leaves', async () => {
        renderContext()
        fireEvent.pointerOver(trigger())
        expect(popup()).toBeInTheDocument()
        firePointerOut(trigger(), document.body)
        expect(popup()).toBeInTheDocument()
        await waitFor(() => expect(popup()).toBeNull(), { timeout: 800 })
    })

    it('keeps the popover open while the pointer moves from the trigger into the content', async () => {
        renderContext()
        fireEvent.pointerOver(trigger())
        const content = popup()!
        const body = screen.getByTestId('context-popover-body')
        expect(content).toBeInTheDocument()
        firePointerOut(trigger(), body)
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 220))
        })
        expect(popup()).toBeInTheDocument()
        // Leaving the content does close it after the delay.
        firePointerOut(body, document.body)
        await waitFor(() => expect(popup()).toBeNull(), { timeout: 800 })
    })

    it('opens on keyboard focus', () => {
        renderContext()
        fireEvent.focus(trigger())
        expect(popup()).toBeInTheDocument()
    })

    it('click toggles the popover and clicking inside does not close it', () => {
        renderContext()
        fireEvent.click(trigger())
        expect(popup()).toBeInTheDocument()
        fireEvent.click(trigger())
        expect(popup()).toBeNull()

        fireEvent.click(trigger())
        const content = popup()!
        fireEvent.pointerDown(content)
        fireEvent.click(content)
        expect(popup()).toBeInTheDocument()
    })

    it('touch pointerdown opens immediately and its synthesized click does not close it', () => {
        renderContext()
        fireTouchPointerDown(trigger())
        expect(popup()).toBeInTheDocument()
        // The click that follows the touch pointerdown must not toggle it shut.
        fireEvent.click(trigger())
        expect(popup()).toBeInTheDocument()
        // A later deliberate click still toggles.
        fireEvent.click(trigger())
        expect(popup()).toBeNull()
    })
})
