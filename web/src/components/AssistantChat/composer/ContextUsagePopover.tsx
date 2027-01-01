import {
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    type PointerEvent as ReactPointerEvent,
    type RefObject,
} from 'react'
import { QueryClientContext } from '@tanstack/react-query'
import type { AgentQuotaBucket } from '@berry/protocol/apiTypes'
import type { ApiClient } from '@/api/client'
import { useTranslation } from '@/lib/use-translation'
import {
    formatCompactTokens,
    formatContextCapacitySummary,
    formatFullNumber,
    formatPercentValue,
    formatQuotaResetTime,
    getContextBudgetTokens,
    quotaBucketRemainingPercent,
    selectComposerQuotaBuckets,
} from '@/lib/contextUsage'
import { useMachineAgentQuotas } from '@/hooks/queries/useMachineAgentQuotas'
import { ComposerPopover } from './ComposerPopover'

/** Grace period so moving the pointer from the trigger across the gap onto the popover does not close it. */
const HOVER_CLOSE_DELAY_MS = 150
/** A pointer-initiated focus lands right after pointerdown; keyboard focus is the only one that opens. */
const POINTER_FOCUS_WINDOW_MS = 150
/** After a touch pointerdown opens the popover, the click synthesized on release must not toggle it shut. */
const TOUCH_CLICK_SUPPRESS_MS = 400

const EMPTY_BUCKETS: AgentQuotaBucket[] = []

export type ContextUsageButtonProps = {
    open: boolean
    onOpenChange: (open: boolean) => void
    triggerRef: RefObject<HTMLButtonElement | null>
    api: ApiClient | null | undefined
    machineId?: string | null
    agentFlavor?: string | null
    contextSize?: number
    contextWindow?: number | null
    /** Latest-usage request breakdown: cache read, cache write, fresh input. */
    contextCacheRead?: number | null
    contextInputTokens?: number | null
    contextCacheCreation?: number | null
    contextModel?: string | null
    model?: string | null
}

function quotaBucketColor(bucket: AgentQuotaBucket, index: number): string {
    if (bucket.window === '5h') return 'var(--z-chart-1)'
    if (bucket.window === 'weekly') return 'var(--z-chart-2)'
    return index === 0
        ? 'var(--z-chart-1)'
        : index === 1
            ? 'var(--z-chart-2)'
            : index === 2
                ? 'var(--z-chart-3)'
                : 'var(--z-chart-5)'
}

function quotaGridClass(count: number): string {
    if (count <= 1) return 'grid grid-cols-1 gap-2'
    if (count === 2) return 'grid grid-cols-2 gap-2'
    return 'grid grid-cols-3 gap-2'
}

/**
 * ZCode-style context capacity trigger (14px double-ring SVG) and popup.
 * Shows the real context window usage and the quota buckets Berry has; when a
 * datum is unavailable its block is omitted instead of faking numbers.
 */
export function ContextUsageButton(props: ContextUsageButtonProps) {
    const queryClient = useContext(QueryClientContext)
    if (queryClient) {
        return <ContextUsageButtonWithQuota {...props} />
    }
    // Isolated renders without a QueryClientProvider (unit tests) have no quota
    // source; useQuery would throw, so skip the query and render context only.
    return <ContextUsagePopup {...props} buckets={EMPTY_BUCKETS} />
}

function ContextUsageButtonWithQuota(props: ContextUsageButtonProps) {
    const query = useMachineAgentQuotas(props.api, props.machineId)
    // A failed INITIAL fetch has nothing to show; a failed background refetch
    // keeps the cached snapshot (react-query keeps `data` on error).
    const buckets = query.isError && query.data === undefined
        ? EMPTY_BUCKETS
        : selectComposerQuotaBuckets(query.data, props.agentFlavor)
    return <ContextUsagePopup {...props} buckets={buckets} />
}

function ContextUsagePopup(props: ContextUsageButtonProps & { buckets: AgentQuotaBucket[] }) {
    const { t, locale } = useTranslation()
    const localTriggerRef = useRef<HTMLButtonElement | null>(null)
    const closeTimerRef = useRef<number | null>(null)
    const lastPointerDownAtRef = useRef(0)
    const suppressClickUntilRef = useRef(0)
    const openRef = useRef(props.open)
    openRef.current = props.open
    const onOpenChangeRef = useRef(props.onOpenChange)
    onOpenChangeRef.current = props.onOpenChange

    const clearCloseTimer = useCallback(() => {
        if (closeTimerRef.current !== null) {
            window.clearTimeout(closeTimerRef.current)
            closeTimerRef.current = null
        }
    }, [])
    useEffect(() => () => {
        clearCloseTimer()
    }, [clearCloseTimer])

    const requestOpen = useCallback(() => {
        clearCloseTimer()
        if (!openRef.current) onOpenChangeRef.current(true)
    }, [clearCloseTimer])

    const scheduleClose = useCallback(() => {
        clearCloseTimer()
        closeTimerRef.current = window.setTimeout(() => {
            closeTimerRef.current = null
            onOpenChangeRef.current(false)
        }, HOVER_CLOSE_DELAY_MS)
    }, [clearCloseTimer])

    // Every hook runs before the early return below: `hasContext` can flip from
    // false to true once usage lands, and a hook first seen on a later render
    // throws "Rendered more hooks than during the previous render".
    const maxContextSize = props.contextWindow
        ?? getContextBudgetTokens(props.contextModel ?? props.model, props.agentFlavor)
    const usedTokens = typeof props.contextSize === 'number' && Number.isFinite(props.contextSize)
        ? props.contextSize
        : 0
    const hasContext = usedTokens > 0
        && typeof maxContextSize === 'number'
        && Number.isFinite(maxContextSize)
        && maxContextSize > 0
    const usedPercent = hasContext
        ? Math.min(100, Math.max(0, (usedTokens / maxContextSize!) * 100))
        : 0
    const summary = useMemo(
        () => (hasContext ? formatContextCapacitySummary(usedTokens, maxContextSize!, locale) : ''),
        [hasContext, usedTokens, maxContextSize, locale]
    )
    const cacheRead = typeof props.contextCacheRead === 'number' && props.contextCacheRead > 0 ? props.contextCacheRead : 0
    const cacheCreation = typeof props.contextCacheCreation === 'number' && props.contextCacheCreation > 0 ? props.contextCacheCreation : 0
    const freshInput = typeof props.contextInputTokens === 'number' && props.contextInputTokens > 0 ? props.contextInputTokens : 0
    const composition = useMemo(() => {
        const parts = [
            { id: 'cacheRead', tokens: cacheRead, color: 'var(--z-chart-1)', labelKey: 'composer.context.comp.cacheRead' as const },
            { id: 'cacheCreation', tokens: cacheCreation, color: 'var(--z-chart-2)', labelKey: 'composer.context.comp.cacheCreation' as const },
            { id: 'input', tokens: freshInput, color: 'var(--z-chart-3)', labelKey: 'composer.context.comp.input' as const },
        ].filter((part) => part.tokens > 0)
        const total = parts.reduce((sum, part) => sum + part.tokens, 0)
        return total > 0
            ? parts.map((part) => ({ ...part, percent: (part.tokens / total) * 100 }))
            : []
    }, [cacheCreation, cacheRead, freshInput])
    const cacheHitRate = cacheRead > 0 ? cacheRead / (cacheRead + cacheCreation + freshInput) : null
    const cacheHitText = cacheHitRate !== null
        ? formatPercentValue(cacheHitRate * 100, locale, 1)
        : null
    const iconLabel = hasContext
        ? t('composer.context.label', {
            used: formatFullNumber(usedTokens, locale),
            total: formatFullNumber(maxContextSize!, locale),
        })
        : t('composer.context.quotaTitle')

    if (!hasContext && props.buckets.length === 0) return null

    const handlePointerEnter = (event: ReactPointerEvent<HTMLElement>) => {
        if (event.pointerType === 'touch') return
        requestOpen()
    }
    const handlePointerLeave = (event: ReactPointerEvent<HTMLElement>) => {
        if (event.pointerType === 'touch') return
        scheduleClose()
    }
    const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
        lastPointerDownAtRef.current = Date.now()
        if (event.pointerType !== 'touch') return
        // Touch has no hover: opening on pointerdown matches Radix HoverCard's
        // intent, and the following click is swallowed so it does not toggle.
        if (!openRef.current) {
            suppressClickUntilRef.current = Date.now() + TOUCH_CLICK_SUPPRESS_MS
            requestOpen()
        }
    }
    const handleFocus = () => {
        if (Date.now() - lastPointerDownAtRef.current < POINTER_FOCUS_WINDOW_MS) return
        requestOpen()
    }
    const handleClick = () => {
        if (Date.now() < suppressClickUntilRef.current) {
            suppressClickUntilRef.current = 0
            return
        }
        clearCloseTimer()
        onOpenChangeRef.current(!openRef.current)
    }
    const handlePopoverClose = () => {
        clearCloseTimer()
        onOpenChangeRef.current(false)
    }

    const radius = 10
    const circumference = 2 * Math.PI * radius
    const dashOffset = circumference * (1 - usedPercent / 100)
    const buckets = props.buckets

    return (
        <>
            <button
                ref={(node) => {
                    props.triggerRef.current = node
                    localTriggerRef.current = node
                }}
                type="button"
                data-testid="chat-context-usage-trigger"
                aria-label={iconLabel}
                title={iconLabel}
                aria-haspopup="dialog"
                aria-expanded={props.open}
                onPointerEnter={handlePointerEnter}
                onPointerLeave={handlePointerLeave}
                onPointerDown={handlePointerDown}
                onFocus={handleFocus}
                onClick={handleClick}
                className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--z-fg-subtle)] transition-colors hover:bg-[var(--z-hover)] hover:text-[var(--z-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)]"
            >
                <svg className="size-3.5" viewBox="0 0 24 24" style={{ color: 'currentcolor' }} aria-hidden="true">
                    <circle cx="12" cy="12" r={radius} fill="none" stroke="currentColor" strokeWidth="4" opacity="0.25" />
                    {hasContext ? (
                        <circle
                            cx="12"
                            cy="12"
                            r={radius}
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="4"
                            opacity="0.7"
                            strokeDasharray={`${circumference} ${circumference}`}
                            strokeDashoffset={dashOffset}
                            strokeLinecap="round"
                            style={{ transform: 'rotate(-90deg)', transformOrigin: 'center' }}
                        />
                    ) : null}
                </svg>
            </button>
            <ComposerPopover
                open={props.open}
                onClose={handlePopoverClose}
                testId="composer-context-popup"
                ariaLabel={t('composer.context.title')}
                role="dialog"
                anchorRefs={[localTriggerRef]}
                className="right-0 w-[min(20rem,calc(100vw-1.5rem))] rounded-xl border border-[var(--z-border)] bg-[var(--z-menu)] text-ui-base text-[var(--z-fg)] shadow-md"
            >
                <div
                    data-testid="context-popover-body"
                    className="flex flex-col gap-3 p-3"
                    onPointerEnter={handlePointerEnter}
                    onPointerLeave={handlePointerLeave}
                >
                    {hasContext ? (
                        <section className="min-w-0" data-testid="context-capacity-section">
                            <div className="mb-3 flex min-w-0 items-center gap-3">
                                <span className="shrink-0 text-ui-base font-medium text-[var(--z-fg)]">
                                    {t('composer.context.title')}
                                </span>
                                <span
                                    data-testid="context-usage-summary"
                                    className="ml-auto min-w-0 truncate text-right font-mono text-ui-sm text-[var(--z-fg-subtle)]"
                                >
                                    {summary}
                                </span>
                            </div>
                            <div className="relative flex h-2 w-full items-center overflow-hidden rounded-full bg-[var(--z-surface)]">
                                {composition.length > 0 ? (
                                    <div
                                        data-testid="context-capacity-progress"
                                        className="flex h-full overflow-hidden rounded-full transition-[width] duration-500 ease-out motion-reduce:transition-none"
                                        style={{ width: `${usedPercent}%` }}
                                    >
                                        {composition.map((part) => (
                                            <span
                                                key={part.id}
                                                className="h-full shrink-0"
                                                style={{ width: `${part.percent}%`, backgroundColor: part.color }}
                                            />
                                        ))}
                                    </div>
                                ) : (
                                    <div
                                        data-testid="context-capacity-progress"
                                        className="h-full rounded-full bg-[var(--z-icon-blue)] transition-[width] duration-500 ease-out motion-reduce:transition-none"
                                        style={{ width: `${usedPercent}%` }}
                                    />
                                )}
                            </div>
                            {composition.length > 0 ? (
                                <div className="mt-3 flex flex-col gap-1.5" data-testid="context-composition">
                                    <div className="text-ui-sm font-medium text-[var(--z-fg)]">
                                        {t('composer.context.composition')}
                                    </div>
                                    {composition.map((part) => (
                                        <div
                                            key={part.id}
                                            data-testid={`context-composition-${part.id}`}
                                            className="flex min-w-0 items-center gap-2 text-ui-sm"
                                        >
                                            <span
                                                aria-hidden="true"
                                                className="h-2 w-2 shrink-0 rounded-sm border border-[var(--z-border)]"
                                                style={{ backgroundColor: part.color }}
                                            />
                                            <span className="min-w-0 flex-1 truncate text-[var(--z-fg-subtle)]">
                                                {t(part.labelKey)}
                                            </span>
                                            <span className="shrink-0 font-mono tabular-nums text-[var(--z-fg)]">
                                                {formatCompactTokens(part.tokens, locale, 1)}
                                            </span>
                                            <span className="w-12 shrink-0 text-right font-mono tabular-nums text-[var(--z-fg-subtle)]">
                                                {formatPercentValue(part.percent, locale, 1)}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            ) : null}
                            {cacheHitText ? (
                                <div
                                    data-testid="context-cache-hit-rate"
                                    className="mt-3 flex items-center justify-between gap-3 border-t border-[var(--z-border)] pt-3 text-ui-sm"
                                >
                                    <span className="text-[var(--z-fg-subtle)]">{t('composer.context.cacheHitRate')}</span>
                                    <span className="font-mono tabular-nums text-[var(--z-fg)]">{cacheHitText}</span>
                                </div>
                            ) : null}
                        </section>
                    ) : null}

                    {buckets.length > 0 ? (
                        <section
                            data-testid="context-quota-section"
                            className={hasContext ? 'min-w-0 border-t border-[var(--z-border)] pt-3' : 'min-w-0'}
                        >
                            <div className="mb-2 flex min-w-0 items-center gap-3">
                                <span className="min-w-0 truncate text-ui-base font-medium text-[var(--z-fg)]">
                                    {t('composer.context.quotaTitle')}
                                </span>
                            </div>
                            <div className={quotaGridClass(buckets.length)} data-testid="context-quota-grid">
                                {buckets.map((bucket, index) => {
                                    const remaining = quotaBucketRemainingPercent(bucket)
                                    const label = bucket.window === '5h'
                                        ? t('composer.context.fiveHour')
                                        : bucket.window === 'weekly'
                                            ? t('composer.context.weekly')
                                            : (bucket.label || bucket.id)
                                    const reset = formatQuotaResetTime(bucket.resetsAt, bucket.window, locale)
                                    const color = quotaBucketColor(bucket, index)
                                    return (
                                        <div
                                            key={bucket.id}
                                            data-testid={`context-quota-${bucket.id}`}
                                            className="min-w-0 space-y-1.5"
                                        >
                                            <div className="truncate text-ui-caption text-[var(--z-fg-subtle)]">{label}</div>
                                            <div className="flex min-w-0 items-baseline gap-1 whitespace-nowrap text-ui-sm tabular-nums">
                                                <span
                                                    data-testid={`context-quota-value-${bucket.id}`}
                                                    className="shrink-0 font-mono text-[var(--z-fg)]"
                                                >
                                                    {Math.round(remaining)}%
                                                </span>
                                                {reset ? (
                                                    <span
                                                        data-testid={`context-quota-reset-${bucket.id}`}
                                                        className="min-w-0 truncate text-ui-xs text-[var(--z-fg-subtle)]"
                                                    >
                                                        · {reset}
                                                    </span>
                                                ) : null}
                                            </div>
                                            <div className="h-1.5 overflow-hidden rounded-full bg-[var(--z-surface)]">
                                                <div
                                                    data-testid={`context-quota-bar-${bucket.id}`}
                                                    className="h-full rounded-full transition-[width] duration-500 ease-out motion-reduce:transition-none"
                                                    style={{ width: `${remaining}%`, backgroundColor: color }}
                                                />
                                            </div>
                                        </div>
                                    )
                                })}
                            </div>
                        </section>
                    ) : null}
                </div>
            </ComposerPopover>
        </>
    )
}
