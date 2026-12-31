import { getContextBudgetTokens } from '@/chat/modelConfig'

/**
 * Pure context-usage / quota-display helpers shared by the composer context
 * popover and the legacy StatusBar. Keeping them here (instead of inside a
 * component file) lets both surfaces share one definition of the used/remaining
 * arithmetic and the locale-aware formatting.
 */
export { getContextBudgetTokens }

const CONTEXT_WARNING_THRESHOLD_PERCENT = 70
const CONTEXT_DANGER_THRESHOLD_PERCENT = 90

export function formatTokenCount(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
    if (value >= 1_000) return `${Math.round(value / 1_000)}k`
    return String(value)
}

export function getContextPercentages(contextSize: number, maxContextSize: number): {
    usedPercentage: number
    remainingPercentage: number
} {
    const usedPercentage = Math.min(100, Math.max(0, Math.round((contextSize / maxContextSize) * 100)))
    return { usedPercentage, remainingPercentage: 100 - usedPercentage }
}

export function getContextWarning(contextSize: number, maxContextSize: number): { color: string } {
    const percentageUsed = (contextSize / maxContextSize) * 100

    if (percentageUsed >= CONTEXT_DANGER_THRESHOLD_PERCENT) {
        return { color: 'text-red-500' }
    } else if (percentageUsed >= CONTEXT_WARNING_THRESHOLD_PERCENT) {
        return { color: 'text-amber-500' }
    } else {
        return { color: 'text-[var(--app-hint)]' }
    }
}

export function formatContextUsageLabel(contextSize: number, maxContextSize: number | null | undefined): string {
    if (!maxContextSize) return `${formatTokenCount(contextSize)} used`
    const { usedPercentage } = getContextPercentages(contextSize, maxContextSize)
    return `${usedPercentage}% · ${formatTokenCount(contextSize)} / ${formatTokenCount(maxContextSize)}`
}

/** The context meter's text on a phone, next to its bar. The bar shows how full it is, so the text
 *  says what it is: what is used, out of what. */
export function formatCompactContextUsageLabel(contextSize: number, maxContextSize: number | null | undefined): string {
    const used = formatTokenCount(contextSize)
    if (!maxContextSize) return `ctx ${used}`
    return `ctx ${used} / ${formatTokenCount(maxContextSize)}`
}

export function getContextUsageDetails(
    contextSize: number,
    maxContextSize: number | null | undefined,
    contextCacheRead: number | null | undefined
): {
    cacheRead: string | null
    used: string
    usedPercentage: number | null
    remaining: string | null
    remainingPercentage: number | null
} {
    if (!maxContextSize) {
        return {
            cacheRead: contextCacheRead && contextCacheRead > 0 ? formatTokenCount(contextCacheRead) : null,
            used: formatTokenCount(contextSize),
            usedPercentage: null,
            remaining: null,
            remainingPercentage: null
        }
    }

    const { usedPercentage, remainingPercentage } = getContextPercentages(contextSize, maxContextSize)
    return {
        cacheRead: contextCacheRead && contextCacheRead > 0 ? formatTokenCount(contextCacheRead) : null,
        used: formatTokenCount(contextSize),
        usedPercentage,
        remaining: formatTokenCount(Math.max(0, maxContextSize - contextSize)),
        remainingPercentage
    }
}

/** Compact token count with locale-aware units (Intl compact: zh 万/亿, en K/M/B). */
export function formatCompactTokens(value: number, locale: string, fractionDigits = 1): string {
    if (!Number.isFinite(value)) return ''
    if (Math.abs(value) < 1000) return String(Math.round(value))
    try {
        return new Intl.NumberFormat(locale, {
            notation: 'compact',
            maximumFractionDigits: fractionDigits,
        }).format(value)
    } catch {
        return String(Math.round(value))
    }
}

/** Format a 0–100 percentage value with one decimal by default, e.g. `67.4%`. */
export function formatPercentValue(percent: number, locale: string, fractionDigits = 1): string {
    if (!Number.isFinite(percent)) return ''
    try {
        return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: fractionDigits }).format(percent / 100)
    } catch {
        return `${percent.toFixed(fractionDigits)}%`
    }
}

/** Full grouped number for screen readers and titles, e.g. `337,000`. */
export function formatFullNumber(value: number, locale: string): string {
    if (!Number.isFinite(value)) return ''
    try {
        return new Intl.NumberFormat(locale).format(value)
    } catch {
        return String(Math.round(value))
    }
}

/** Popover capacity summary, e.g. `33.7万/50万 (67.4%)` or `337K/500K (67.4%)`. */
export function formatContextCapacitySummary(used: number, total: number, locale: string): string {
    if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return ''
    const percent = Math.min(100, Math.max(0, (used / total) * 100))
    return `${formatCompactTokens(used, locale, 1)}/${formatCompactTokens(total, locale, 0)} (${formatPercentValue(percent, locale)})`
}

/**
 * Remaining share of a quota bucket. The server's `remainingPercent` wins;
 * otherwise derive it from `usedPercent` (quota `percentage` is used share).
 */
export function quotaBucketRemainingPercent(bucket: { usedPercent: number; remainingPercent?: number | null }): number {
    const raw = typeof bucket.remainingPercent === 'number' && Number.isFinite(bucket.remainingPercent)
        ? bucket.remainingPercent
        : 100 - bucket.usedPercent
    return Math.min(100, Math.max(0, raw))
}

const HOUR_WINDOW_PATTERN = /^(\d+(?:\.\d+)?)\s*h$/i
const CLOCK_WINDOW_MAX_HOURS = 24

/**
 * Reset-time label driven by the bucket window: hour-scale windows (`5h`)
 * show `HH:mm`, day-scale windows (`weekly`) show month/day. Only an unknown
 * window falls back to the old "within the next 24h" heuristic.
 */
export function formatQuotaResetTime(
    resetsAt: number | string | null | undefined,
    window: string | null | undefined,
    locale: string,
    now: number = Date.now()
): string | null {
    if (resetsAt === null || resetsAt === undefined) return null
    const date = new Date(resetsAt)
    if (Number.isNaN(date.getTime())) return null
    const normalizedWindow = typeof window === 'string' ? window.trim() : ''
    const hourMatch = HOUR_WINDOW_PATTERN.exec(normalizedWindow)
    const windowHours = hourMatch ? Number.parseFloat(hourMatch[1]!) : null
    const diffMs = date.getTime() - now
    const showClock = windowHours !== null
        ? windowHours <= CLOCK_WINDOW_MAX_HOURS
        : normalizedWindow.length === 0 && diffMs >= 0 && diffMs <= CLOCK_WINDOW_MAX_HOURS * 60 * 60 * 1000
    if (showClock) {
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

/** The account-wide 5h and weekly windows for this agent, in that order. */
export function selectComposerQuotaBuckets(
    response: import('@berry/protocol/apiTypes').AgentQuotasResponse | undefined,
    agentFlavor: string | null | undefined,
): import('@berry/protocol/apiTypes').AgentQuotaBucket[] {
    if (!response || !agentFlavor) return []
    const account = response.accounts.find((entry) => entry.agent === agentFlavor)
    if (!account || account.status !== 'ok') return []
    return ['5h', 'weekly'].flatMap((window) => {
        const bucket = account.buckets.find((entry) => !entry.group && entry.window === window)
        return bucket ? [bucket] : []
    })
}
