import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode, TextareaHTMLAttributes } from 'react'
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import type { ComposerSendIntent } from '@/lib/messageDelivery'
import { HappyComposer } from './HappyComposer'
import { MODEL_PICKER_SHOW_MORE_VALUE } from './modelOptions'

/**
 * Focused harness for the generic model/effort value buttons and the
 * settings-sheet section order. Reuses the assistant-ui mock strategy from
 * HappyComposer.sendError.test.tsx but keeps ComposerButtons unmocked so the
 * new value buttons are exercised for real.
 */
type FakeAttachment = { id: string; status: { type: 'complete' } }
type MockComposerInputProps = TextareaHTMLAttributes<HTMLTextAreaElement> & {
    asChild?: boolean
    maxRows?: number
    submitOnEnter?: boolean
    cancelOnEscape?: boolean
}
type FakeRuntimeState = {
    composer: { text: string; attachments: FakeAttachment[] }
    thread: { isRunning: boolean; isDisabled: boolean }
}

const runtime = vi.hoisted(() => ({
    snapshot: {
        composer: { text: '', attachments: [] as FakeAttachment[] },
        thread: { isRunning: false, isDisabled: false },
    } as FakeRuntimeState,
    setSnapshot: null as null | ((updater: (current: FakeRuntimeState) => FakeRuntimeState) => void),
    pendingSendIntentRef: { current: 'default' },
    sentIntents: [] as ComposerSendIntent[],
    narrowViewport: false,
    cancelRun: vi.fn(),
}))

vi.mock('@assistant-ui/react', async () => {
    const React = await import('react')
    return {
        useAui: () => ({
            composer: () => ({
                setText: (text: string) => {
                    runtime.setSnapshot!((current) => ({
                        ...current,
                        composer: { ...current.composer, text },
                    }))
                },
                send: () => {
                    const intent = runtime.pendingSendIntentRef?.current ?? 'default'
                    runtime.sentIntents.push(intent as ComposerSendIntent)
                    if (runtime.pendingSendIntentRef) runtime.pendingSendIntentRef.current = 'default'
                    runtime.setSnapshot!((current) => ({
                        ...current,
                        composer: { text: '', attachments: [] },
                    }))
                },
                addAttachment: async () => {},
            }),
            thread: () => ({ cancelRun: runtime.cancelRun }),
        }),
        useAuiState: (selector: (state: typeof runtime.snapshot) => unknown) => selector(runtime.snapshot),
        ComposerPrimitive: {
            Root: ({ children, onSubmit }: { children: ReactNode; onSubmit?: () => void }) => (
                <form onSubmit={onSubmit}>{children}</form>
            ),
            AddAttachment: ({ children }: { children: ReactNode }) => <>{children}</>,
            Input: React.forwardRef<HTMLTextAreaElement, MockComposerInputProps>(
                ({
                    asChild: _asChild,
                    onChange,
                    maxRows: _maxRows,
                    submitOnEnter: _submitOnEnter,
                    cancelOnEscape: _cancelOnEscape,
                    ...props
                }, ref) => (
                    <textarea
                        {...props}
                        ref={ref}
                        value={runtime.snapshot.composer.text}
                        onChange={(event) => {
                            runtime.setSnapshot!((current) => ({
                                ...current,
                                composer: { ...current.composer, text: event.target.value },
                            }))
                        }}
                    />
                ),
            ),
        },
    }
})
vi.mock('@/hooks/useNarrowViewport', () => ({
    useNarrowViewport: () => runtime.narrowViewport,
}))
vi.mock('@/hooks/useComposerDraft', () => ({
    useComposerDraft: () => ({ sessionId: undefined, complete: true, restoredAny: false, hasStoredAttachments: false }),
}))
vi.mock('@/hooks/useComposerEnterBehavior', () => ({ useComposerEnterBehavior: () => ({ composerEnterBehavior: 'send' }) }))
vi.mock('@/hooks/usePlatform', () => ({ usePlatform: () => ({ haptic: { impact: () => {}, notification: () => {} }, isTouch: false }) }))
vi.mock('@/hooks/usePWAInstall', () => ({ usePWAInstall: () => ({ isStandalone: false, isIOS: false }) }))
vi.mock('@/hooks/useActiveWord', () => ({ useActiveWord: () => null }))
vi.mock('@/hooks/useActiveSuggestions', () => ({ useActiveSuggestions: () => [[], -1, () => {}, () => {}, () => {}] }))
vi.mock('@/components/ChatInput/FloatingOverlay', () => ({ FloatingOverlay: ({ children }: { children: ReactNode }) => <>{children}</> }))
vi.mock('@/components/ChatInput/Autocomplete', () => ({ Autocomplete: () => null }))
vi.mock('@/components/AssistantChat/StatusBar', () => ({ StatusBar: () => null }))

function renderComposer(agentFlavor: string, overrides: Partial<Parameters<typeof HappyComposer>[0]> = {}) {
    render(
        <I18nProvider>
            <HappyComposer
                sessionId="composer-test"
                disabled={false}
                agentFlavor={agentFlavor}
                model="claude-sonnet-4"
                effort="high"
                permissionMode="default"
                onModelChange={vi.fn()}
                onEffortChange={vi.fn()}
                onPermissionModeChange={vi.fn()}
                availableModelOptions={[{ value: 'claude-sonnet-4', label: 'Sonnet 4' }]}
                pendingSendIntentRef={runtime.pendingSendIntentRef as { current: ComposerSendIntent }}
                {...overrides}
            />
        </I18nProvider>
    )
}

describe('HappyComposer combined model and thought-strength picker', () => {
    afterEach(() => {
        cleanup()
        runtime.setSnapshot = null
        runtime.narrowViewport = false
        runtime.snapshot.thread.isRunning = false
        runtime.cancelRun.mockClear()
        localStorage.removeItem('berry.fue.v1.rich-composer-mentions')
        runtime.snapshot.thread.isDisabled = false
        runtime.sentIntents = []
    })

    it('shows the combined model + effort trigger and opens the ZCode-style popup', () => {
        const onModelChange = vi.fn()
        const onEffortChange = vi.fn()
        renderComposer('claude', {
            model: 'claude-sonnet-4',
            effort: 'high',
            onModelChange,
            onEffortChange,
            availableModelOptions: [
                { value: 'claude-sonnet-4', label: 'Sonnet 4' },
                { value: 'claude-opus-5-5', label: 'Opus 5.5' },
            ],
        })
        const trigger = screen.getByRole('button', { name: /^Sonnet 4/ })
        expect(trigger).toHaveTextContent('High')
        expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
        fireEvent.click(trigger)
        // The trigger keeps showing the selected model while the popup is open.
        expect(trigger).toHaveTextContent('Sonnet 4')

        const popup = screen.getByTestId('composer-model-popup')
        expect(popup).toBeInTheDocument()
        expect(screen.getByText('Model')).toBeInTheDocument()
        expect(screen.getByTestId('model-picker-filter')).toBeInTheDocument()
        expect(screen.getByRole('slider', { name: 'Thinking strength' })).toBeInTheDocument()
        // The card clips its own overflow; the popover's containing block must be
        // the positioned wrapper around the card, not the card itself, or it
        // renders above the card inside the clipped box and never shows.
        const card = screen.getByTestId('composer-card')
        expect(card.className.split(/\s+/)).not.toContain('relative')
        const containingBlock = popup.parentElement?.closest('.relative')
        expect(containingBlock).not.toBe(card)
        expect(containingBlock?.contains(card)).toBe(true)

        // Real browsers deliver pointerdown before click; the popup must not close
        // itself when an interaction lands inside it.
        fireEvent.pointerDown(screen.getByRole('option', { name: 'Opus 5.5' }))
        expect(screen.getByTestId('composer-model-popup')).toBeInTheDocument()
        // Selecting a model keeps the popup open so the slider stays reachable.
        fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
        expect(onModelChange).toHaveBeenCalledWith('claude-opus-5-5')
        expect(screen.getByTestId('composer-model-popup')).toBeInTheDocument()

        // The slider changes the effort through the same popup.
        fireEvent.change(screen.getByRole('slider', { name: 'Thinking strength' }), { target: { value: '1' } })
        expect(onEffortChange).toHaveBeenCalledWith('low')
        expect(screen.getByTestId('composer-model-popup')).toBeInTheDocument()
    })

    it('shows a pending indicator and disables model rows while a switch is in flight', () => {
        const onModelChange = vi.fn()
        renderComposer('claude', {
            modelChangePending: true,
            onModelChange,
            model: 'claude-sonnet-4',
            effort: 'high',
            availableModelOptions: [
                { value: 'claude-sonnet-4', label: 'Sonnet 4' },
                { value: 'claude-opus-5-5', label: 'Opus 5.5' },
            ],
        })
        const trigger = screen.getByTestId('composer-model-trigger')
        expect(trigger).toHaveAttribute('aria-busy', 'true')
        fireEvent.click(trigger)
        const option = screen.getByRole('option', { name: 'Opus 5.5' })
        expect(option).toBeDisabled()
        fireEvent.click(option)
        expect(onModelChange).not.toHaveBeenCalled()
        expect(screen.getByRole('slider', { name: 'Thinking strength' })).toBeDisabled()
    })

    it('shows the combined trigger on narrow viewports too', () => {
        runtime.narrowViewport = true
        renderComposer('claude')
        const narrowTrigger = screen.getByRole('button', { name: /^Sonnet 4/ })
        expect(narrowTrigger).toBeInTheDocument()
        expect(narrowTrigger).toHaveTextContent('Sonnet 4')
        expect(narrowTrigger).toHaveTextContent('High')
        fireEvent.click(narrowTrigger)
        expect(screen.getByTestId('composer-model-popup')).toBeInTheDocument()
    })

    it('hides the model trigger when the flavor offers no model or effort controls', () => {
        renderComposer('berry', {
            onModelChange: undefined,
            onEffortChange: undefined,
            onPermissionModeChange: undefined,
            availableModelOptions: undefined,
        })
        expect(screen.queryByTestId('composer-model-trigger')).toBeNull()
    })

    it('offers Codex fast mode inside the model popup', () => {
        const onServiceTierChange = vi.fn()
        renderComposer('codex', {
            model: 'gpt-5.5',
            modelReasoningEffort: 'high',
            defaultModelReasoningEffort: 'medium',
            availableModelOptions: [{ value: 'gpt-5.5', label: 'GPT-5.5' }],
            availableModelReasoningEffortOptions: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }],
            onModelReasoningEffortChange: vi.fn(),
            serviceTier: 'fast',
            onServiceTierChange,
        })
        fireEvent.click(screen.getByTestId('composer-model-trigger'))
        expect(screen.getByText('Fast Mode')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Standard' }))
        expect(onServiceTierChange).toHaveBeenCalledWith('standard')
    })

    it('selects Pi models by provider and model id from provider-grouped rows', () => {
        const onModelChange = vi.fn()
        renderComposer('pi', {
            model: 'pi-model',
            effort: 'high',
            onModelChange,
            piModels: [
                { provider: 'pi', modelId: 'pi-model', name: 'Pi model', reasoning: true },
                { provider: 'other', modelId: 'other-model', name: 'Other model', reasoning: true },
            ],
            piSelectedModel: { provider: 'pi', modelId: 'pi-model' },
        })
        fireEvent.click(screen.getByRole('button', { name: /^Pi model/ }))
        fireEvent.click(screen.getByRole('option', { name: 'Other model' }))
        expect(onModelChange).toHaveBeenCalledWith({ provider: 'other', modelId: 'other-model' })
    })

    it('drills Cursor multi-variant bases into a variant list and applies the variant', () => {
        const onModelChange = vi.fn()
        const onModelEffortChange = vi.fn()
        renderComposer('cursor', {
            model: 'composer-2.5-fast',
            effort: 'high',
            selectedModelBase: 'composer-2.5',
            onModelChange,
            onModelEffortChange,
            availableModelOptions: [
                { value: 'composer-2.5', label: 'Composer 2.5' },
                { value: 'composer-2.5-fast', label: 'Composer 2.5 Fast' },
                { value: 'composer-2.5-mini', label: 'Composer 2.5 Mini' },
            ],
            resolveModelVariantsForBase: (base) => base === 'composer-2.5'
                ? [
                    { value: 'composer-2.5-fast', label: 'Composer 2.5 Fast' },
                    { value: 'composer-2.5-mini', label: 'Composer 2.5 Mini' },
                ]
                : [],
        })
        fireEvent.click(screen.getByRole('button', { name: /^Composer 2.5/ }))
        fireEvent.click(screen.getByRole('option', { name: 'Composer 2.5' }))
        expect(onModelChange).toHaveBeenCalledWith('composer-2.5')
        expect(screen.getByTestId('composer-cursor-variant-list')).toBeInTheDocument()
        expect(screen.getByText('← Models')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('option', { name: 'Composer 2.5 Fast' }))
        expect(onModelEffortChange).toHaveBeenCalledWith('composer-2.5-fast')
    })

    it('filters models with the always-visible search and opens the catalog from Show more', () => {
        const onShowMoreModels = vi.fn()
        renderComposer('claude', {
            availableModelOptions: [
                { value: 'claude-sonnet-4', label: 'Sonnet 4' },
                { value: 'claude-opus-5-5', label: 'Opus 5.5' },
                { value: MODEL_PICKER_SHOW_MORE_VALUE, label: 'Show more models…', isMoreRow: true },
            ],
            onShowMoreModels,
        })
        fireEvent.click(screen.getByTestId('composer-model-trigger'))
        fireEvent.change(screen.getByTestId('model-picker-filter'), { target: { value: 'opus' } })
        expect(screen.queryByRole('option', { name: 'Sonnet 4' })).toBeNull()
        expect(screen.getByRole('option', { name: 'Opus 5.5' })).toBeInTheDocument()
        expect(screen.getByRole('option', { name: 'Show more models…' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('option', { name: 'Show more models…' }))
        expect(onShowMoreModels).toHaveBeenCalledTimes(1)
        expect(screen.queryByTestId('composer-model-popup')).toBeNull()
    })

    it('closes the popup with Escape without aborting a running turn', () => {
        runtime.snapshot.thread.isRunning = true
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: /^Sonnet 4/ }))
        expect(screen.getByTestId('composer-model-popup')).toBeInTheDocument()
        fireEvent.keyDown(window, { key: 'Escape' })
        expect(screen.queryByTestId('composer-model-popup')).toBeNull()
        expect(runtime.cancelRun).not.toHaveBeenCalled()
    })

    it('scopes Layer 1 to the active channel flat and exposes counts, reachability, and inline preview in the Layer 2 channel switcher', () => {
        const onModelChange = vi.fn()
        const longOptions = Array.from({ length: 14 }, (_, index) => ({
            value: `model-${index}`,
            label: `Model ${index}`,
            group: index < 12 ? 'Reachable' : 'Folded',
            ...(index >= 12 ? { disabled: true, disabledReason: 'offline' } : {}),
        }))
        longOptions[0] = { ...longOptions[0], value: 'claude-sonnet-4', label: 'Sonnet 4' } as typeof longOptions[0]
        renderComposer('claude', { availableModelOptions: longOptions, onModelChange })
        fireEvent.click(screen.getByTestId('composer-model-trigger'))

        // Layer 1: top bar names active channel + model count; body shows ONLY Reachable's models flat (no Folded accordion clutter).
        const providerHeader = screen.getByTestId('composer-model-provider-header')
        expect(providerHeader).toHaveTextContent('Reachable')
        expect(providerHeader).toHaveTextContent('12 models')
        expect(screen.getByRole('option', { name: 'Model 1' })).toBeInTheDocument()
        expect(screen.queryByRole('option', { name: 'Model 12' })).toBeNull()

        // Layer 2: clicking the top channel bar opens the dedicated channel switcher with model counts & inline expand preview.
        fireEvent.click(providerHeader)
        const providerList = screen.getByTestId('composer-model-provider-list')
        expect(providerList).toBeInTheDocument()
        const expandButtons = screen.getAllByTestId('composer-model-provider-expand')
        expect(expandButtons).toHaveLength(2)
        expect(expandButtons[0]).toHaveTextContent('12 models')
        expect(expandButtons[1]).toHaveTextContent('2 models')

        // Expanding the unreachable channel previews its disabled models inline.
        fireEvent.click(expandButtons[1]!)
        expect(screen.getByText('Model 12').closest('button')).toBeDisabled()

        // Expanding Reachable and clicking a previewed model selects it directly and returns to Layer 1.
        fireEvent.click(expandButtons[0]!)
        fireEvent.click(screen.getByRole('option', { name: 'Model 3' }))
        expect(onModelChange).toHaveBeenCalledWith('model-3')
        expect(screen.queryByTestId('composer-model-provider-list')).toBeNull()
    })

    it('separates same-named channels by sourceId and displays (1) Agent Runtime, (2) Protocol, and (3) Channel name', () => {
        renderComposer('claude', {
            model: 'src_home:gemini-4',
            availableModelOptions: [
                {
                    value: 'src_home:gemini-4',
                    label: 'Gemini 4',
                    group: '模型网关-agy',
                    sourceId: 'src_home',
                    runtimeName: 'Mac Home',
                    protocol: 'google-generative-ai',
                },
                {
                    value: 'src_office:claude-5',
                    label: 'Claude 5',
                    group: '模型网关-agy',
                    sourceId: 'src_office',
                    runtimeName: '办公机',
                    protocol: 'anthropic-messages',
                },
            ],
        })
        fireEvent.click(screen.getByTestId('composer-model-trigger'))
        const header = screen.getByTestId('composer-model-provider-header')
        expect(header).toHaveTextContent('Mac Home')
        expect(header).toHaveTextContent('Gemini')
        expect(header).toHaveTextContent('模型网关-agy')

        fireEvent.click(header)
        const runtimeBadges = screen.getAllByTestId('channel-runtime-badge')
        const protoBadges = screen.getAllByTestId('channel-protocol-badge')
        expect(runtimeBadges.map((el) => el.textContent)).toEqual(['Mac Home', '办公机'])
        expect(protoBadges.map((el) => el.textContent)).toEqual(['Gemini', 'Anthropic'])
    })
})
