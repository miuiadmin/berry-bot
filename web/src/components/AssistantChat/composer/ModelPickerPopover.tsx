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
    runtimeName?: string
    protocol?: string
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

type ChannelEntry = {
    id: string
    label: string
    runtimeName: string | null
    protocol: string | null
    modelCount: number
    availableCount: number
    unreachableReason: string | null
    models: ModelPickerOption[]
    piModels?: readonly PiModelSummary[]
}

function channelKeyOf(option: ModelPickerOption): string | null {
    return option.sourceId ?? option.group ?? null
}

function formatProtocolBadge(protocol: string | null): { label: string; tone: string } | null {
    if (!protocol) return null
    const lower = protocol.trim().toLowerCase()
    if (!lower) return null
    if (lower === 'anthropic-messages' || lower === 'anthropic') {
        return { label: 'Anthropic', tone: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' }
    }
    if (lower === 'openai-responses') {
        return { label: 'OpenAI Responses', tone: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' }
    }
    if (lower === 'openai-completions' || lower === 'openai') {
        return { label: 'OpenAI Chat', tone: 'bg-teal-500/12 text-teal-700 dark:text-teal-300' }
    }
    if (lower === 'google-generative-ai' || lower === 'gemini') {
        return { label: 'Gemini', tone: 'bg-sky-500/12 text-sky-700 dark:text-sky-300' }
    }
    return { label: protocol, tone: 'bg-[var(--z-secondary)] text-[var(--z-fg-subtle)]' }
}

function pickGroupLabel(group: { provider?: string; label?: string }): string {
    return (group.label ?? group.provider ?? '').trim()
}

/**
 * Two-layer combined channel + model + thought-strength popover:
 * - Layer 1 (default): top bar displays the active channel (`[G] Channel · N models >`);
 *   the body lists ONLY that channel's models flat (no redundant folded channel
 *   accordions). Typing in the search bar automatically searches across ALL channels
 *   with a channel pill on each hit.
 * - Layer 2 (Channel Switcher, opened from the top channel bar): lists every channel
 *   with exact model count, reachability status, and an inline expand toggle (`▾`)
 *   to inspect or directly select any model inside that channel.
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
    const [expandedChannels, setExpandedChannels] = useState<ReadonlySet<string>>(() => new Set())
    const [lockedWidth, setLockedWidth] = useState<number | null>(null)

    useEffect(() => {
        if (!props.open) {
            setProviderView(false)
            setActiveProvider(null)
            setExpandedChannels(new Set())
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

    const channels = useMemo<ChannelEntry[]>(() => {
        if (props.agentFlavor === 'pi') {
            return (props.piModelGroups ?? []).map((group) => ({
                id: group.provider,
                label: pickGroupLabel(group) || group.provider,
                runtimeName: null,
                protocol: null,
                modelCount: group.models.length,
                availableCount: group.models.length,
                unreachableReason: null,
                models: [],
                piModels: group.models,
            }))
        }
        const byKey = new Map<string, { label: string; runtimeName: string | null; protocol: string | null; models: ModelPickerOption[] }>()
        const order: string[] = []
        for (const option of props.modelOptions) {
            const key = option.isMoreRow ? null : channelKeyOf(option)
            if (!key) continue
            let bucket = byKey.get(key)
            if (!bucket) {
                bucket = {
                    label: option.group ?? key,
                    runtimeName: option.runtimeName ?? null,
                    protocol: option.protocol ?? null,
                    models: [],
                }
                byKey.set(key, bucket)
                order.push(key)
            } else {
                // A synthetic current row can arrive before the source's own
                // rows (no group); the real rows' group names the channel.
                if (bucket.label === key && option.group) bucket.label = option.group
                if (!bucket.runtimeName && option.runtimeName) bucket.runtimeName = option.runtimeName
                if (!bucket.protocol && option.protocol) bucket.protocol = option.protocol
            }
            const duplicateIndex = bucket.models.findIndex((row) => row.label === option.label)
            if (duplicateIndex >= 0) {
                // The same model twice in one channel (e.g. a kept current
                // row and the catalog row): keep the current/enabled one.
                const existing = bucket.models[duplicateIndex]!
                if ((option.isCurrent === true && existing.isCurrent !== true)
                    || (existing.disabled === true && option.disabled !== true)) {
                    bucket.models[duplicateIndex] = option
                }
                continue
            }
            bucket.models.push(option)
        }
        const reachable: ChannelEntry[] = []
        const unreachable: ChannelEntry[] = []
        for (const id of order) {
            const bucket = byKey.get(id)!
            const availableCount = bucket.models.filter((m) => m.disabled !== true).length
            const folded = props.unreachableGroups.get(bucket.label)
            const firstDisabledReason = bucket.models.find((m) => m.disabled && m.disabledReason)?.disabledReason ?? null
            const entry: ChannelEntry = {
                id,
                label: bucket.label,
                runtimeName: bucket.runtimeName,
                protocol: bucket.protocol,
                modelCount: bucket.models.length,
                availableCount,
                unreachableReason: availableCount === 0 ? (folded?.reason ?? firstDisabledReason) : null,
                models: bucket.models,
            }
            if (availableCount > 0) reachable.push(entry)
            else unreachable.push(entry)
        }
        return [...reachable, ...unreachable]
    }, [props.agentFlavor, props.modelOptions, props.piModelGroups, props.unreachableGroups])

    const selectedOption = props.modelOptions.find((option) => {
        if (option.isMoreRow) return false
        if (props.selectedModelBase !== undefined) return option.value === props.selectedModelBase
        return option.value === (props.model ?? null) || (option.isCurrent === true && option.value != null)
    })

    // Resolve the channel shown in Layer 1: user's explicit pick > current model's channel > first reachable channel.
    const defaultChannelId = useMemo(() => {
        if (channels.length === 0) return null
        if (props.agentFlavor === 'pi') {
            if (props.piSelectedModel) {
                const matched = channels.find((c) => c.id === props.piSelectedModel?.provider)
                if (matched) return matched.id
            }
            return channels[0]?.id ?? null
        }
        const selectedKey = selectedOption ? channelKeyOf(selectedOption) : null
        const candidateIds = [selectedKey, selectedOption?.group, props.currentModelGateway]
        for (const cid of candidateIds) {
            if (cid && channels.some((c) => c.id === cid)) return cid
        }
        return channels[0]?.id ?? null
    }, [channels, props.agentFlavor, props.piSelectedModel, selectedOption, props.currentModelGateway])

    const resolvedChannelId = activeProvider && channels.some((c) => c.id === activeProvider)
        ? activeProvider
        : defaultChannelId
    const activeChannel = channels.find((c) => c.id === resolvedChannelId) ?? null
    const multiChannel = channels.length > 1

    const showTrigger = props.showTrigger
    const showPlaceholder = !props.hasSelectedModel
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
    const isOptionSelected = (option: ModelPickerOption): boolean => {
        if (option.isMoreRow) return false
        const byValue = props.modelOptions.some((candidate) => !candidate.isMoreRow && candidate.value === option.value)
        return props.selectedModelBase !== undefined
            ? props.selectedModelBase === option.value
            : byValue
                ? props.model === option.value
                : option.isCurrent === true
    }

    // Layer 1 model list:
    // - When searching: show matches across ALL channels so users never have to switch channels to search.
    // - When not searching & multi-channel: show Default + ONLY the active channel's models flat (no redundant accordions).
    const layer1Options = (() => {
        const scoped = props.filteringModels
            ? props.shownModelOptions
            : (multiChannel && resolvedChannelId
                ? props.shownModelOptions.filter(
                    (option) => option.isMoreRow || option.value === null || channelKeyOf(option) === resolvedChannelId
                )
                : props.shownModelOptions)
        const seen = new Set<string>()
        return scoped.filter((option) => {
            if (option.isMoreRow) return true
            const key = `${channelKeyOf(option) ?? ''}\u0000${option.label}`
            if (seen.has(key)) return false
            seen.add(key)
            return true
        })
    })()

    const filterNeedle = props.modelFilter.trim().toLowerCase()
    const piTotalModels = (props.piModelGroups ?? []).reduce((sum, g) => sum + g.models.length, 0)
    const scopePiToChannel = activeProvider !== null || (multiChannel && piTotalModels > 6 && !filterNeedle)
    const piVisibleGroups = (props.piModelGroups ?? [])
        .filter((group) => !scopePiToChannel || !resolvedChannelId || group.provider === resolvedChannelId)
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
    const countPillClass = 'shrink-0 rounded-md bg-[var(--z-secondary)] px-1.5 py-0.5 text-ui-xs font-normal text-[var(--z-fg-subtle)]'

    const toggleExpandChannel = (channelId: string) => {
        setExpandedChannels((prev) => {
            const next = new Set(prev)
            if (next.has(channelId)) next.delete(channelId)
            else next.add(channelId)
            return next
        })
    }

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
                disabled={props.disabled && !canShowPopup}
                onClick={() => {
                    if (!canShowPopup) return
                    props.onOpenChange(!props.open)
                }}
                style={lockedWidth && props.open ? { minWidth: `${lockedWidth}px` } : undefined}
                className="inline-flex h-8 min-w-0 max-w-full items-center gap-1 rounded-full px-2 text-ui-base transition-colors hover:bg-[var(--z-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            >
                <RollingToolbarLabel
                    text={triggerLabel}
                    className={`min-w-0 truncate ${showPlaceholder ? 'text-[var(--z-fg-subtle)]' : 'font-medium text-[var(--z-fg)]'}`}
                />
                {props.hasSelectedModel && !props.open && props.effortLabel ? (
                    <span className="shrink-0 whitespace-nowrap text-[var(--z-fg-subtle)]">
                        {props.effortLabel}
                    </span>
                ) : null}
                {props.pending ? (
                    <LoaderIcon className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--z-fg-subtle)]" />
                ) : (
                    <ChevronDownIcon className={`h-3.5 w-3.5 shrink-0 text-[var(--z-fg-subtle)] transition-transform ${props.open ? 'rotate-180' : ''}`} />
                )}
            </button>

            <ComposerPopover
                open={props.open && canShowPopup}
                onClose={close}
                testId="composer-model-popup"
                ariaLabel={t('misc.model')}
                role="dialog"
                anchorRefs={[localTriggerRef]}
                className="right-0 flex w-[min(19.5rem,calc(100vw-1.5rem))] max-h-[min(32rem,calc(100dvh-8rem))] flex-col overflow-y-auto berry-hide-scrollbar rounded-lg border border-[var(--z-border)] bg-[var(--z-menu)] p-1 text-ui-base text-[var(--z-fg)] shadow-md"
            >
                <div ref={panelContentRef} onKeyDown={handlePanelKeyDown} className="contents">
                {!canShowPopup ? null : (
                    <>
                        {/* Top Channel Bar — shows (1) Agent Runtime, (2) Protocol, (3) Channel name */}
                        {hasModelList && activeChannel && !providerView ? (() => {
                            const activeProto = formatProtocolBadge(activeChannel.protocol)
                            return (
                                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--z-border)] px-1 pb-1.5">
                                    <button
                                        type="button"
                                        data-testid="composer-model-provider-header"
                                        onClick={() => {
                                            if (multiChannel) setProviderView(true)
                                        }}
                                        className={`flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1.5 text-left text-ui-base transition-colors ${multiChannel ? 'hover:bg-[var(--z-hover)]' : 'cursor-default'}`}
                                    >
                                        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--z-secondary)] text-ui-xs font-semibold text-[var(--z-fg)]">
                                            {activeChannel.label.slice(0, 1).toUpperCase()}
                                        </span>
                                        <span className="min-w-0 flex-1">
                                            {(activeChannel.runtimeName || activeProto) ? (
                                                <span className="mb-0.5 flex flex-wrap items-center gap-1">
                                                    {activeChannel.runtimeName ? (
                                                        <span className="inline-flex max-w-[120px] truncate rounded bg-[var(--z-secondary)] px-1.5 py-0.5 text-[10px] leading-tight font-medium text-[var(--z-fg)]">
                                                            {activeChannel.runtimeName}
                                                        </span>
                                                    ) : null}
                                                    {activeProto ? (
                                                        <span className={`inline-flex truncate rounded px-1.5 py-0.5 text-[10px] leading-tight font-medium ${activeProto.tone}`}>
                                                            {activeProto.label}
                                                        </span>
                                                    ) : null}
                                                </span>
                                            ) : null}
                                            <span className="block truncate font-medium text-[var(--z-fg)]">
                                                {activeChannel.label}
                                            </span>
                                        </span>
                                        {multiChannel ? (
                                            <>
                                                <span className={countPillClass}>
                                                    {t('composer.modelPicker.gatewayModels', { count: activeChannel.modelCount })}
                                                </span>
                                                <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--z-fg-subtle)]" open={false} />
                                            </>
                                        ) : null}
                                    </button>
                                </div>
                            )
                        })() : null}

                        {providerView ? (
                            /* Layer 2: Dedicated Channel Switcher — (1) Agent Runtime, (2) Protocol, (3) Channel name + model count & inline expand preview */
                            <div className="berry-hide-scrollbar flex max-h-72 flex-col overflow-y-auto" data-testid="composer-model-provider-list">
                                <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-[var(--z-border)] bg-[var(--z-menu)] px-1 py-1.5">
                                    <button
                                        type="button"
                                        onClick={() => setProviderView(false)}
                                        className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-ui-sm text-[var(--z-fg-subtle)] hover:bg-[var(--z-hover)]"
                                    >
                                        {t('misc.backToModelList')}
                                    </button>
                                    <span className="px-1.5 text-ui-xs text-[var(--z-fg-subtle)]">
                                        {channels.length}
                                    </span>
                                </div>
                                <div className="flex flex-col gap-1 py-1">
                                    {channels.map((channel) => {
                                        const isCurrentChannel = channel.id === resolvedChannelId
                                        const isExpanded = expandedChannels.has(channel.id)
                                        const isUnreachable = channel.availableCount === 0 && channel.modelCount > 0
                                        const protoBadge = formatProtocolBadge(channel.protocol)
                                        return (
                                            <div
                                                key={channel.id}
                                                className={`rounded-lg border transition-colors ${isCurrentChannel ? 'border-[var(--z-border)] bg-[var(--z-secondary)]/40' : 'border-transparent'}`}
                                            >
                                                <div className="flex items-center gap-1">
                                                    <button
                                                        type="button"
                                                        role="menuitemradio"
                                                        aria-checked={isCurrentChannel}
                                                        data-testid="composer-model-provider-option"
                                                        onClick={() => {
                                                            setActiveProvider(channel.id)
                                                            setProviderView(false)
                                                        }}
                                                        className="flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-base transition-colors hover:bg-[var(--z-hover)]"
                                                    >
                                                        <span className="min-w-0 flex-1">
                                                            {(channel.runtimeName || protoBadge || isUnreachable) ? (
                                                                <span className="mb-0.5 flex flex-wrap items-center gap-1">
                                                                    {channel.runtimeName ? (
                                                                        <span
                                                                            data-testid="channel-runtime-badge"
                                                                            className="inline-flex max-w-[120px] truncate rounded bg-[var(--z-secondary)] px-1.5 py-0.5 text-[10px] leading-tight font-medium text-[var(--z-fg)]"
                                                                        >
                                                                            {channel.runtimeName}
                                                                        </span>
                                                                    ) : null}
                                                                    {protoBadge ? (
                                                                        <span
                                                                            data-testid="channel-protocol-badge"
                                                                            className={`inline-flex truncate rounded px-1.5 py-0.5 text-[10px] leading-tight font-medium ${protoBadge.tone}`}
                                                                        >
                                                                            {protoBadge.label}
                                                                        </span>
                                                                    ) : null}
                                                                    {isUnreachable ? (
                                                                        <span className="inline-flex rounded bg-[var(--app-badge-warning-bg)] px-1.5 py-0.5 text-[10px] leading-tight font-normal text-[var(--z-fg-subtle)]">
                                                                            {channel.unreachableReason
                                                                                ? t('composer.modelPicker.groupUnreachableReason', { reason: channel.unreachableReason, count: channel.modelCount })
                                                                                : t('composer.modelPicker.groupUnreachable', { count: channel.modelCount })}
                                                                        </span>
                                                                    ) : null}
                                                                </span>
                                                            ) : null}
                                                            <span className="flex items-center gap-1.5 min-w-0">
                                                                <span className={`min-w-0 truncate ${isCurrentChannel ? 'font-semibold text-[var(--z-fg)]' : 'text-[var(--z-fg)]'}`}>
                                                                    {channel.label}
                                                                </span>
                                                                {isCurrentChannel ? (
                                                                    <CheckIcon className="h-3.5 w-3.5 shrink-0 text-[var(--z-fg-subtle)]" />
                                                                ) : null}
                                                            </span>
                                                        </span>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        aria-expanded={isExpanded}
                                                        aria-label={`${channel.label} ${t('composer.modelPicker.gatewayModels', { count: channel.modelCount })}`}
                                                        data-testid="composer-model-provider-expand"
                                                        onClick={() => toggleExpandChannel(channel.id)}
                                                        className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-2 text-ui-xs text-[var(--z-fg-subtle)] transition-colors hover:bg-[var(--z-hover)] hover:text-[var(--z-fg)]"
                                                    >
                                                        <span>{t('composer.modelPicker.gatewayModels', { count: channel.modelCount })}</span>
                                                        <ChevronRightIcon open={isExpanded} className="h-3 w-3 shrink-0" />
                                                    </button>
                                                </div>

                                                {isExpanded ? (
                                                    <div
                                                        data-testid="composer-model-provider-preview"
                                                        className="mb-1 ml-4 border-l border-[var(--z-border)] pl-2"
                                                    >
                                                        {props.agentFlavor === 'pi' ? (
                                                            (channel.piModels ?? []).map((model) => {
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
                                                                            setActiveProvider(channel.id)
                                                                            setProviderView(false)
                                                                            props.onSelectPiModel(model.provider, model.modelId)
                                                                        }}
                                                                        className={rowClass}
                                                                    >
                                                                        <span className={`min-w-0 flex-1 truncate ${active ? 'font-medium' : ''}`}>
                                                                            {model.name ?? model.modelId}
                                                                        </span>
                                                                        {active ? <CheckIcon className="h-3.5 w-3.5 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                                                                    </button>
                                                                )
                                                            })
                                                        ) : (
                                                            channel.models.map((option) => {
                                                                const isSelected = isOptionSelected(option)
                                                                const rowDisabled = props.disabled || props.pending === true || option.disabled === true
                                                                return (
                                                                    <button
                                                                        key={`${channel.id}:${option.value ?? 'auto'}`}
                                                                        type="button"
                                                                        role="option"
                                                                        aria-selected={isSelected}
                                                                        disabled={rowDisabled}
                                                                        title={option.disabledReason}
                                                                        onClick={() => {
                                                                            if (rowDisabled) return
                                                                            setActiveProvider(channel.id)
                                                                            setProviderView(false)
                                                                            props.onSelectModel(option.value)
                                                                        }}
                                                                        className={rowClass}
                                                                    >
                                                                        <span className={`min-w-0 flex-1 truncate ${isSelected ? 'font-medium' : ''}`}>
                                                                            {option.label}
                                                                        </span>
                                                                        {option.supportsVision === true ? (
                                                                            <span className="shrink-0 rounded bg-[var(--z-tooltip-tag)] px-1 text-ui-xs text-[var(--z-fg-subtle)]">
                                                                                {t('composer.model.vision')}
                                                                            </span>
                                                                        ) : null}
                                                                        {option.disabledReason ? (
                                                                            <span className="shrink-0 text-ui-xs text-[var(--z-fg-subtle)]">
                                                                                {option.disabledReason}
                                                                            </span>
                                                                        ) : null}
                                                                        {isSelected ? <CheckIcon className="h-3.5 w-3.5 shrink-0 text-[var(--z-fg-subtle)]" /> : null}
                                                                    </button>
                                                                )
                                                            })
                                                        )}
                                                    </div>
                                                ) : null}
                                            </div>
                                        )
                                    })}
                                </div>
                            </div>
                        ) : (
                            /* Layer 1: Flat model list of the active channel (+ cross-channel instant search) */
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
                                                {(!scopePiToChannel || Boolean(filterNeedle)) ? (
                                                    <div className="sticky top-0 z-10 bg-[var(--z-menu)] px-2 py-1 text-ui-xs font-medium text-[var(--z-fg-subtle)]">
                                                        {pickGroupLabel(group) || group.provider}
                                                    </div>
                                                ) : null}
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
                                        {layer1Options.map((option) => {
                                            const isMoreRow = option.isMoreRow === true
                                            const isSelected = isOptionSelected(option)
                                            const rowDisabled = props.disabled || props.pending === true || option.disabled === true
                                            return (
                                                <button
                                                    key={isMoreRow ? '__more__' : `${option.group ?? ''}:${option.value ?? 'auto'}`}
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
                                                        const pickedKey = channelKeyOf(option)
                                                        if (pickedKey) setActiveProvider(pickedKey)
                                                        props.onSelectModel(option.value)
                                                    }}
                                                    onMouseDown={(event) => event.preventDefault()}
                                                    className={`${rowClass} ${isMoreRow ? 'sticky bottom-0 border-t border-[var(--z-border)] bg-[var(--z-menu)] text-[var(--z-fg-subtle)]' : ''}`}
                                                >
                                                    {isMoreRow ? (
                                                        <span className="min-w-0 flex-1 truncate">{option.label}</span>
                                                    ) : (
                                                        <>
                                                            <span className={`min-w-0 flex-1 truncate ${isSelected ? 'font-medium' : ''}`}>
                                                                {option.label}
                                                            </span>
                                                            {props.filteringModels && multiChannel && option.group ? (
                                                                <span className="max-w-[96px] shrink-0 truncate rounded bg-[var(--z-secondary)] px-1.5 py-0.5 text-ui-xs text-[var(--z-fg-subtle)]">
                                                                    {option.group}
                                                                </span>
                                                            ) : null}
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
                                            )
                                        })}
                                        {props.filteringModels && !layer1Options.some((option) => !option.isMoreRow) ? (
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
