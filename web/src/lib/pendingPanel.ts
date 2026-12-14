import type { SessionTask } from '@berry/protocol'
import type { DecryptedMessage } from '@/types/api'
import { nextScheduledRelease } from '@/lib/pending-messages'

export type PendingPanelSummary = {
    /** The messages waiting for the agent, the scheduled sends and the tasks. */
    count: number
    /** The earliest moment something here goes out by itself; null when nothing is due ahead. */
    nextAt: number | null
    /** A task is held up, or the task list could not be read: worth a look. */
    needsAttention: boolean
    /** There is something to show: a row, or a failed load to retry. */
    visible: boolean
}

/**
 * What the tab on the thread's right edge says about what waits in the pending panel: how many
 * things there are, when the next one goes out by itself, and whether one of them needs a look.
 *
 * `waiting` are the messages sent while the agent was working. They are the panel's and not the
 * thread's until the agent is free to take them (placeWaitingMessages), and they count: they are
 * what the tab is most often there for.
 */
export function summarizePendingPanel(
    scheduled: readonly DecryptedMessage[],
    waiting: readonly DecryptedMessage[],
    tasks: readonly SessionTask[],
    /** The task list could not be read on a hub that has the routes. */
    tasksFailed: boolean,
    now: number,
): PendingPanelSummary {
    let nextAt = nextScheduledRelease(scheduled, now)
    for (const task of tasks) {
        // A paused task runs at nothing, and one that is due has no next time to show.
        if (task.state !== 'active' || task.nextRunAt === null || task.nextRunAt <= now) continue
        if (nextAt === null || task.nextRunAt < nextAt) nextAt = task.nextRunAt
    }
    return {
        count: waiting.length + scheduled.length + tasks.length,
        nextAt,
        needsAttention: tasksFailed || tasks.some((task) => task.lastError !== null),
        visible: waiting.length + scheduled.length + tasks.length > 0 || tasksFailed,
    }
}

/**
 * A moment on the tab, as short as the tab is wide: the clock time while it is today, the weekday
 * within a week, the date beyond.
 */
export function formatPendingTabTime(at: number, now: number, locale: string): string {
    const date = new Date(at)
    const localDay = (value: number) => {
        const day = new Date(value)
        return Date.UTC(day.getFullYear(), day.getMonth(), day.getDate())
    }
    const days = Math.round((localDay(at) - localDay(now)) / 86_400_000)
    const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, options).format(date)
    // The hour without a leading zero: "8:05 PM" is one character narrower than "08:05 PM", and the tab is narrow.
    if (days === 0) return format({ hour: 'numeric', minute: '2-digit' })
    if (days > 0 && days < 7) return format({ weekday: 'short' })
    return format({ month: 'numeric', day: 'numeric' })
}
