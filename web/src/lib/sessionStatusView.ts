import { formatDuration } from '@/chat/presentation'
import type { SessionStatusActivityItemLike } from '@/core-bridge/projections'

export function isTerminalActivity(item: Pick<SessionStatusActivityItemLike, 'phase'>): boolean {
    return item.phase === 'terminal'
}

export function splitActivityByTerminal<T extends SessionStatusActivityItemLike>(
    items: T[]
): { live: T[]; terminal: T[] } {
    const live: T[] = []
    const terminal: T[] = []
    for (const item of items) {
        if (isTerminalActivity(item)) terminal.push(item)
        else live.push(item)
    }
    return { live, terminal }
}

/**
 * Running/waiting items show live elapsed time. Terminal items show their
 * actual start→settle duration and stop ticking; a terminal item without a
 * settle timestamp shows no duration instead of growing forever.
 */
export function activityElapsedText(
    item: Pick<SessionStatusActivityItemLike, 'phase' | 'startedAt' | 'settledAt'>,
    now: number
): string | null {
    const startedAt = item.startedAt
    if (startedAt === null || startedAt === undefined || startedAt <= 0) return null
    if (isTerminalActivity(item)) {
        const settledAt = item.settledAt
        if (settledAt === null || settledAt === undefined || settledAt <= 0) return null
        return formatDuration(Math.max(0, settledAt - startedAt))
    }
    return formatDuration(Math.max(0, now - startedAt))
}
