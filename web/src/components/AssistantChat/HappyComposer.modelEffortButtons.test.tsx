import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode, TextareaHTMLAttributes } from 'react'
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import type { ComposerSendIntent } from '@/lib/messageDelivery'
import type { ComposerToolbarLayout } from '@/hooks/useComposerToolbarLayout'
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
    toolbarLayout: null as ComposerToolbarLayout | null,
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
vi.mock('@/hooks/useComposerToolbarLayout', async () => {
    const actual = await import('@/hooks/useComposerToolbarLayout')
    return {
        ...actual,
        useComposerToolbarLayout: () => ({ layout: runtime.toolbarLayout ?? actual.DEFAULT_COMPOSER_TOOLBAR_LAYOUT }),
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

describe('HappyComposer generic model/effort value buttons', () => {
    afterEach(() => {
        cleanup()
        runtime.setSnapshot = null
        runtime.narrowViewport = false
        runtime.toolbarLayout = null
        runtime.snapshot.thread.isRunning = false
        runtime.cancelRun.mockClear()
        localStorage.removeItem('berry.fue.v1.rich-composer-mentions')
        runtime.snapshot.thread.isDisabled = false
        runtime.sentIntents = []
    })

    it('shows model and effort value buttons for Claude on wide viewports', () => {
        renderComposer('claude')
        expect(screen.getByRole('button', { name: 'Sonnet 4' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'High' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
    })

    it('shows the AGY model family and its available effort as separate controls', () => {
        const onEffortChange = vi.fn()
        renderComposer('agy', {
            model: 'gemini-4-argon', effort: 'medium',
            availableModelOptions: [{ value: 'gemini-4-argon', label: 'Gemini 4 Argon' }],
            availableEffortOptions: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
            onEffortChange,
        })
        expect(screen.getByRole('button', { name: 'Gemini 4 Argon' })).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'Medium' }))
        expect(screen.queryByRole('button', { name: 'Low' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'High' }))
        expect(onEffortChange).toHaveBeenCalledWith('high')
    })

    it('hides effort for a fixed AGY model even if a stale effort is stored', () => {
        renderComposer('agy', {
            model: 'gpt-oss-120b-medium', effort: 'high',
            availableModelOptions: [{ value: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' }],
            availableEffortOptions: [],
        })
        expect(screen.getByRole('button', { name: 'GPT-OSS 120B (Medium)' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'High' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        expect(screen.queryByText('Effort')).toBeNull()
    })

    it('heads grouped model rows with their group name once', () => {
        renderComposer('claude', {
            model: 'opus',
            availableModelOptions: [
                { value: 'opus', label: 'Opus 5.5' },
                { value: 'claude-opus-4-7', label: 'Opus 4.7', group: 'Other models' },
                { value: 'claude-opus-4-6', label: 'Opus 4.6', group: 'Other models' },
            ],
        })
        fireEvent.click(screen.getByRole('button', { name: 'Opus 5.5' }))
        expect(screen.getAllByText('Other models')).toHaveLength(1)
        expect(screen.getByRole('button', { name: 'Opus 4.7' })).toBeTruthy()
    })

    it('offers only the effort levels the current Claude model accepts', () => {
        renderComposer('claude', { availableEffortOptions: [{ value: 'low' }, { value: 'high' }] })
        fireEvent.click(screen.getByRole('button', { name: 'High' }))
        expect(screen.getByRole('button', { name: 'Low' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Max' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'XHigh' })).toBeNull()
    })

    it('shows only the model button for flavors without effort support', () => {
        renderComposer('codex')
        expect(screen.getByRole('button', { name: 'Sonnet 4' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'High' })).toBeNull()
    })

    it('gives Codex reasoning effort the same Effort button and section as Claude', () => {
        const onModelReasoningEffortChange = vi.fn()
        renderComposer('codex', {
            effort: undefined,
            modelReasoningEffort: 'high',
            onModelReasoningEffortChange
        })
        fireEvent.click(screen.getByRole('button', { name: 'High' }))
        expect(screen.getByText('Effort')).toBeTruthy()
        expect(screen.queryByText('Model')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Low' }))
        expect(onModelReasoningEffortChange).toHaveBeenCalledWith('low')
    })

    it('labels an unset effort as the default effort on every flavor', () => {
        renderComposer('claude', { effort: null })
        expect(screen.getByRole('button', { name: 'Default effort' })).toBeTruthy()
        cleanup()
        renderComposer('codex', { effort: undefined, modelReasoningEffort: null, onModelReasoningEffortChange: vi.fn() })
        expect(screen.getByRole('button', { name: 'Default effort' })).toBeTruthy()
    })

    it('hides value buttons on narrow viewports, keeping settings', () => {
        runtime.narrowViewport = true
        renderComposer('claude')
        expect(screen.queryByRole('button', { name: 'Sonnet 4' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'High' })).toBeNull()
        expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
    })

    it('opens only the Model section from the model button (anchored open)', () => {
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Sonnet 4' }))
        expect(screen.getByText('Model')).toBeTruthy()
        // Anchored open: the other sections stay collapsed.
        expect(screen.queryByText('Permission Mode')).toBeNull()
        expect(screen.queryByText('Effort')).toBeNull()
    })

    it('offers Codex fast mode in the model picker', () => {
        const onServiceTierChange = vi.fn()
        renderComposer('codex', { model: 'gpt-5.6', availableModelOptions: [{ value: 'gpt-5.6', label: 'GPT-5.6' }],
            serviceTier: 'standard', onServiceTierChange })
        fireEvent.click(screen.getByRole('button', { name: 'GPT-5.6' }))
        expect(screen.getByText('Fast Mode')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Fast' }))
        expect(onServiceTierChange).toHaveBeenCalledWith('fast')
    })

    it('toggles Codex fast mode directly from the composer toolbar', () => {
        const onServiceTierChange = vi.fn()
        renderComposer('codex', { serviceTier: 'standard', onServiceTierChange })
        const fast = screen.getByRole('button', { name: 'Fast Mode' })
        expect(fast).toHaveAttribute('aria-pressed', 'false')
        fireEvent.click(fast)
        expect(onServiceTierChange).toHaveBeenCalledWith('fast')
    })

    it('offers the fast toggle on narrow screens and turns fast off', () => {
        runtime.narrowViewport = true
        const onServiceTierChange = vi.fn()
        renderComposer('codex', { serviceTier: 'fast', onServiceTierChange })
        const fast = screen.getByRole('button', { name: 'Fast Mode' })
        expect(fast).toHaveAttribute('aria-pressed', 'true')
        fireEvent.click(fast)
        expect(onServiceTierChange).toHaveBeenCalledWith('standard')
    })

    it('does not show a fast toggle when it is unavailable', () => {
        renderComposer('codex', { onServiceTierChange: undefined })
        expect(screen.queryByRole('button', { name: 'Fast Mode' })).toBeNull()
    })

    it('opens only the Effort section from the effort button (anchored open)', () => {
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'High' }))
        expect(screen.getByText('Effort')).toBeTruthy()
        expect(screen.queryByText('Model')).toBeNull()
        expect(screen.queryByText('Permission Mode')).toBeNull()
    })

    it('switches from the Model to the Effort section without closing the sheet', () => {
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Sonnet 4' }))
        expect(screen.getByText('Model')).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'High' }))
        expect(screen.getByText('Effort')).toBeTruthy()
        expect(screen.queryByText('Model')).toBeNull()
    })

    it('opens the full sheet from the gear with Model before Permission', () => {
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        const model = screen.getByText('Model')
        const permission = screen.getByText('Permission Mode')
        expect(model.compareDocumentPosition(permission) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(screen.getByText('Effort')).toBeTruthy()
    })

    it('expands an anchored sheet to the full sheet when the gear is clicked', () => {
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Sonnet 4' }))
        expect(screen.queryByText('Effort')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        expect(screen.getByText('Model')).toBeTruthy()
        expect(screen.getByText('Effort')).toBeTruthy()
        expect(screen.getByText('Permission Mode')).toBeTruthy()
    })

    it('shows generic value buttons for Pi with the provider-qualified model label', () => {
        renderComposer('pi', {
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
                { provider: 'vertex', modelId: 'gemini-2.5-pro', name: 'Vertex Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
        })
        // Pi uses the same value buttons as every other flavor.
        expect(screen.getByRole('button', { name: 'Gemini 2.5 Pro' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'High' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
    })

    it('opens the settings sheet with provider-grouped model rows for Pi', () => {
        renderComposer('pi', {
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
                { provider: 'vertex', modelId: 'gemini-2.5-pro', name: 'Vertex Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
        })
        fireEvent.click(screen.getByRole('button', { name: 'Gemini 2.5 Pro' }))
        expect(screen.getByText('Model')).toBeTruthy()
        // The value button label and the matching sheet row share the model name.
        expect(screen.getAllByText('Gemini 2.5 Pro').length).toBeGreaterThan(1)
        expect(screen.getByText('Vertex Gemini 2.5 Pro')).toBeTruthy()
        // Anchored open from the model button: the Effort section stays collapsed.
        expect(screen.queryByText('Effort')).toBeNull()
    })

    it('keeps the gear reachable on narrow viewports even when the toolbar layout hides it', () => {
        runtime.narrowViewport = true
        runtime.toolbarLayout = {
            mode: 'left',
            left: ['attachment', 'expand', 'terminal'],
            right: [],
            hidden: ['settings', 'abort'],
        }
        renderComposer('claude')
        // Narrow mode collapses the value buttons into the settings sheet, so the
        // gear must stay visible regardless of the persisted layout.
        expect(screen.queryByRole('button', { name: 'Sonnet 4' })).toBeNull()
        expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
    })

    it('keeps the Pi settings gear live mid-turn on narrow viewports', () => {
        runtime.narrowViewport = true
        runtime.snapshot.thread.isDisabled = true
        renderComposer('pi', {
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
        })
        // Value buttons are collapsed on narrow; the gear is the only trigger and
        // must stay clickable while a Pi turn is running (#1442).
        const gear = screen.getByRole('button', { name: 'Settings' })
        expect(gear).not.toBeDisabled()
        fireEvent.click(gear)
        expect(screen.getByText('Model')).toBeTruthy()
        expect(screen.getByText('Gemini 2.5 Pro')).toBeTruthy()
    })

    it('highlights only the matching provider row when model IDs collide across providers', () => {
        renderComposer('pi', {
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
                { provider: 'vertex', modelId: 'gemini-2.5-pro', name: 'Vertex Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'vertex', modelId: 'gemini-2.5-pro' },
        })
        fireEvent.click(screen.getByRole('button', { name: 'Vertex Gemini 2.5 Pro' }))
        const sheetRow = (name: string) => screen.getAllByText(name)
            .map((el) => el.closest('button'))
            .find((btn) => btn?.className.includes('w-full'))!
        const geminiRow = sheetRow('Gemini 2.5 Pro')
        const vertexRow = sheetRow('Vertex Gemini 2.5 Pro')
        const selectedClass = 'text-[var(--app-link)]'
        expect(geminiRow.querySelector('span')!.className).not.toContain(selectedClass)
        expect(vertexRow.querySelector('span')!.className).toContain(selectedClass)
    })

    it('does not show provider-less model rows when the Pi catalog is empty', () => {
        renderComposer('pi', {
            model: 'gemini-2.5-pro',
            piModels: [],
            piSelectedModel: null,
        })
        // Without a resolved catalog there are no model or effort settings at
        // all: the gear is hidden and no provider-less fallback rows can be
        // reached (selecting one would post a bare model id the Pi runner
        // cannot resolve to a provider).
        expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
        expect(screen.queryByText('Model')).toBeNull()
        expect(screen.queryByText('Default')).toBeNull()
    })

    it('clears Cursor variant drill-down when the sheet is closed through the value button', () => {
        renderComposer('cursor', {
            model: 'composer-2.5-fast',
            selectedModelBase: 'composer-2.5',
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
        // Open from the value button (label resolves to the selected base).
        const valueButton = screen.getByRole('button', { name: 'Composer 2.5' })
        fireEvent.click(valueButton)
        // Drill into the multi-variant base row: the Model section is replaced
        // by the variant sub-list with a back control.
        const baseRow = screen.getAllByRole('button', { name: 'Composer 2.5' })
            .find((btn) => btn.className.includes('w-full'))!
        fireEvent.click(baseRow)
        expect(screen.queryByText('Model')).toBeNull()
        expect(screen.getByText('← Models')).toBeTruthy()
        // Close and reopen through the value button: drill-down must reset to
        // the base model list (same behavior as the gear toggle).
        fireEvent.click(valueButton)
        fireEvent.click(valueButton)
        expect(screen.queryByText('← Models')).toBeNull()
        expect(screen.getByText('Model')).toBeTruthy()
    })

    it('exposes no effort action while the Pi catalog is unresolved mid-turn', () => {
        runtime.snapshot.thread.isDisabled = true
        renderComposer('pi', {
            model: 'gemini-2.5-pro',
            piModels: [],
            piSelectedModel: null,
        })
        // With no resolved catalog entry there is no capability map, so no
        // effort value button and no gear that could open an effort sheet
        // (the old dedicated control was disabled in this state too). The
        // model value button must not render either: a bare session id has no
        // provider and the sheet has no Model section to open.
        expect(screen.queryByRole('button', { name: 'gemini-2.5-pro' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'High' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
    })

    it('clears the Pi thinking level when the selected effort row is clicked again', () => {
        const effortChanges: Array<string | null> = []
        renderComposer('pi', {
            effort: 'high',
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
            onEffortChange: (level) => effortChanges.push(level),
        })
        // Open the sheet from the 'High' value button, then re-click the 'High' row.
        fireEvent.click(screen.getByRole('button', { name: 'High' }))
        const effortRows = screen.getAllByRole('button', { name: 'High' })
        expect(effortRows.length).toBeGreaterThan(1)
        // The sheet renders before the toolbar in the DOM, so the first match is the row.
        fireEvent.click(effortRows[0])
        expect(effortChanges).toEqual([null])
    })

    it('re-evaluates the Pi sheet row disabled state when configuration controls change', () => {
        const common = {
            sessionId: 'composer-test',
            disabled: false,
            agentFlavor: 'pi' as const,
            model: 'gemini-2.5-pro',
            effort: 'high' as const,
            permissionMode: 'default' as const,
            onModelChange: vi.fn(),
            onEffortChange: vi.fn(),
            onPermissionModeChange: vi.fn(),
            piModels: [{ provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true }],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
            pendingSendIntentRef: runtime.pendingSendIntentRef as { current: ComposerSendIntent },
        }
        const { rerender } = render(
            <I18nProvider>
                <HappyComposer {...common} active={true} />
            </I18nProvider>
        )
        // Open the sheet while controls are live.
        fireEvent.click(screen.getByRole('button', { name: 'Gemini 2.5 Pro' }))
        const sheetRow = () => screen.getAllByRole('button', { name: 'Gemini 2.5 Pro' })
            .find((btn) => btn.className.includes('w-full'))!
        expect(sheetRow()).not.toBeDisabled()
        // Inactive session disables configuration controls; the sheet rows must follow.
        rerender(
            <I18nProvider>
                <HappyComposer {...common} active={false} />
            </I18nProvider>
        )
        expect(sheetRow()).toBeDisabled()
    })

    it('maps the default selection (model=null) onto the localized default option label', () => {
        renderComposer('claude', { model: null })
        expect(screen.getByRole('button', { name: 'Default' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Sonnet 4' })).toBeNull()
    })

    it('maps auto/default wire values onto the localized default option label', () => {
        renderComposer('claude', { model: 'auto' })
        expect(screen.getByRole('button', { name: 'Default' })).toBeTruthy()
    })

    it('toggles the settings sheet closed when the model value button is clicked again', () => {
        renderComposer('claude')
        const modelButton = screen.getAllByRole('button', { name: 'Sonnet 4' })[0]
        fireEvent.click(modelButton)
        expect(screen.getByText('Model')).toBeTruthy()
        fireEvent.click(modelButton)
        expect(screen.queryByText('Model')).toBeNull()
    })

    it('toggles the settings sheet closed when the effort value button is clicked again', () => {
        renderComposer('claude')
        const effortButton = screen.getAllByRole('button', { name: 'High' })[0]
        fireEvent.click(effortButton)
        expect(screen.getByText('Effort')).toBeTruthy()
        fireEvent.click(effortButton)
        expect(screen.queryByText('Effort')).toBeNull()
    })
    it('first-use Escape dismisses FUE before settings and never aborts the running turn', () => {
        localStorage.removeItem('berry.fue.v1.rich-composer-mentions')
        runtime.snapshot.thread.isRunning = true
        runtime.cancelRun.mockClear()
        renderComposer('claude')
        expect(screen.getByRole('dialog')).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        fireEvent.keyDown(screen.getByRole('button', { name: 'Settings' }), { key: 'Escape' })
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(screen.getByText('Permission Mode')).toBeTruthy()
        expect(runtime.cancelRun).not.toHaveBeenCalled()
        fireEvent.keyDown(screen.getByRole('button', { name: 'Settings' }), { key: 'Escape' })
        expect(screen.queryByText('Permission Mode')).toBeNull()
        expect(screen.getByRole('button', { name: 'Settings' })).toHaveFocus()
        expect(runtime.cancelRun).not.toHaveBeenCalled()
    })

    it('leaves another modal its Escape while settings are open', () => {
        localStorage.setItem('berry.fue.v1.rich-composer-mentions', '1')
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        const modal = document.createElement('div')
        modal.setAttribute('role', 'dialog')
        modal.setAttribute('aria-modal', 'true')
        document.body.appendChild(modal)
        fireEvent.keyDown(modal, { key: 'Escape' })
        expect(screen.getByText('Permission Mode')).toBeTruthy()
        modal.remove()
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
        expect(screen.queryByText('Permission Mode')).toBeNull()
    })

    it.each(['trigger', 'menu', 'input'])('Escape closes settings from %s without aborting a running turn', origin => {
        localStorage.setItem('berry.fue.v1.rich-composer-mentions', '1')
        runtime.snapshot.thread.isRunning = true
        runtime.cancelRun.mockClear()
        renderComposer('claude')
        const trigger = screen.getByRole('button', { name: 'Settings' })
        trigger.focus()
        fireEvent.click(trigger)
        const target = origin === 'trigger' ? screen.getByRole('button', { name: 'Settings' })
            : origin === 'menu' ? screen.getAllByRole('button', { name: 'Sonnet 4' }).at(-1)!
            : screen.getByRole('textbox')
        target.focus()
        fireEvent.keyDown(target, { key: 'Escape' })
        expect(screen.queryByText('Permission Mode')).toBeNull()
        expect(screen.getByRole('button', { name: 'Settings' })).toHaveFocus()
        expect(runtime.cancelRun).not.toHaveBeenCalled()
        runtime.snapshot.thread.isRunning = false
    })
    it.each(['Sonnet 4', 'High'])('returns focus to the %s settings trigger', label => {
        localStorage.setItem('berry.fue.v1.rich-composer-mentions', '1')
        renderComposer('claude')
        const trigger = screen.getByRole('button', { name: label })
        fireEvent.click(trigger)
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
        expect(trigger).toHaveFocus()
        expect(screen.queryByText(label === 'High' ? 'Effort' : 'Model')).toBeNull()
        expect(runtime.cancelRun).not.toHaveBeenCalled()
    })

    it('keeps settings and input focus during IME Escape', () => {
        localStorage.setItem('berry.fue.v1.rich-composer-mentions', '1')
        runtime.snapshot.thread.isRunning = true
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        const input = screen.getByRole('textbox')
        input.focus()
        fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
        expect(screen.getByText('Permission Mode')).toBeTruthy()
        expect(input).toHaveFocus()
        expect(runtime.cancelRun).not.toHaveBeenCalled()
        fireEvent.keyDown(input, { key: 'Escape' })
        expect(screen.queryByText('Permission Mode')).toBeNull()
    })

})

// Rows of the hub's shared model catalog: grouped by gateway, greyed where the
// machine cannot reach, with "Show more models…" last.
describe('model picker rows from the hub catalog', () => {
    const catalogOptions = [
        { value: null, label: 'Default' },
        { value: 'src_aaaaaaaa:glm-5.4[1m]', label: 'glm-5.4', group: 'Home', isCurrent: true },
        { value: 'src_bbbbbbbb:qwen4-max', label: 'qwen4-max', group: 'Company' },
        { value: 'src_bbbbbbbb:qwen4-ultra', label: 'qwen4-ultra', group: 'Company', disabled: true, disabledReason: "This machine can't connect" },
        { value: MODEL_PICKER_SHOW_MORE_VALUE, label: 'Show more models…', isMoreRow: true },
    ]
    // The value button carries the label of the current row; it opens the picker.
    const openPicker = (label = 'glm-5.4') => fireEvent.click(screen.getByRole('button', { name: label }))
    /** The rows of the open list, in order; the value button shares its name with the current row. */
    const pickerRows = () => screen.getAllByRole('button').filter((button) => button.getAttribute('data-is-more-row') !== null || button.querySelector('.h-4.w-4'))
    const selectedDot = 'h-2 w-2 rounded-full bg-[var(--app-link)]'

    afterEach(() => {
        cleanup()
        runtime.setSnapshot = null
        runtime.narrowViewport = false
        runtime.toolbarLayout = null
        runtime.snapshot.thread.isRunning = false
        runtime.snapshot.thread.isDisabled = false
        runtime.cancelRun.mockClear()
        runtime.sentIntents = []
        localStorage.removeItem('berry.fue.v1.rich-composer-mentions')
    })

    it('heads the rows with their gateway once each', () => {
        renderComposer('claude', { model: 'src_aaaaaaaa:glm-5.4[1m]', availableModelOptions: catalogOptions })
        openPicker()

        expect(screen.getByText('Home')).toBeTruthy()
        expect(screen.getAllByText('Company')).toHaveLength(1)
        expect(pickerRows().map((row) => row.textContent)).toEqual([
            'Default', 'glm-5.4', 'qwen4-max', "qwen4-ultraThis machine can't connect", 'Show more models…',
        ])
    })

    it('greys out a model the machine cannot reach, says why, and does not switch to it', () => {
        const onModelChange = vi.fn()
        renderComposer('claude', { model: 'src_aaaaaaaa:glm-5.4[1m]', availableModelOptions: catalogOptions, onModelChange })
        openPicker()

        const far = screen.getByRole('button', { name: /qwen4-ultra/ })
        expect(far).toBeDisabled()
        expect(far).toHaveAttribute('title', "This machine can't connect")
        expect(far).toHaveTextContent("This machine can't connect")
        fireEvent.click(far)
        expect(onModelChange).not.toHaveBeenCalled()
    })

    it('folds a gateway whose models are all greyed for one reason, says that reason on its name, and opens on it', () => {
        const onModelChange = vi.fn()
        // The company gateway's key is on the company machine, which is away: none of its models can be used, for that one reason.
        const options = [
            { value: null, label: 'Default', isCurrent: true },
            { value: 'src_aaaaaaaa:glm-5.4[1m]', label: 'glm-5.4', group: 'Home' },
            { value: 'src_bbbbbbbb:qwen4-max', label: 'qwen4-max', group: 'Company', disabled: true, disabledReason: 'That machine is offline' },
            { value: 'src_bbbbbbbb:qwen4-ultra', label: 'qwen4-ultra', group: 'Company', disabled: true, disabledReason: 'That machine is offline' },
            { value: MODEL_PICKER_SHOW_MORE_VALUE, label: 'Show more models…', isMoreRow: true },
        ]
        renderComposer('claude', { model: 'src_aaaaaaaa:glm-5.4[1m]', availableModelOptions: options, onModelChange })
        openPicker()

        // Folded to its name, which says why and how many models are under it; the models that can be used stay in sight.
        const folded = screen.getByRole('button', { name: /Company/ })
        expect(folded).toHaveAttribute('aria-expanded', 'false')
        expect(folded).toHaveTextContent('Company')
        expect(folded).toHaveTextContent('That machine is offline · 2')
        expect(screen.queryByRole('button', { name: /qwen4-max/ })).toBeNull()
        expect(pickerRows().map((row) => row.textContent)).toEqual(['Default', 'glm-5.4', 'Show more models…'])

        // The name opens the group: the models are listed, greyed, each with the reason, and none can be switched to.
        fireEvent.click(folded)
        expect(folded).toHaveAttribute('aria-expanded', 'true')
        const far = screen.getByRole('button', { name: /qwen4-max/ })
        expect(far).toBeDisabled()
        fireEvent.click(far)
        expect(onModelChange).not.toHaveBeenCalled()
        expect(pickerRows().map((row) => row.textContent)).toEqual([
            'Default', 'glm-5.4', 'qwen4-maxThat machine is offline', 'qwen4-ultraThat machine is offline', 'Show more models…',
        ])

        // Its name folds it again.
        fireEvent.click(folded)
        expect(screen.queryByRole('button', { name: /qwen4-max/ })).toBeNull()
    })

    it('marks the row the hub says the session is on, when the session names no row of the list', () => {
        renderComposer('claude', { model: 'qwen4-max', availableModelOptions: catalogOptions })
        // The button reads the marked row, not the raw session value.
        openPicker()

        expect(pickerRows()[1]?.innerHTML).toContain(selectedDot)
        expect(pickerRows()[2]?.innerHTML).not.toContain('h-2 w-2')
    })

    it('marks the row whose value the session names', () => {
        renderComposer('claude', { model: 'src_bbbbbbbb:qwen4-max', availableModelOptions: catalogOptions })
        openPicker('qwen4-max')

        expect(pickerRows()[2]?.innerHTML).toContain(selectedDot)
        expect(pickerRows()[1]?.innerHTML).not.toContain('h-2 w-2')
    })

    it('ends with the show-more row, which opens the catalog instead of switching', () => {
        const onModelChange = vi.fn()
        const onShowMoreModels = vi.fn()
        renderComposer('claude', { model: 'src_aaaaaaaa:glm-5.4[1m]', availableModelOptions: catalogOptions, onModelChange, onShowMoreModels })
        openPicker()

        const more = screen.getByRole('button', { name: 'Show more models…' })
        expect(pickerRows().at(-1)).toBe(more)
        fireEvent.click(more)
        expect(onShowMoreModels).toHaveBeenCalledTimes(1)
        expect(onModelChange).not.toHaveBeenCalled()
        // The sheet gives way to the catalog dialog.
        expect(screen.queryByText('Model')).toBeNull()
    })

    it('keeps the sheet open and says nothing when no catalog is there to open', () => {
        renderComposer('claude', { model: 'src_aaaaaaaa:glm-5.4[1m]', availableModelOptions: catalogOptions })
        openPicker()

        fireEvent.click(screen.getByRole('button', { name: 'Show more models…' }))
        expect(screen.getByText('Model')).toBeTruthy()
    })

    // Four gateways with four models each: a long list, as a machine with many dsh routes gives it.
    const gateways = ['One', 'Two', 'Three', 'Four']
    const manyOptions = [
        { value: null, label: 'Default' },
        ...gateways.flatMap((gateway) => [1, 2, 3, 4].map((n) => ({
            value: `berry-${gateway.toLowerCase()}:m-${n}`,
            label: `m-${gateway.toLowerCase()}-${n}`,
            group: `Gateway ${gateway}`,
            ...(gateway === 'Three' && n === 2 ? { isCurrent: true } : {}),
        }))),
        { value: MODEL_PICKER_SHOW_MORE_VALUE, label: 'Show more models…', isMoreRow: true },
    ]
    const gatewayName = (button: HTMLElement) => button.querySelector('span.truncate')?.textContent ?? ''
    const headings = () => screen.getAllByTestId('model-picker-gateway').map(gatewayName)
    const heading = (name: string) => screen.getAllByTestId('model-picker-gateway').find((button) => gatewayName(button) === name)!
    const typeIntoFilter = (text: string) => fireEvent.change(screen.getByTestId('model-picker-filter'), { target: { value: text } })

    it('gives a long list a filter: what is typed leaves the models and gateways that match, and "Show more models…" stays', () => {
        renderComposer('claude', { model: 'berry-three:m-2', availableModelOptions: manyOptions })
        openPicker('m-three-2')

        // Every gateway is headed once, as a name one can click.
        expect(headings()).toEqual(['Gateway One', 'Gateway Two', 'Gateway Three', 'Gateway Four'])

        // A gateway's name: its four models, headed, and nothing of the others.
        typeIntoFilter('TWO')
        expect(headings()).toEqual(['Gateway Two'])
        expect(pickerRows().map((row) => row.textContent)).toEqual(['m-two-1', 'm-two-2', 'm-two-3', 'm-two-4', 'Show more models…'])

        // Part of a model's name: what matches in every gateway.
        typeIntoFilter('-3')
        expect(headings()).toEqual(['Gateway One', 'Gateway Two', 'Gateway Three', 'Gateway Four'])
        expect(pickerRows().map((row) => row.textContent)).toEqual(['m-one-3', 'm-two-3', 'm-three-3', 'm-four-3', 'Show more models…'])

        // Nothing matches: it says so, and the way to the whole catalog stays.
        typeIntoFilter('nothing like this')
        expect(screen.getByTestId('model-picker-filter-empty').textContent).toBe('No model or gateway matches')
        expect(pickerRows().map((row) => row.textContent)).toEqual(['Show more models…'])

        // Cleared: the whole list again, with its first row.
        typeIntoFilter('')
        expect(pickerRows()[0]?.textContent).toBe('Default')
        expect(headings()).toEqual(['Gateway One', 'Gateway Two', 'Gateway Three', 'Gateway Four'])
    })

    it('shows every gateway as a name that says how many models it holds, opens only the one the session is on, and opens and closes a gateway from its name', () => {
        const onModelChange = vi.fn()
        renderComposer('claude', { model: 'berry-three:m-2', availableModelOptions: manyOptions, onModelChange })
        openPicker('m-three-2')

        // Every gateway is on the sheet as a name; only the one the session is on has its models under it.
        expect(headings()).toEqual(['Gateway One', 'Gateway Two', 'Gateway Three', 'Gateway Four'])
        expect(heading('Gateway One')).toHaveAttribute('aria-expanded', 'false')
        expect(heading('Gateway One')).toHaveTextContent('4 models')
        expect(heading('Gateway Three')).toHaveAttribute('aria-expanded', 'true')
        expect(pickerRows().map((row) => row.textContent)).toEqual(['Default', 'm-three-1', 'm-three-2', 'm-three-3', 'm-three-4', 'Show more models…'])

        // A name opens its gateway, beside the one that is open; its name folds it again.
        fireEvent.click(heading('Gateway One'))
        expect(heading('Gateway One')).toHaveAttribute('aria-expanded', 'true')
        expect(pickerRows().map((row) => row.textContent)).toEqual([
            'Default', 'm-one-1', 'm-one-2', 'm-one-3', 'm-one-4',
            'm-three-1', 'm-three-2', 'm-three-3', 'm-three-4',
            'Show more models…',
        ])
        fireEvent.click(heading('Gateway One'))
        expect(screen.queryByRole('button', { name: 'm-one-1' })).toBeNull()

        // While something is typed, a gateway folded to its name shows what matches.
        typeIntoFilter('two-2')
        expect(pickerRows().map((row) => row.textContent)).toEqual(['m-two-2', 'Show more models…'])
        typeIntoFilter('')
        expect(screen.queryByRole('button', { name: 'm-two-1' })).toBeNull()

        // The name of the gateway the session is on folds it too, and opens it again.
        fireEvent.click(heading('Gateway Three'))
        expect(screen.queryByRole('button', { name: 'm-three-1' })).toBeNull()
        fireEvent.click(heading('Gateway Three'))
        expect(screen.getByRole('button', { name: 'm-three-1' })).toBeTruthy()
        // A name is no model: clicking it switches nothing.
        expect(onModelChange).not.toHaveBeenCalled()
    })

    it('opens the gateway whose row the session names when two gateways offer a model of the same name and the hub marks both', () => {
        // "m-one-2" and "m-four-2" are the same model on two gateways: the hub marks each row the session could be on.
        const options = manyOptions.map((option) => ({ ...option, isCurrent: option.label === 'm-one-2' || option.label === 'm-four-2' }))
        renderComposer('claude', { model: 'berry-four:m-2', availableModelOptions: options })
        openPicker('m-four-2')

        expect(heading('Gateway One')).toHaveAttribute('aria-expanded', 'false')
        expect(heading('Gateway Four')).toHaveAttribute('aria-expanded', 'true')
        expect(screen.queryByRole('button', { name: 'm-one-2' })).toBeNull()
        // Only the row the session is on is the selected one.
        expect(pickerRows().map((row) => row.textContent)).toEqual(['Default', 'm-four-1', 'm-four-2', 'm-four-3', 'm-four-4', 'Show more models…'])
        expect(pickerRows().filter((row) => row.innerHTML.includes(selectedDot)).map((row) => row.textContent)).toEqual(['m-four-2'])
    })

    it('gives a short list no filter and plain headings', () => {
        renderComposer('claude', { model: 'src_aaaaaaaa:glm-5.4[1m]', availableModelOptions: catalogOptions })
        openPicker()

        expect(screen.queryByTestId('model-picker-filter')).toBeNull()
        expect(screen.queryByTestId('model-picker-gateway')).toBeNull()
        expect(screen.getByText('Home')).toBeTruthy()
    })

    it('starts a long list over each time the sheet opens: nothing typed, only the gateway the session is on open', () => {
        renderComposer('claude', { model: 'berry-three:m-2', availableModelOptions: manyOptions })
        openPicker('m-three-2')
        typeIntoFilter('four')
        fireEvent.click(heading('Gateway Four'))
        expect(heading('Gateway Four')).toHaveAttribute('aria-expanded', 'true')

        // Closed by its own value button, and opened again.
        fireEvent.click(screen.getAllByRole('button', { name: 'm-three-2' }).at(-1)!)
        expect(screen.queryByTestId('model-picker-filter')).toBeNull()
        openPicker('m-three-2')
        expect((screen.getByTestId('model-picker-filter') as HTMLInputElement).value).toBe('')
        expect(headings()).toEqual(['Gateway One', 'Gateway Two', 'Gateway Three', 'Gateway Four'])
        expect(heading('Gateway Four')).toHaveAttribute('aria-expanded', 'false')
        expect(heading('Gateway Three')).toHaveAttribute('aria-expanded', 'true')
        expect(pickerRows().map((row) => row.textContent)).toEqual(['Default', 'm-three-1', 'm-three-2', 'm-three-3', 'm-three-4', 'Show more models…'])
    })
})
