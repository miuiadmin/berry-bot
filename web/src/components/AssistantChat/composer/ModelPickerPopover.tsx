import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import type { PiModelSummary } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { CheckIcon, LoaderIcon } from '@/components/icons'
import { ChevronDownIcon } from '@/components/z/icons'
import { ChevronRightIcon, SearchIcon } from '@/components/ToolCard/icons'
import { RollingToolbarLabel } from '@/components/ui/z/RollingToolbarLabel'
import { ComposerPopover } from './ComposerPopover'
import { ThoughtSlider, type ThoughtSliderOption } from './ThoughtSlider'
import type { UnreachableGroup } from '../modelOptions'

export type ModelPickerOption = {
    value: string | null
    label: string
    group?: string
    sourceId?: string
    /** Agent Runtime machine serving this option's channel (P10). */
    sourceRuntime?: string
    /** Upstream protocol of this option's channel (P10). */
    sourceProtocol?: string
    disabled?: boolean
    disabledReason?: string
    isCurrent?: boolean
    isMoreRow?: boolean
    supportsVision?: boolean
}

export type ModelPickerEffortConfig = {
    options: readonly ThoughtSliderOption[]
    value: string | null | undefined
    disabled: boolean
    onChange: (value: string | null) => void
}

export type ModelPickerFastConfig = {
    value: string | null | undefined
    options: readonly { value: string; label: string }[]
    onChange: (value: string) => void
}

const ALL_PROVIDERS = '__all_providers__'

type ProviderEntry = {
    id: string
    label: string
    runtime?: string
    protocol?: string
}

function pickGroupLabel(group: { provider?: string; label?: string }): string {
    return (group.label ?? group.provider ?? '').trim()
}

/**
 * ZCode-style combined model + thought-strength popover and its trigger.
 * Presentation is rebuilt (provider row, always-on search, right-side check,
 * discrete gradient slider); selection logic is fed entirely by the existing
 * Berry model/effort options so all 14 flavors keep their own behavior.
 */
export function ModelPickerPopover(props: {
    open: boolean
    onOpenChange: (open: boolean) => void
    triggerRef: RefObject<HTMLButtonElement | null>
    showTrigger: boolean
    /** A model switch is in flight: spinner after the label, rows stay disabled. */
    pending?: boolean
    disabled: boolean
    hasSelectedModel: boolean
    modelLabel?: string | null
    effortLabel?: string | null
    shortcutHint?: string | null
    agentFlavor?: string | null
    modelOptions: readonly ModelPickerOption[]
    shownModelOptions: readonly ModelPickerOption[]
    modelFilter: string
    onModelFilterChange: (value: string) => void
    filteringModels: boolean
    modelListIsLong: boolean
    currentModelGateway?: string | null
    foldGatewaysByDefault: boolean
    gatewaysClosed: ReadonlySet<string>
    gatewaysOpened: ReadonlySet<string>
    unfoldedModelGroups: ReadonlySet<string>
    setUnfoldedModelGroups: (updater: (current: ReadonlySet<string>) => ReadonlySet<string>) => void
    toggleGateway: (group: string, open: boolean) => void
    unreachableGroups: ReadonlyMap<string, UnreachableGroup>
    modelListSizes: ReadonlyMap<string, number>
    selectedModelBase?: string | null
    selectedModelVariant?: string | null
    model?: string | null
    onSelectModel: (value: string | null) => void
    piModelGroups?: ReadonlyArray<{ provider: string; label?: string; models: readonly PiModelSummary[] }> | null
    piSelectedModel?: { provider: string; modelId: string } | null
    onSelectPiModel: (provider: string, modelId: string) => void
    cursorVariantDrillDownActive: boolean
    cursorDrillDownBase?: string | null
    cursorVariantOptions?: readonly { value: string | null; label: string }[]
    cursorVariantSelectedValue?: string | null
    cursorVariantDrillDownDefaultVariant?: string | null
    onSelectCursorVariant?: (value: string | null) => void
    onCursorBack?: () => void
    onShowMoreModels?: () => void
    effort?: ModelPickerEffortConfig | null
    fast?: ModelPickerFastConfig | null
}) {
    const { t } = useTranslation()
    const localTriggerRef = useRef<HTMLButtonElement | null>(null)
    const panelContentRef = useRef<HTMLDivElement>(null)
    const searchInputRef = useRef<HTMLInputElement>(null)
    const [providerView, setProviderView] = useState(false)
    const [activeProvider, setActiveProvider] = useState<string | null>(null)
    const [expandedProvider, setExpandedProvider] = useState<string | null>(null)
    const [lockedWidth, setLockedWidth] = useState<number | null>(null)

    useEffect(() => {
        if (!props.open) {
            setProviderView(false)
            setActiveProvider(null)
            setExpandedProvider(null)
            setLockedWidth(null)
            return
        }
        const trigger = localTriggerRef.current
        if (trigger) setLockedWidth(Math.max(trigger.offsetWidth, 128))
        if (typeof window !== 'undefined' && window.matchMedia?.('(pointer: fine)').matches) {
            const id = window.setTimeout(() => searchInputRef.current?.focus(), 0)
            return () => window.clearTimeout(id)
        }
        return undefined
    }, [props.open])

    const providers = useMemo<ProviderEntry[]>(() => {
        if (props.agentFlavor === 'pi') {
            return (props.piModelGroups ?? []).map((group) => {
                const meta = group.models.find((model) => model.sourceRuntime || model.sourceProtocol)
                return {
                    id: group.provider,
                    label: pickGroupLabel(group) || group.provider,
                    runtime: meta?.sourceRuntime,
                    protocol: meta?.sourceProtocol,
                }
            })
        }
        const seen = new Set<string>()
        const list: ProviderEntry[] = []
        for (const option of props.modelOptions) {
            if (option.isMoreRow || !option.group || seen.has(option.group)) continue
            seen.add(option.group)
            const meta = props.modelOptions.find(
                (candidate) => candidate.group === option.group && (candidate.sourceRuntime || candidate.sourceProtocol)
            )
            list.push({
                id: option.group,
                label: option.group,
                runtime: meta?.sourceRuntime,
                protocol: meta?.sourceProtocol,
            })
        }
        return list
    }, [props.agentFlavor, props.modelOptions, props.piModelGroups])

    const selectedOption = props.modelOptions.find((option) => {
        if (option.isMoreRow) return false
        if (props.selectedModelBase !== undefined) return option.value === props.selectedModelBase
        return option.value === (props.model ?? null) || (option.isCurrent === true && option.value != null)
    })
    const piSelectedProviderLabel = props.agentFlavor === 'pi' && props.piSelectedModel
        ? (providers.find((provider) => provider.id === props.piSelectedModel?.provider)?.label ?? props.piSelectedModel.provider)
        : null
    const selectedProviderEntry = providers.find((provider) => provider.id === selectedOption?.group)
        ?? (props.agentFlavor === 'pi' && props.piSelectedModel
            ? providers.find((provider) => provider.id === props.piSelectedModel?.provider)
            : undefined)
        ?? providers.find((provider) => provider.id === props.currentModelGateway)
        ?? providers[0]
    const activeEntry = activeProvider === ALL_PROVIDERS
        ? undefined
        : (providers.find((provider) => provider.id === activeProvider) ?? (activeProvider ? null : selectedProviderEntry))
    const currentProvider = activeProvider === ALL_PROVIDERS
        ? t('composer.model.allProviders')
        : (activeEntry?.label
            ?? piSelectedProviderLabel
            ?? selectedProviderEntry?.label
            ?? providers[0]?.label
            ?? null)
    // Models of the channel on screen (popup first screen): the active one,
    // else the one the session is on; `ALL_PROVIDERS` shows every channel.
    const scopeChannel = activeProvider === ALL_PROVIDERS
        ? null
        : (activeEntry?.id ?? null)
    const showTrigger = props.showTrigger
    const showPlaceholder = !props.hasSelectedModel || (props.open && props.hasSelectedModel)
    const triggerLabel = showPlaceholder
        ? t('composer.model.select')
        : (props.modelLabel ?? t('composer.model.select'))
    const hasEffort = Boolean(props.effort && props.effort.options.length > 0)
    const hasModelList = props.agentFlavor === 'pi'
        ? Boolean(props.piModelGroups?.some((group) => group.models.length > 0))
        : props.modelOptions.length > 0
    const canShowPopup = hasModelList || hasEffort || Boolean(props.cursorVariantDrillDownActive) || Boolean(props.fast)
    const effortLabelForAria = props.effortLabel?.trim()
    const triggerAriaLabel = props.hasSelectedModel && !props.open && effortLabelForAria
        ? `${triggerLabel} · ${effortLabelForAria}`
        : triggerLabel

    if (!showTrigger) return null

    const close = () => props.onOpenChange(false)
    const visibleModelOptions = (() => {
        const seen = new Set<string>()
        return props.shownModelOptions.filter((option) => {
            if (option.isMoreRow) return true
            if (scopeChannel !== null && option.group !== scopeChannel) return false
            if (!option.group) return true
            const key = `${option.group}\u0000${option.label}`
            if (seen.has(key)) return false
            seen.add(key)
            return true
        })
    })()
    const filterNeedle = props.modelFilter.trim().toLowerCase()
    const piVisibleGroups = (props.piModelGroups ?? [])
        .filter((group) => scopeChannel === null || group.provider === scopeChannel)
        .map((group) => {
            if (!filterNeedle) return { group, models: group.models }
            const groupLabel = pickGroupLabel(group) || group.provider
            const groupMatches = groupLabel.toLowerCase().includes(filterNeedle)
                || group.provider.toLowerCase().includes(filterNeedle)
            if (groupMatches) return { group, models: group.models }
            const models = group.models.filter((model) =>
                `${model.name ?? ''} ${model.modelId}`.toLowerCase().includes(filterNeedle))
            return { group, models }
        })
        .filter((entry) => entry.models.length > 0)
    const rowClass = 'flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-base transition-colors hover:bg-[var(--z-hover)] disabled:cursor-not-allowed disabled:opacity-50'
    const groupRowClass = 'sticky top-0 z-10 flex min-h-9 w-full items-center gap-2 border-b border-[var(--z-border)] bg-[var(--z-secondary)] px-2 py-1.5 text-left text-ui-base font-semibold text-[var(--z-fg)] transition-colors hover:bg-[var(--z-hover)]'
    const groupCountClass = 'shrink-0 rounded-md bg-[var(--z-secondary)] px-1.5 py-0.5 text-ui-xs font-normal text-[var(--z-fg-subtle)]'

    const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        const container = panelContentRef.current
        if (!container) return
        const options = Array.from(container.querySelectorAll<HTMLElement>(
            'button[role="option"]:not(:disabled), button[role="menuitemradio"]:not(:disabled)'
        ))
        if (options.length === 0) return
        event.preventDefault()
        event.stopPropagation()
        const active = document.activeElement instanceof HTMLElement ? options.indexOf(document.activeElement) : -1
        let next = 0
        if (event.key === 'End') next = options.length - 1
        else if (event.key === 'ArrowDown') next = active < 0 ? 0 : (active + 1) % options.length
        else if (event.key === 'ArrowUp') next = active < 0 ? options.length - 1 : (active - 1 + options.length) % options.length
        options[next]?.focus()
    }

    return (
        <>
            <button
                ref={(node) => {
                    props.triggerRef.current = node
                    localTriggerRef.current = node
                }}
                type="button"
                data-testid="composer-model-trigger"
                data-composer-model-trigger="true"
                data-open={props.open || undefined}
                aria-busy={props.pending || undefined}
                aria-label={triggerAriaLabel}
                title={triggerAriaLabel}
                aria-haspopup="dialog"
                aria-expanded={props.open}
                disabled={props.disabled}
                onClick={() => !props.disabled && props.onOpenChange(!props.open)}
                style={props.open && lockedWidth ? { width: `${lockedWidth}px` } : undefined}
                className={`inline-flex h-7 min-w-0 max-w-[16rem] shrink items-center gap-1.5 rounded-lg px-2 text-ui-base transition-colors hover:bg-[var(--z-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)] disabled:cursor-not-allowed disabled:opacity-50 ${
                    showPlaceholder && !props.open ? 'text-[var(--z-fg-subtle)]' : 'text-[var(--z-fg)]'
                }`}
            >
                <RollingToolbarLabel
                    text={props.hasSelectedModel ? (props.modelLabel ?? t('composer.model.select')) : t('composer.model.select')}
                    className="min-w-0 font-medium"
                />
                {props.hasSelectedModel && props.effortLabel ? (
                    <span className="shrink-0 text-[var(--z-fg-subtle)]">{props.effortLabel}</span>
                ) : null}
                {props.pending ? (
                    <LoaderIcon className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
                ) : null}
                <ChevronDownIcon className={`h-3.5 w-3.5 shrink-0 text-[var(--z-fg-subtle)] transition-transform ${props.open ? 'rotate-180' : ''}`} />
            </button>
            <ComposerPopover
                open={props.open}
                onClose={close}
                testId="composer-model-popup"
                ariaLabel={t('misc.model')}
                role="dialog"
                anchorRefs={[localTriggerRef]}
                className="right-0 flex w-[min(18rem,calc(100vw-1.5rem))] max-h-[min(32rem,calc(100dvh-8rem))] flex-col overflow-y-auto berry-hide-scrollbar rounded-lg border border-[var(--z-border)] bg-[var(--z-menu)] p-1 text-ui-base text-[var(--z-fg)] shadow-md"
            >
                <div ref={panelContentRef} onKeyDown={handlePanelKeyDown} className="contents">
                {!canShowPopup ? null : (
                    <>
                        {currentProvider ? (
                            <div className="flex shrink-0 items-center border-b border-[var(--z-border)] px-1 pb-1">
                                <button
                                    type="button"
                                    data-testid="composer-model-provider-header"
                                    onClick={() => {
                                        if (providers.length > 1) {
                                            setExpandedProvider(null)
                                            setProviderView(true)
                                        }
                                    }}
                                    className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1.5 text-left text-ui-base transition-colors hover:bg-[var(--z-hover)]"
                                >
                                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--z-secondary)] text-ui-xs font-semibold text-[var(--z-fg)]">
                                        {currentProvider.slice(0, 1).toUpperCase()}
                                    </span>
                                    <span className="min-w-0 flex-1 truncate font-medium">{currentProvider}</span>
                                    {providers.length > 1 ? <ChevronRightIcon className="h-3.5 w-3.5 shrink-0" open={false} /> : null}
                                </button>
                            </div>
                        ) : null}

                        {providerView ? (
                            <div className="berry-hide-scrollbar flex max-h-80 flex-col overflow-y-auto" data-testid="composer-model-provider-list">
                                <div className="flex items-center gap-1 px-1 py-1">
                                    <button type="button" onClick={() => setProviderView(false)} className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-ui-sm text-[var(--z-fg-subtle)] hover:bg-[var(--z-hover)]">
                                        {t('misc.backToModelList')}
                                    </button>
                                </div>
                                {providers.map((provider) => {
                                    const active = activeProvider === provider.id
                                        || (activeProvider === null && provider.id === selectedProviderEntry?.id)
                                    const expanded = expandedProvider === provider.id
                                    const piModels = props.agentFlavor === 'pi'
                                        ? ((props.piModelGroups ?? []).find((group) => group.provider === provider.id)?.models ?? [])
                                        : []
                                    const channelOptions = props.agentFlavor === 'pi'
                                        ? []
                                        : props.shownModelOptions.filter((option) => !option.isMoreRow && option.group === provider.id)
                                    return (
                                        <div key={provider.id} className="border-b border-[var(--z-border)] last:border-b-0">
                                            <button
                                                type="button"
                                                role="menuitemradio"
                                                aria-checked={active}
                                                aria-expanded={expanded}
                                                data-testid="composer-model-provider-option"
                                                onClick={() => {
                                                    setActiveProvider(provider.id)
                                                    setExpandedProvider(expanded ? null : provider.id)
                                                }}
                                                className={`${rowClass} flex-col items-stretch gap-0.5 py-2`}
                                            >
                                                <span className="flex min-w-0 items-center gap-2">
                                                    <span className="min-w-0 flex-1 truncate font-medium" data-testid="composer-model-provider-name">{provider.label}</span>
                                                    {active ? <CheckIcon className="h-4 w-4 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                                                    <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 transition-transform" open={expanded} />
                                                </span>
                                                <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-ui-xs font-normal text-[var(--z-fg-subtle)]" data-testid="composer-model-provider-meta">
                                                    <span data-testid="composer-model-provider-runtime">
                                                        {t('composer.modelPicker.runtime')}: {provider.runtime ?? '—'}
                                                    </span>
                                                    <span data-testid="composer-model-provider-protocol">
                                                        {t('composer.modelPicker.protocol')}: {provider.protocol ?? '—'}
                                                    </span>
                                                </span>
                                            </button>
                                            {expanded ? (
                                                <div className="pb-1 pl-3" data-testid="composer-model-provider-models">
                                                    {props.agentFlavor === 'pi' ? piModels.map((model) => {
                                                        const selected = props.piSelectedModel
                                                            ? props.piSelectedModel.provider === model.provider && props.piSelectedModel.modelId === model.modelId
                                                            : props.model === model.modelId
                                                        return (
                                                            <button
                                                                key={`${model.provider}:${model.modelId}`}
                                                                type="button"
                                                                role="option"
                                                                aria-selected={selected}
                                                                disabled={props.disabled || props.pending === true || props.effort?.disabled}
                                                                onClick={() => {
                                                                    if (props.disabled || props.pending === true) return
                                                                    props.onSelectPiModel(model.provider, model.modelId)
                                                                }}
                                                                className={`${rowClass} pl-3`}
                                                            >
                                                                <span className="min-w-0 flex-1 truncate">{model.name ?? model.modelId}</span>
                                                                {selected ? <CheckIcon className="h-4 w-4 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                                                            </button>
                                                        )
                                                    }) : channelOptions.map((option) => {
                                                        const isMoreRow = option.isMoreRow === true
                                                        const byValue = props.modelOptions.some((candidate) => !candidate.isMoreRow && candidate.value === option.value)
                                                        const isSelected = props.selectedModelBase !== undefined
                                                            ? props.selectedModelBase === option.value
                                                            : byValue
                                                                ? props.model === option.value
                                                                : option.isCurrent === true
                                                        return (
                                                            <button
                                                                key={`${option.group ?? ''}:${option.value ?? 'auto'}`}
                                                                type="button"
                                                                role="option"
                                                                aria-selected={isSelected}
                                                                disabled={props.disabled || props.pending === true || option.disabled === true || isMoreRow}
                                                                onClick={() => {
                                                                    if (props.disabled || props.pending === true || option.disabled === true || isMoreRow) return
                                                                    props.onSelectModel(option.value)
                                                                }}
                                                                className={`${rowClass} pl-3`}
                                                            >
                                                                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                                                                {option.supportsVision === true ? (
                                                                    <span className="shrink-0 rounded bg-[var(--z-tooltip-tag)] px-1 text-ui-xs text-[var(--z-fg-subtle)]">{t('composer.model.vision')}</span>
                                                                ) : null}
                                                                {isSelected ? <CheckIcon className="h-4 w-4 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                                                            </button>
                                                        )
                                                    })}
                                                    {props.agentFlavor !== 'pi' && channelOptions.length === 0 ? (
                                                        <div className="px-2 py-1.5 text-ui-sm text-[var(--z-fg-subtle)]">{t('composer.modelPicker.filterEmpty')}</div>
                                                    ) : null}
                                                </div>
                                            ) : null}
                                        </div>
                                    )
                                })}
                                <button
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={activeProvider === ALL_PROVIDERS}
                                    onClick={() => {
                                        setActiveProvider(ALL_PROVIDERS)
                                        setExpandedProvider(null)
                                        setProviderView(false)
                                    }}
                                    className={rowClass}
                                >
                                    <span className="min-w-0 flex-1 text-[var(--z-fg-subtle)]">{t('composer.model.allProviders')}</span>
                                    {activeProvider === ALL_PROVIDERS ? <CheckIcon className="h-4 w-4 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                                </button>
                            </div>
                        ) : (
                            <>
                                <div className="flex shrink-0 flex-col gap-1 px-1 pb-1">
                                    <div className="flex items-center gap-2 px-1.5 pt-1">
                                        <span className="shrink-0 text-ui-base font-medium text-[var(--z-fg)]">{t('misc.model')}</span>
                                        <label className="flex min-w-0 flex-1 items-center gap-1.5">
                                            <SearchIcon className="h-3.5 w-3.5 shrink-0 text-[var(--z-fg-subtle)]" />
                                            <input
                                                ref={searchInputRef}
                                                type="text"
                                                value={props.modelFilter}
                                                data-testid="model-picker-filter"
                                                aria-label={t('composer.modelPicker.filterPlaceholder')}
                                                placeholder={t('composer.modelPicker.filterPlaceholder')}
                                                onChange={(event) => props.onModelFilterChange(event.target.value)}
                                                onKeyDown={(event) => {
                                                    if (event.key === 'Escape') return
                                                    event.stopPropagation()
                                                }}
                                                className="min-w-0 flex-1 bg-transparent py-1 text-ui-base text-[var(--z-fg)] placeholder:text-[var(--z-fg-subtle)] focus:outline-none"
                                            />
                                        </label>
                                    </div>
                                </div>

                                {props.cursorVariantDrillDownActive ? (
                                    <div className="berry-hide-scrollbar berry-scroll-fade flex max-h-60 flex-col overflow-y-auto" data-testid="composer-cursor-variant-list">
                                        <div className="flex items-center justify-between gap-2 px-2 py-1">
                                            <button
                                                type="button"
                                                onClick={() => props.onCursorBack?.()}
                                                className="inline-flex h-7 items-center rounded-md px-1 text-ui-sm text-[var(--z-fg-subtle)] hover:bg-[var(--z-hover)]"
                                            >
                                                {t('misc.backToModelList')}
                                            </button>
                                            {props.cursorDrillDownBase ? (
                                                <span className="min-w-0 truncate text-ui-sm text-[var(--z-fg-subtle)]">{props.cursorDrillDownBase}</span>
                                            ) : null}
                                        </div>
                                        {(props.cursorVariantOptions ?? []).map((option, index) => {
                                            const value = option.value ?? props.cursorVariantDrillDownDefaultVariant ?? null
                                            const active = (props.cursorVariantSelectedValue ?? null) === (option.value ?? null)
                                                || (props.cursorVariantSelectedValue ?? null) === value
                                            return (
                                                <button
                                                    key={`${option.value ?? 'default'}:${index}`}
                                                    type="button"
                                                    role="option"
                                                    aria-selected={active}
                                                    onClick={() => props.onSelectCursorVariant?.(option.value)}
                                                    className={rowClass}
                                                >
                                                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                                                    {active ? <CheckIcon className="h-4 w-4 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                                                </button>
                                            )
                                        })}
                                    </div>
                                ) : props.agentFlavor === 'pi' ? (
                                    <div className="berry-hide-scrollbar berry-scroll-fade max-h-60 overflow-y-auto" role="listbox" aria-label={t('misc.model')}>
                                        {piVisibleGroups.map(({ group, models }) => (
                                            <div key={group.provider}>
                                                <div className="sticky top-0 z-10 bg-[var(--z-menu)] px-2 py-1 text-ui-xs font-medium text-[var(--z-fg-subtle)]">
                                                    {pickGroupLabel(group) || group.provider}
                                                </div>
                                                {models.map((model) => {
                                                        const active = props.piSelectedModel
                                                            ? props.piSelectedModel.provider === model.provider && props.piSelectedModel.modelId === model.modelId
                                                            : props.model === model.modelId
                                                        return (
                                                            <button
                                                                key={`${model.provider}:${model.modelId}`}
                                                                type="button"
                                                                role="option"
                                                                aria-selected={active}
                                                                disabled={props.disabled || props.pending === true || props.effort?.disabled}
                                                                onClick={() => {
                                                                    if (props.disabled || props.pending === true) return
                                                                    props.onSelectPiModel(model.provider, model.modelId)
                                                                }}
                                                                className={rowClass}
                                                            >
                                                                <span className="min-w-0 flex-1 truncate">{model.name ?? model.modelId}</span>
                                                                {(model as { supportsVision?: boolean }).supportsVision === true ? (
                                                                    <span className="shrink-0 rounded bg-[var(--z-tooltip-tag)] px-1 text-ui-xs text-[var(--z-fg-subtle)]">{t('composer.model.vision')}</span>
                                                                ) : null}
                                                                {active ? <CheckIcon className="h-4 w-4 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                                                            </button>
                                                        )
                                                    })}
                                            </div>
                                        ))}
                                        {piVisibleGroups.length === 0 ? (
                                            <div data-testid="model-picker-filter-empty" className="px-2 py-3 text-ui-base text-[var(--z-fg-subtle)]">
                                                {t('composer.modelPicker.filterEmpty')}
                                            </div>
                                        ) : null}
                                    </div>
                                ) : (
                                    <div
                                        className="berry-hide-scrollbar berry-scroll-fade max-h-60 overflow-y-auto"
                                        role="listbox"
                                        aria-label={t('misc.model')}
                                        data-composer-model-list="true"
                                    >
                                        {visibleModelOptions.map((option, index) => {
                                            const isMoreRow = option.isMoreRow === true
                                            const byValue = props.modelOptions.some((candidate) => !candidate.isMoreRow && candidate.value === option.value)
                                            const isSelected = props.selectedModelBase !== undefined
                                                ? props.selectedModelBase === option.value
                                                : byValue
                                                    ? props.model === option.value
                                                    : option.isCurrent === true
                                            const startsGroup = option.group !== undefined
                                                && option.group !== visibleModelOptions[index - 1]?.group
                                            const groupName = option.group
                                            const folded = groupName !== undefined ? props.unreachableGroups.get(groupName) : undefined
                                            const gatewayFolded = scopeChannel === null && groupName !== undefined && props.modelListIsLong && !props.filteringModels
                                                && (props.gatewaysClosed.has(groupName)
                                                    || (props.foldGatewaysByDefault && groupName !== props.currentModelGateway && !props.gatewaysOpened.has(groupName)))
                                            const hiddenByFold = (groupName !== undefined && folded !== undefined && !props.unfoldedModelGroups.has(groupName))
                                                || (folded === undefined && gatewayFolded)
                                            const rowDisabled = props.disabled || props.pending === true || option.disabled === true
                                            return (
                                                <div key={isMoreRow ? '__more__' : `${option.group ?? ''}:${option.value ?? 'auto'}`}>
                                                    {startsGroup && folded ? (
                                                        <button
                                                            type="button"
                                                            aria-expanded={!hiddenByFold}
                                                            className={groupRowClass}
                                                            onClick={() => props.setUnfoldedModelGroups((current) => {
                                                                const next = new Set(current)
                                                                if (next.has(groupName!)) next.delete(groupName!)
                                                                else next.add(groupName!)
                                                                return next
                                                            })}
                                                            onMouseDown={(event) => event.preventDefault()}
                                                        >
                                                            <ChevronRightIcon
                                                                open={!hiddenByFold}
                                                                className="h-3.5 w-3.5 shrink-0 text-[var(--z-fg-subtle)]"
                                                            />
                                                            <span className="min-w-0 flex-1 truncate">{groupName}</span>
                                                            <span className="shrink-0 rounded-md bg-[var(--app-badge-warning-bg)] px-1.5 py-0.5 text-ui-xs font-normal text-[var(--z-fg-subtle)]">
                                                                {folded.reason
                                                                    ? t('composer.modelPicker.groupUnreachableReason', { reason: folded.reason, count: folded.count })
                                                                    : t('composer.modelPicker.groupUnreachable', { count: folded.count })}
                                                            </span>
                                                        </button>
                                                    ) : startsGroup ? (
                                                        props.modelListIsLong ? (
                                                            <button
                                                                type="button"
                                                                aria-expanded={!hiddenByFold}
                                                                data-testid="model-picker-gateway"
                                                                className={groupRowClass}
                                                                onClick={() => props.toggleGateway(groupName!, Boolean(hiddenByFold))}
                                                                onMouseDown={(event) => event.preventDefault()}
                                                            >
                                                                <ChevronRightIcon
                                                                    open={!hiddenByFold}
                                                                    className="h-3.5 w-3.5 shrink-0 text-[var(--z-fg-subtle)]"
                                                                />
                                                                <span className="min-w-0 flex-1 truncate">{groupName}</span>
                                                                <span className={groupCountClass}>
                                                                    {t('composer.modelPicker.gatewayModels', { count: props.modelListSizes.get(groupName ?? '') ?? 0 })}
                                                                </span>
                                                            </button>
                                                        ) : (
                                                            <div className={groupRowClass}>
                                                                <span className="min-w-0 flex-1 truncate">{option.group}</span>
                                                                <span className={groupCountClass}>
                                                                    {t('composer.modelPicker.gatewayModels', { count: props.modelListSizes.get(groupName ?? '') ?? 0 })}
                                                                </span>
                                                            </div>
                                                        )
                                                    ) : null}
                                                    {hiddenByFold ? null : (
                                                        <button
                                                            type="button"
                                                            role="option"
                                                            aria-selected={isSelected}
                                                            disabled={rowDisabled}
                                                            title={option.disabledReason}
                                                            data-is-more-row={isMoreRow || undefined}
                                                            data-testid={isMoreRow ? 'model-picker-show-more' : undefined}
                                                            onClick={() => {
                                                                if (option.disabled === true) return
                                                                if (isMoreRow) {
                                                                    if (props.onShowMoreModels) {
                                                                        close()
                                                                        props.onShowMoreModels()
                                                                    }
                                                                    return
                                                                }
                                                                if (props.disabled || props.pending === true) return
                                                                props.onSelectModel(option.value)
                                                            }}
                                                            onMouseDown={(event) => event.preventDefault()}
                                                            className={`${rowClass} ${!isMoreRow && option.group !== undefined ? 'pl-6' : ''} ${isMoreRow ? 'sticky bottom-0 border-t border-[var(--z-border)] bg-[var(--z-menu)] text-[var(--z-fg-subtle)]' : ''}`}
                                                        >
                                                            {isMoreRow ? (
                                                                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                                                            ) : (
                                                                <>
                                                                    <span className={`min-w-0 flex-1 truncate ${isSelected ? 'font-medium' : ''}`}>
                                                                        {option.label}
                                                                    </span>
                                                                    {option.supportsVision === true ? (
                                                                        <span className="shrink-0 rounded bg-[var(--z-tooltip-tag)] px-1 text-ui-xs text-[var(--z-fg-subtle)]">{t('composer.model.vision')}</span>
                                                                    ) : null}
                                                                    {option.disabledReason ? (
                                                                        <span className="shrink-0 text-ui-xs text-[var(--z-fg-subtle)]">{option.disabledReason}</span>
                                                                    ) : null}
                                                                    {isSelected ? <CheckIcon className="h-4 w-4 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                                                                </>
                                                            )}
                                                        </button>
                                                    )}
                                                </div>
                                            )
                                        })}
                                        {props.filteringModels && !visibleModelOptions.some((option) => !option.isMoreRow) ? (
                                            <div data-testid="model-picker-filter-empty" className="px-2 py-3 text-ui-base text-[var(--z-fg-subtle)]">
                                                {t('composer.modelPicker.filterEmpty')}
                                            </div>
                                        ) : null}
                                    </div>
                                )}
                            </>
                        )}

                        {hasEffort && props.effort ? (
                            <div className="mt-1 shrink-0 border-t border-[var(--z-border)] px-2 pb-1 pt-2">
                                {props.effort.options.length >= 2 ? (
                                    <ThoughtSlider
                                        options={props.effort.options}
                                        value={props.effort.value}
                                        disabled={props.effort.disabled || props.disabled || props.pending === true}
                                        ariaLabel={t('composer.model.thinkingStrength')}
                                        shortcutHint={props.shortcutHint}
                                        onChange={(value) => props.effort?.onChange(value)}
                                    />
                                ) : (
                                    <div className="flex items-center gap-2 pb-1 text-ui-base">
                                        <span className="text-[var(--z-fg-subtle)]">{t('composer.model.thinkingStrength')}</span>
                                        <span className="min-w-0 truncate font-medium">{props.effort.options[0]?.label}</span>
                                    </div>
                                )}
                            </div>
                        ) : null}

                        {props.fast ? (
                            <div className="mt-1 shrink-0 border-t border-[var(--z-border)] px-2 pb-1 pt-2">
                                <div className="flex items-center gap-2 pb-1 text-ui-base">
                                    <span className="text-[var(--z-fg-subtle)]">{t('misc.fastMode')}</span>
                                </div>
                                <div className="flex gap-1">
                                    {props.fast.options.map((option) => {
                                        const active = (props.fast?.value ?? null) === option.value
                                            || (option.value === 'standard' && props.fast?.value == null)
                                        return (
                                            <button
                                                key={option.value}
                                                type="button"
                                                aria-pressed={active}
                                                disabled={props.disabled || props.pending === true}
                                                onClick={() => props.fast?.onChange(option.value)}
                                                className={`inline-flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md border px-2 text-ui-sm transition-colors ${
                                                    active
                                                        ? 'border-[var(--z-border)] bg-[var(--z-selected)] font-medium text-[var(--z-fg)]'
                                                        : 'border-transparent text-[var(--z-fg-subtle)] hover:bg-[var(--z-hover)]'
                                                }`}
                                            >
                                                {active ? <CheckIcon className="h-3.5 w-3.5" /> : null}
                                                {option.label}
                                            </button>
                                        )
                                    })}
                                </div>
                            </div>
                        ) : null}
                    </>
                )}
                </div>
            </ComposerPopover>
        </>
    )
}