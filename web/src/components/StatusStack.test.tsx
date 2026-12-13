import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { StatusStack } from '@/components/StatusStack'
import { SyncingBanner } from '@/components/SyncingBanner'
import { ReconnectingBanner } from '@/components/ReconnectingBanner'
import { OfflineBanner } from '@/components/OfflineBanner'
import { VoiceErrorBanner } from '@/components/VoiceErrorBanner'
import { RunnerVersionSkewBanner } from '@/components/RunnerVersionSkewBanner'
import { PwaUpdateBanner } from '@/components/PwaUpdateBanner'
import { STATUS_STACK_ORDER, orderStatusSlots } from '@/lib/statusStack'
import { resetRunnerSkewBannerMemoryForTests } from '@/lib/runnerSkewBannerState'

// Every source is made to be up at once: the stack's job is to lay six sources out in one column without any of them
// positioning itself. The sources' own visibility rules are tested beside each banner; here they are all on so the
// column can be inspected whole.
const state = vi.hoisted(() => ({
    online: false,
    pwaUpdate: true,
    voiceError: 'Microphone unavailable',
    skewed: true,
}))

vi.mock('@/hooks/useOnlineStatus', () => ({
    useOnlineStatus: () => state.online,
}))

vi.mock('@/lib/pwa-update-context', () => ({
    usePwaUpdateContext: () => ({ needRefresh: state.pwaUpdate, reload: () => {} }),
}))

vi.mock('@/lib/voice-context', () => ({
    useVoiceOptional: () => ({
        status: state.voiceError ? 'error' : 'disconnected',
        errorMessage: state.voiceError,
        setStatus: () => {},
    }),
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api: null, token: 't', baseUrl: 'http://localhost' }),
    AppContextProvider: ({ children }: { children: React.ReactNode }) => children,
}))

vi.mock('@/hooks/queries/useMachines', () => ({
    useMachines: () => ({
        machines: state.skewed
            ? [{
                id: 'machine-1',
                namespace: 'default',
                seq: 1,
                createdAt: 0,
                updatedAt: 0,
                active: true,
                activeAt: Date.now(),
                metadata: { host: 'proxmox', platform: 'linux', happyCliVersion: '0.20.0' },
                metadataVersion: 1,
                runnerState: null,
                runnerStateVersion: 0,
            }]
            : [],
    }),
}))

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({ haptic: { impact: () => {}, notification: () => {} } }),
}))

function allSlots() {
    return {
        // Deliberately not in priority order: the stack orders, not the caller.
        'pwa-update': <PwaUpdateBanner />,
        'runner-skew': <RunnerVersionSkewBanner />,
        'voice-error': <VoiceErrorBanner />,
        offline: <OfflineBanner isHubConnected={false} isReconnecting={false} />,
        syncing: <SyncingBanner isSyncing />,
        reconnecting: <ReconnectingBanner isReconnecting reason="transport-error" />,
    }
}

/** The reviewed priority, written out: the lib's constant is compared against this, not the other way round. */
const EXPECTED_KIND_ORDER = [
    'reconnecting',
    'syncing',
    'offline',
    'voice-error',
    'runner-skew',
    'pwa-update',
    // 2026-12-11 audit (B): the toasts, the column's last block instead of a `fixed` layer over it.
    'toast',
]

/** The `data-testid` each source renders. */
const EXPECTED_TESTIDS = [
    'reconnecting-banner',
    'syncing-banner',
    'offline-banner',
    'voice-error-banner',
    'runner-version-skew-banner',
    'pwa-update-banner',
]

function stackChildren(): HTMLElement[] {
    return Array.from(screen.getByTestId('status-stack').children) as HTMLElement[]
}

describe('StatusStack', () => {
    beforeEach(() => {
        state.online = false
        state.pwaUpdate = true
        state.voiceError = 'Microphone unavailable'
        state.skewed = true
        resetRunnerSkewBannerMemoryForTests()
    })

    afterEach(() => {
        cleanup()
    })

    it('lays every source out in the priority order, top to bottom', () => {
        // Sentinels rather than the real banners: two of the six cannot be up together (`SyncingBanner` needs a line
        // that is up, `OfflineBanner` needs one that is not), and this test is about the column's order, not about
        // which of the six happen to be visible.
        render(
            <I18nProvider>
                <StatusStack
                    slots={Object.fromEntries(
                        [...STATUS_STACK_ORDER].reverse().map((kind) => [
                            kind,
                            <div key={kind} data-testid={kind}>{kind}</div>,
                        ]),
                    )}
                >
                    <div data-testid="page">page</div>
                </StatusStack>
            </I18nProvider>,
        )

        expect(stackChildren().map((child) => child.dataset.testid)).toEqual(EXPECTED_KIND_ORDER)
        // The declared order and what the stack draws are the same thing.
        expect(EXPECTED_KIND_ORDER).toEqual([...STATUS_STACK_ORDER])
    })

    it('shows the real sources in that same order', () => {
        // Reconnecting outranks the offline strip (which stands down while it is up), the voice failure outranks the
        // two action cards, and the update card comes last.
        render(
            <I18nProvider>
                <StatusStack slots={allSlots()}>
                    <div data-testid="page">page</div>
                </StatusStack>
            </I18nProvider>,
        )

        expect(stackChildren().map((child) => child.dataset.testid))
            .toEqual(EXPECTED_TESTIDS.filter((testId) => testId !== 'syncing-banner'))
    })

    it('puts the toasts below every banner and above the page', () => {
        // The toasts were the last `fixed top-[calc(env(safe-area-inset-top)+1rem)] z-50` layer in the app: it
        // covered the first line of this column, and no offset of a positioned layer can reserve the space it
        // covers (2026-12-11 audit, B). Here they are a block of the column like the rest, and last in it: a
        // notice that takes itself down must not move the strips the reader is on.
        render(
            <I18nProvider>
                <StatusStack slots={{ ...allSlots(), toast: <div data-testid="toast-block">toast</div> }}>
                    <div data-testid="page">page</div>
                </StatusStack>
            </I18nProvider>,
        )

        expect(stackChildren().map((child) => child.dataset.testid)).toEqual([
            'reconnecting-banner',
            'offline-banner',
            'voice-error-banner',
            'runner-version-skew-banner',
            'pwa-update-banner',
            'toast-block',
        ])
        // Still a block of the column, never a layer over it.
        expect(screen.getByTestId('toast-block').closest('[data-testid="status-stack"]')).not.toBeNull()
    })

    it('drops the slots that are switched off, leaving no block behind', () => {
        state.pwaUpdate = false
        state.voiceError = ''
        state.skewed = false
        state.online = true

        render(
            <I18nProvider>
                <StatusStack
                    slots={{
                        syncing: <SyncingBanner isSyncing />,
                        'pwa-update': <PwaUpdateBanner />,
                        'voice-error': <VoiceErrorBanner />,
                        'runner-skew': <RunnerVersionSkewBanner />,
                        offline: <OfflineBanner isHubConnected isReconnecting={false} />,
                        reconnecting: null,
                    }}
                >
                    <div data-testid="page">page</div>
                </StatusStack>
            </I18nProvider>,
        )

        expect(stackChildren().map((child) => child.dataset.testid)).toEqual(['syncing-banner'])
    })

    it('never lets a block of the column position itself out of it', () => {
        // The whole point: a status that floats cannot reserve its space, so it covers whatever is under it. The five
        // fixed banners did exactly that to the settings header and to each other (2026-12-11 audit, W2).
        render(
            <I18nProvider>
                <StatusStack slots={allSlots()}>
                    <div data-testid="page">page</div>
                </StatusStack>
            </I18nProvider>,
        )

        const stack = screen.getByTestId('status-stack')
        for (const block of Array.from(stack.querySelectorAll('*'))) {
            const classes = block.getAttribute('class') ?? ''
            expect(classes).not.toMatch(/\bfixed\b/)
            expect(classes).not.toMatch(/\babsolute\b/)
            expect(classes).not.toMatch(/\bsticky\b/)
            // No guessed offsets and no stacking order: nothing in the column is layered.
            expect(classes).not.toMatch(/\btop-\[/)
            expect(classes).not.toMatch(/\bz-\[?\d/)
        }
    })

    it('is the only owner of the top safe area, and hands the routes nothing to add twice', () => {
        render(
            <I18nProvider>
                <StatusStack slots={allSlots()}>
                    <div data-testid="page">page</div>
                </StatusStack>
            </I18nProvider>,
        )

        const stack = screen.getByTestId('status-stack')
        // The inset is taken once, here, by whatever the column has above the page.
        expect(stack.className).toContain('pt-[env(safe-area-inset-top)]')
        // …and the routes below are told there is nothing left to reserve.
        const frame = stack.parentElement as HTMLElement
        expect(frame.style.getPropertyValue('--route-safe-area-top')).toBe('0px')
        // The page is outside the column, so it can never be underneath a strip.
        expect(within(frame).getByTestId('page')).toBeInTheDocument()
        expect(stack.contains(screen.getByTestId('page'))).toBe(false)
    })

    it('keeps the column, and the inset it owns, even with nothing to say', () => {
        // An empty column is still the band the route headers used to reserve for themselves: taking the element away
        // would put the status bar back over whichever header renders next.
        render(
            <I18nProvider>
                <StatusStack slots={{}}>
                    <div data-testid="page">page</div>
                </StatusStack>
            </I18nProvider>,
        )

        const stack = screen.getByTestId('status-stack')
        expect(stackChildren()).toEqual([])
        expect(stack.className).toContain('pt-[env(safe-area-inset-top)]')
    })

    it('cannot show two cards of the same source at once', () => {
        // The slots are keyed by source, so a second card of one source has nowhere to go. The regression this locks
        // is the settings page growing its own copy of the update card beside the global one — see the mount scan
        // below, which is what makes that structurally impossible.
        render(
            <I18nProvider>
                <StatusStack slots={allSlots()}>
                    <div data-testid="page">page</div>
                </StatusStack>
            </I18nProvider>,
        )

        for (const testId of stackChildren().map((child) => child.dataset.testid ?? '')) {
            expect(screen.getAllByTestId(testId)).toHaveLength(1)
        }
        // …and the same holds for a source switched on twice by mistake: the slot map has one entry per source, so the
        // second card is not rendered beside the first, it replaces it.
        expect(stackChildren()).toHaveLength(EXPECTED_TESTIDS.length - 1)
    })
})

describe('StatusStack in float mode', () => {
    afterEach(() => {
        cleanup()
    })

    it('floats over the page instead of reserving a band above it', () => {
        // The other half of the placement choice: the reader who would rather have the page stay put accepts a strip
        // over the first few lines. Everything the audit fixed about *blocks* still holds — the column is the only
        // thing that leaves the flow.
        render(
            <I18nProvider>
                <StatusStack mode="float" slots={{ syncing: <SyncingBanner isSyncing /> }}>
                    <div data-testid="page">page</div>
                </StatusStack>
            </I18nProvider>,
        )

        const stack = screen.getByTestId('status-stack')
        const frame = stack.parentElement as HTMLElement

        // Out of flow, so nothing below it moves when a strip appears…
        expect(stack.className).toMatch(/\bfixed\b/)
        expect(stack.className).not.toMatch(/\bshrink-0\b/)
        expect(frame.dataset.statusStackMode).toBe('float')
        // …and with no in-flow band left, the routes take the inset themselves so the notch cannot eat a header.
        expect(frame.style.getPropertyValue('--route-safe-area-top')).toBe('env(safe-area-inset-top)')

        // The blocks themselves are still blocks: a floating column must not become a pile of floating layers.
        for (const child of stackChildren()) {
            expect(child.className).not.toMatch(/\bfixed\b/)
            expect(child.className).not.toMatch(/\babsolute\b/)
            expect(child.className).not.toMatch(/\bsticky\b/)
        }
    })

    it('renders no column at all when there is nothing to say', () => {
        // A `fixed` box that measures nothing is an invisible lid over the top of every route: it would swallow the
        // clicks meant for the page underneath it. Inline keeps its empty band (the route headers reserve it); float
        // has nothing to keep.
        render(
            <I18nProvider>
                <StatusStack mode="float" slots={{}}>
                    <div data-testid="page">page</div>
                </StatusStack>
            </I18nProvider>,
        )

        expect(screen.queryByTestId('status-stack')).toBeNull()
        expect(screen.getByTestId('page')).toBeInTheDocument()
    })

    it('defaults to inline, so a caller that says nothing keeps the audited layout', () => {
        render(
            <I18nProvider>
                <StatusStack slots={{ syncing: <SyncingBanner isSyncing /> }}>
                    <div data-testid="page">page</div>
                </StatusStack>
            </I18nProvider>,
        )

        const stack = screen.getByTestId('status-stack')
        expect(stack.className).toContain('shrink-0')
        expect(stack.className).not.toMatch(/\bfixed\b/)
        expect((stack.parentElement as HTMLElement).style.getPropertyValue('--route-safe-area-top')).toBe('0px')
    })
})

describe('orderStatusSlots', () => {
    it('orders by priority, not by the order the slots were built in', () => {
        expect(orderStatusSlots({
            'pwa-update': 'update',
            offline: 'offline',
            reconnecting: 'reconnecting',
        }).map((entry) => entry.kind)).toEqual(['reconnecting', 'offline', 'pwa-update'])
    })

    it('drops the slots React would render as nothing', () => {
        expect(orderStatusSlots({
            reconnecting: null,
            syncing: undefined,
            offline: false,
            'voice-error': '',
        })).toEqual([])
    })
})

/**
 * The other half of "one card per source": the column can only dedupe what is handed to it, so each banner component
 * has to be mounted in exactly one place. A settings page (or any route) that renders its own copy would sit outside
 * the column — over the header it is on, the very thing this change removes.
 */
describe('status sources are mounted once', () => {
    // vitest runs with `web/` as its root, and this scan is about source layout, not about module identity.
    const SRC = resolve(process.cwd(), 'src')

    function tsxFiles(dir: string): string[] {
        const found: string[] = []
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = `${dir}/${entry.name}`
            if (entry.isDirectory()) {
                found.push(...tsxFiles(path))
            } else if (entry.name.endsWith('.tsx') && !entry.name.includes('.test.')) {
                found.push(path)
            }
        }
        return found
    }

    it('renders each banner from the app shell only', () => {
        const files = tsxFiles(SRC)
        const sources = [
            'SyncingBanner',
            'ReconnectingBanner',
            'OfflineBanner',
            'VoiceErrorBanner',
            'RunnerVersionSkewBanner',
            'PwaUpdateBanner',
        ]

        for (const source of sources) {
            const mounts = files.filter((file) => {
                const name = file.split('/').pop() ?? ''
                // Its own module and the test that drives it are not mounts.
                if (name === `${source}.tsx` || name === `${source}.test.tsx`) return false
                return readFileSync(file, 'utf8').includes(`<${source}`)
            })
            expect(mounts.map((file) => file.slice(SRC.length))).toEqual(['/App.tsx'])
        }
    })
})
