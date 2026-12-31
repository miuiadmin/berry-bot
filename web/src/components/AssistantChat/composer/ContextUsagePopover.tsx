import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { ApiClient } from '@/api/client'
import { useTranslation } from '@/lib/use-translation'
import { getContextBudgetTokens } from '@/chat/modelConfig'
import { selectComposerQuotaBuckets } from '@/components/AssistantChat/AgentQuotaStatus'
import { ComposerPopover } from './ComposerPopover'

const QUOTA_REFRESH_INTERVAL_MS = 120_000

function compactTokens(value: number, locale: string, fractionDigits = 1): string {
    if (!Number.isFinite(value)) return ''
    if (Math.abs(value) < 1000) return String(Math.round(value))
    return new Intl.NumberFormat(locale, {
        notation: 'compact',
        maximumFractionDigits: fractionDigits,
    }).format(value)
}

function resetTimeLabel(resetsAt: number | string | null | undefined, locale: string): string | null {
    if (resetsAt === null || resetsAt === undefined) return null
    const date = typeof resetsAt === 'number' ? new Date(resetsAt) : new Date(resetsAt)
    if (Number.isNaN(date.getTime())) return null
    const diffMs = date.getTime() - Date.now()
    if (diffMs >= 0 && diffMs <= 24 * 60 * 60 * 1000) {
        try {
            return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date)
        } catch {
            return date.toTimeString().slice(0, 5)
        }
    }
    try {
        return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date)
    } catch {
        return date.toDateString()
    }
}

/**
 * ZCode-style context capacity trigger (14px double-ring SVG) and popup.
 * Shows the real context window usage and the quota buckets Berry has; when a
 * datum is unavailable its block is omitted instead of faking numbers.
 */
export function ContextUsageButton(props: {
    open: boolean
    onOpenChange: (open: boolean) => void
    triggerRef: RefObject<HTMLButtonElement | null>
    api: ApiClient | null | undefined
    machineId?: string | null
    agentFlavor?: string | null
    contextSize?: number
    contextWindow?: number | null
    contextModel?: string | null
    model?: string | null
}) {
    const { t, locale } = useTranslation()
    const localTriggerRef = useRef<HTMLButtonElement | null>(null)
    const maxContextSize = props.contextWindow
        ?? getContextBudgetTokens(props.contextModel ?? props.model, props.agentFlavor)
    const hasContext = typeof props.contextSize === 'number' && Number.isFinite(props.contextSize)
        && props.contextSize > 0 && Boolean(maxContextSize && maxContextSize > 0)
    const usedPercent = hasContext ? Math.min(100, Math.max(0, (props.contextSize! / maxContextSize!) * 100)) : 0

    const [quotaData, setQuotaData] = useState<Awaited<ReturnType<ApiClient['getMachineAgentQuotas']>> | undefined>(undefined)
    const [quotaFailed, setQuotaFailed] = useState(false)
    useEffect(() => {
        const api = props.api
        const machineId = props.machineId
        if (!api || !machineId) return
        let live = true
        const load = () => {
            void api.getMachineAgentQuotas(machineId, undefined)
                .then((response) => {
                    if (!live) return
                    setQuotaData(response)
                    setQuotaFailed(false)
                })
                .catch(() => {
                    if (live) setQuotaFailed(true)
                })
        }
        load()
        const timer = window.setInterval(load, QUOTA_REFRESH_INTERVAL_MS)
        return () => {
            live = false
            window.clearInterval(timer)
        }
    }, [props.api, props.machineId])
    const buckets = quotaFailed && quotaData === undefined
        ? []
        : selectComposerQuotaBuckets(quotaData, props.agentFlavor)

    const percentText = useMemo(() => {
        if (!hasContext) return ''
        try {
            return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(usedPercent / 100)
        } catch {
            return `${usedPercent.toFixed(1)}%`
        }
    }, [hasContext, locale, usedPercent])

    const summary = hasContext
        ? `${compactTokens(props.contextSize!, locale, 1)}/${compactTokens(maxContextSize!, locale, 0)} (${percentText})`
        : ''
    if (!hasContext && buckets.length === 0) return null

    const radius = 10
    const circumference = 2 * Math.PI * radius
    const dashOffset = circumference * (1 - usedPercent / 100)
    const iconLabel = hasContext
        ? t('composer.context.label', {
            used: new Intl.NumberFormat(locale).format(props.contextSize!),
            total: new Intl.NumberFormat(locale).format(maxContextSize!),
        })
        : t('composer.context.quotaTitle')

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
                onClick={() => props.onOpenChange(!props.open)}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--z-fg-subtle)] transition-colors hover:bg-[var(--z-hover)] hover:text-[var(--z-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)]"
            >
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" style={{ color: 'currentcolor' }} aria-hidden="true">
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
                onClose={() => props.onOpenChange(false)}
                testId="composer-context-popup"
                ariaLabel={t('composer.context.title')}
                role="dialog"
                anchorRefs={[localTriggerRef]}
                className="right-0 w-[min(20rem,calc(100vw-1.5rem))] rounded-xl border border-[var(--z-border)] bg-[var(--z-menu)] p-3 text-ui-base text-[var(--z-fg)] shadow-md"
            >
                <div className="flex flex-col gap-3">
                    {hasContext ? (
                        <div className="min-w-0">
                            <div className="mb-3 flex min-w-0 items-center gap-3">
                                <span className="shrink-0 text-ui-base font-medium text-[var(--z-fg)]">
                                    {t('composer.context.title')}
                                </span>
                                <span className="ml-auto shrink-0 text-right font-mono text-ui-sm text-[var(--z-fg-subtle)]">
                                    {summary}
                                </span>
                            </div>
                            <div className="relative flex h-2 w-full items-center overflow-hidden rounded-full bg-[var(--z-surface)]">
                                <div
                                    className="h-full rounded-full bg-[var(--z-icon-blue)] transition-[width] duration-500 ease-out motion-reduce:transition-none"
                                    style={{ width: `${usedPercent}%` }}
                                />
                            </div>
                        </div>
                    ) : null}

                    {buckets.length > 0 ? (
                        <div className={hasContext ? 'border-t border-[var(--z-border)] pt-2' : 'min-w-0'}>
                            <div className="mb-2 flex min-w-0 items-center gap-3">
                                <span className="min-w-0 truncate text-ui-base font-medium text-[var(--z-fg)]">
                                    {t('composer.context.quotaTitle')}
                                </span>
                            </div>
                            <div
                                className="grid gap-2"
                                style={{ gridTemplateColumns: `repeat(${Math.min(buckets.length, 3)}, minmax(0, 1fr))` }}
                            >
                                {buckets.map((bucket, index) => {
                                    const remaining = typeof bucket.remainingPercent === 'number'
                                        ? Math.min(100, Math.max(0, bucket.remainingPercent))
                                        : Math.min(100, Math.max(0, 100 - bucket.usedPercent))
                                    const label = bucket.window === '5h'
                                        ? t('composer.context.fiveHour')
                                        : bucket.window === 'weekly'
                                            ? t('composer.context.weekly')
                                            : (bucket.label || bucket.id)
                                    const reset = resetTimeLabel(bucket.resetsAt, locale)
                                    const color = index === 0 ? 'var(--z-chart-1)' : index === 1 ? 'var(--z-chart-2)' : 'var(--z-chart-3)'
                                    return (
                                        <div key={bucket.id} className="min-w-0 space-y-1.5">
                                            <div className="truncate text-ui-caption text-[var(--z-fg-subtle)]">{label}</div>
                                            <div className="min-w-0 overflow-hidden whitespace-nowrap text-ui-sm tabular-nums">
                                                <span className="font-mono text-[var(--z-fg)]">{Math.round(remaining)}%</span>
                                                {reset ? (
                                                    <span className="text-ui-xs text-[var(--z-fg-subtle)]"> · {reset}</span>
                                                ) : null}
                                            </div>
                                            <div className="h-1.5 overflow-hidden rounded-full bg-[var(--z-surface)]">
                                                <div
                                                    className="h-full rounded-full transition-[width] duration-500 ease-out motion-reduce:transition-none"
                                                    style={{ width: `${remaining}%`, backgroundColor: color }}
                                                />
                                            </div>
                                        </div>
                                    )
                                })}
                            </div>
                        </div>
                    ) : null}
                </div>
            </ComposerPopover>
        </>
    )
}