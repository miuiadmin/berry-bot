type Translator = (key: string, params?: Record<string, string | number>) => string

const UNIT_KEYS = {
    day: 'chat.history.duration.day',
    hour: 'chat.history.duration.hour',
    minute: 'chat.history.duration.minute',
    second: 'chat.history.duration.second',
} as const

/** Chinese and Russian put a space between the number and its unit. */
const SPACED_UNIT_LOCALES = new Set(['zh-CN', 'ru'])

export function workDurationUnitSeparator(locale: string): string {
    return SPACED_UNIT_LOCALES.has(locale) ? ' ' : ''
}

/** Running clock: whole elapsed seconds, floored, always showing seconds. */
export function formatRunningWorkDuration(ms: number, t: Translator, locale: string): string {
    const totalSeconds = Math.max(0, Math.floor(Math.max(0, ms) / 1000))
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    const separator = workDurationUnitSeparator(locale)
    const parts: string[] = []
    if (hours > 0) parts.push(`${hours}${separator}${t(UNIT_KEYS.hour)}`)
    if (hours > 0 || minutes > 0) parts.push(`${minutes}${separator}${t(UNIT_KEYS.minute)}`)
    parts.push(`${seconds}${separator}${t(UNIT_KEYS.second)}`)
    return parts.join(' ')
}

/** Completed work: rounded to the second, at least 1s, at most two unit parts. */
export function formatWorkDuration(ms: number | undefined, t: Translator, locale: string): string | null {
    if (ms === undefined || !Number.isFinite(ms)) return null
    const totalSeconds = Math.max(1, Math.round(Math.max(0, ms) / 1000))
    const days = Math.floor(totalSeconds / 86_400)
    const hours = Math.floor((totalSeconds % 86_400) / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    const separator = workDurationUnitSeparator(locale)
    const parts: string[] = []
    if (days > 0) parts.push(`${days}${separator}${t(UNIT_KEYS.day)}`)
    if (hours > 0) parts.push(`${hours}${separator}${t(UNIT_KEYS.hour)}`)
    if (minutes > 0) parts.push(`${minutes}${separator}${t(UNIT_KEYS.minute)}`)
    if (seconds > 0 || parts.length === 0) parts.push(`${seconds}${separator}${t(UNIT_KEYS.second)}`)
    return parts.slice(0, 2).join(' ')
}
